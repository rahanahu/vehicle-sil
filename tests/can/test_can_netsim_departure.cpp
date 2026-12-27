// SPDX-License-Identifier: MIT
//
// Regression tests for SIL Kit NetSim target-endpoint lifetime and removed-receiver handling
// when CAN participants depart concurrently with active transmission
// (patches/sil-kit/0012-netsim-vasio-fix-target-endpoint-uaf-on-disconnect.patch).
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/can/frame.hpp"
#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"
#include "vehicle_sil/can_silkit/silkit_can_port.hpp"
#include "vehicle_sil/core/participant_configuration.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/experimental/netsim/all.hpp>
#include <silkit/experimental/participant/ParticipantExtensions.hpp>
#include <silkit/services/can/all.hpp>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <filesystem>
#include <fstream>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#ifdef _WIN32
#include <process.h>
#else
#include <unistd.h>
#endif

namespace {

using namespace std::chrono_literals;
namespace ns = SilKit::Experimental::NetworkSimulation;
namespace orch = SilKit::Services::Orchestration;
namespace sk = SilKit::Services::Can;
using vehicle_sil::LifecycleMode;
using vehicle_sil::ParticipantRuntime;
using vehicle_sil::ParticipantRuntimeOptions;
using vehicle_sil::SimDuration;
using vehicle_sil::SimTime;
using vehicle_sil::VirtualTimeOptions;
using vehicle_sil::can::CanBusSimulator;
using vehicle_sil::can::CanBusSimulatorOptions;
using vehicle_sil::can::CanFaultDirection;
using vehicle_sil::can::CanFaultRule;
using vehicle_sil::can::Frame;
using vehicle_sil::can::IdFormat;
using vehicle_sil::can::SendResult;
using vehicle_sil::can::SilKitCanPort;
using vehicle_sil::can::SilKitCanPortOptions;
using vehicle_sil::can::TimedFrame;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::unit::eventually;
using vehicle_sil::unit::InProcessRegistry;

constexpr const char* kNetwork = "CAN1";
constexpr std::uint32_t kBitrate = 250'000;
constexpr std::uint32_t kStressCanId = 0x18FF1000u;
constexpr std::uint32_t kSteadyCanId = 0x18FF2001u;
constexpr std::uint32_t kLeavingCanId = 0x18FF2002u;

std::string json_escape(std::string_view input)
{
    std::string out;
    out.reserve(input.size() + 8);
    for (const char ch : input)
    {
        switch (ch)
        {
        case '\\':
            out += "\\\\";
            break;
        case '"':
            out += "\\\"";
            break;
        case '\n':
            out += "\\n";
            break;
        case '\r':
            out += "\\r";
            break;
        case '\t':
            out += "\\t";
            break;
        default:
            out.push_back(ch);
            break;
        }
    }
    return out;
}

std::uint64_t current_pid() noexcept
{
#ifdef _WIN32
    return static_cast<std::uint64_t>(_getpid());
#else
    return static_cast<std::uint64_t>(::getpid());
#endif
}

template <typename Fn>
class ScopeExit
{
public:
    explicit ScopeExit(Fn fn) : fn_(std::move(fn)) {}
    ~ScopeExit() noexcept { fn_(); }

    ScopeExit(const ScopeExit&) = delete;
    ScopeExit& operator=(const ScopeExit&) = delete;

private:
    Fn fn_;
};

class TempLogDir
{
public:
    TempLogDir()
    {
        static std::atomic<std::uint64_t> counter{0};
        const auto pid = current_pid();
        const auto nonce = std::chrono::steady_clock::now().time_since_epoch().count();
        const auto id = counter.fetch_add(1, std::memory_order_relaxed);
        path_ = std::filesystem::temp_directory_path() /
                ("vehicle_sil_netsim_departure_" + std::to_string(pid) + "_" + std::to_string(nonce) + "_" +
                 std::to_string(id));
        std::error_code ec;
        std::filesystem::create_directories(path_, ec);
        CHECK(!ec);
    }

    ~TempLogDir()
    {
        std::error_code ec;
        std::filesystem::remove_all(path_, ec);
    }

    TempLogDir(const TempLogDir&) = delete;
    TempLogDir& operator=(const TempLogDir&) = delete;

    [[nodiscard]] const std::filesystem::path& path() const noexcept { return path_; }

private:
    std::filesystem::path path_;
};

std::string logging_members(const std::filesystem::path& dir, std::string_view log_prefix)
{
    const std::string log_name = json_escape((dir / log_prefix).generic_string());
    return R"("Logging":{"FlushLevel":"Warn","Sinks":[{"Type":"File","Format":"Json","Level":"Warn","LogName":")" +
           log_name + R"("}]})";
}

std::string logging_config_text(std::string_view registry_uri, const std::filesystem::path& dir,
                                std::string_view log_prefix)
{
    return vehicle_sil::default_participant_configuration_with(registry_uri, logging_members(dir, log_prefix));
}

std::vector<std::string> collect_error_log_lines(const std::filesystem::path& dir, std::string_view log_prefix)
{
    std::vector<std::string> errors;
    std::size_t matched_files = 0;
    std::error_code ec;
    for (const auto& entry : std::filesystem::directory_iterator(dir, ec))
    {
        if (ec || !entry.is_regular_file())
        {
            continue;
        }
        const std::string filename = entry.path().filename().string();
        if (filename.rfind(log_prefix, 0) != 0)
        {
            continue;
        }
        ++matched_files;
        std::ifstream in(entry.path());
        std::string line;
        while (std::getline(in, line))
        {
            const bool is_error_level = line.find(R"("lvl":"error")") != std::string::npos ||
                                      line.find(R"("lvl":"critical")") != std::string::npos;
            const bool is_known_failure = line.find("Something went wrong") != std::string::npos ||
                                          line.find("not a valid remote receiver") != std::string::npos;
            if (is_error_level || is_known_failure)
            {
                errors.push_back(std::move(line));
            }
        }
    }
    CHECK(matched_files > 0);
    return errors;
}

ParticipantRuntimeOptions autonomous_options(std::string name, std::string uri, SimDuration step,
                                             std::string config = "{}")
{
    ParticipantRuntimeOptions options;
    options.participant_name = std::move(name);
    options.registry_uri = std::move(uri);
    options.lifecycle_mode = LifecycleMode::Autonomous;
    options.virtual_time = VirtualTimeOptions{step, std::nullopt};
    options.participant_configuration = std::move(config);
    return options;
}

Frame make_ext_frame(std::uint32_t id, std::uint8_t sequence)
{
    Frame frame;
    frame.id = id;
    frame.format = IdFormat::Extended;
    frame.length = 8;
    frame.data[0] = sequence;
    return frame;
}

class StressCanController final : public ns::Can::ISimulatedCanController
{
public:
    void OnSetControllerMode(const ns::Can::CanControllerMode&) override {}
    void OnSetBaudrate(const ns::Can::CanConfigureBaudrate&) override {}
    void OnFrameRequest(const ns::Can::CanFrameRequest&) override {}
};

class StressCanNetwork final : public ns::ISimulatedNetwork
{
public:
    void SetEventProducer(std::unique_ptr<ns::IEventProducer> producer) override
    {
        const std::lock_guard lock(mutex_);
        producer_ = std::move(producer);
    }

    auto ProvideSimulatedController(ns::ControllerDescriptor descriptor) -> ns::ISimulatedController* override
    {
        const std::lock_guard lock(mutex_);
        controllers_.push_back(std::make_unique<StressCanController>());
        active_.push_back(descriptor);
        return controllers_.back().get();
    }

    void SimulatedControllerRemoved(ns::ControllerDescriptor descriptor) override
    {
        const std::lock_guard lock(mutex_);
        for (auto it = active_.begin(); it != active_.end(); ++it)
        {
            if (*it == descriptor)
            {
                active_.erase(it);
                break;
            }
        }
    }

    void produce_burst(std::chrono::nanoseconds now)
    {
        ns::Can::ICanEventProducer* producer = nullptr;
        std::vector<ns::ControllerDescriptor> targets;
        {
            const std::lock_guard lock(mutex_);
            producer = static_cast<ns::Can::ICanEventProducer*>(producer_.get());
            targets = active_;
        }
        if (producer == nullptr || targets.empty())
        {
            return;
        }

        const std::uint8_t payload[8] = {1, 2, 3, 4, 5, 6, 7, 8};
        sk::CanFrame frame{};
        frame.canId = kStressCanId;
        frame.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
        frame.dlc = 8;
        frame.dataField = SilKit::Util::Span<const uint8_t>(payload, 8);

        sk::CanFrameEvent event{};
        event.timestamp = now;
        event.frame = frame;
        event.direction = SilKit::Services::TransmitDirection::RX;

        for (int i = 0; i < 12; ++i)
        {
            producer->Produce(event, SilKit::Util::Span<const ns::ControllerDescriptor>(targets.data(), targets.size()));
        }
    }

private:
    std::mutex mutex_;
    std::unique_ptr<ns::IEventProducer> producer_;
    std::vector<std::unique_ptr<StressCanController>> controllers_;
    std::vector<ns::ControllerDescriptor> active_;
};

/// Autonomous CAN participant owning a single CAN controller and counting received frames.
class AutonomousCanPeer
{
public:
    AutonomousCanPeer(std::string name, const std::string& uri, SimDuration step, std::uint32_t expected_id)
    {
        runtime_ = std::make_unique<ParticipantRuntime>(autonomous_options(std::move(name), uri, step));
        controller_ = runtime_->participant().CreateCanController(kNetwork, kNetwork);
        handler_id_ = controller_->AddFrameHandler(
            [this, expected_id](sk::ICanController*, const sk::CanFrameEvent& event) {
                if (event.frame.canId == expected_id)
                {
                    rx_count_.fetch_add(1, std::memory_order_release);
                }
            });
        runtime_->add_communication_ready_handler([ctrl = controller_] {
            ctrl->SetBaudRate(kBitrate, 0, 0);
            ctrl->Start();
        });
        runtime_->set_step_handler([](SimTime, SimDuration) {});
        runtime_->start(scaled_timeout(30s));
    }

    ~AutonomousCanPeer() { stop(); }

    AutonomousCanPeer(const AutonomousCanPeer&) = delete;
    AutonomousCanPeer& operator=(const AutonomousCanPeer&) = delete;

    [[nodiscard]] std::uint64_t rx_count() const noexcept { return rx_count_.load(std::memory_order_acquire); }

    void stop() noexcept
    {
        if (runtime_)
        {
            runtime_->stop("done");
            if (controller_ != nullptr && handler_id_.has_value())
            {
                controller_->RemoveFrameHandler(*handler_id_);
                handler_id_.reset();
            }
            runtime_.reset();
            controller_ = nullptr;
        }
    }

private:
    std::atomic<std::uint64_t> rx_count_{0};
    std::unique_ptr<ParticipantRuntime> runtime_;
    sk::ICanController* controller_ = nullptr;
    std::optional<SilKit::Services::HandlerId> handler_id_;
};

struct PortPeer
{
    std::unique_ptr<ParticipantRuntime> runtime;
    std::unique_ptr<SilKitCanPort> port;
    std::atomic<std::uint64_t> rx_from_other{0};
    std::atomic<std::uint64_t> sent{0};
    std::atomic<bool> send_enabled{false};

    ~PortPeer() { stop(); }

    void stop() noexcept
    {
        if (runtime)
        {
            runtime->stop("done");
        }
        if (port)
        {
            port->close();
            port.reset();
        }
        runtime.reset();
    }
};

std::unique_ptr<PortPeer> start_port_peer(std::string name, const std::string& uri, SimDuration step,
                                          std::uint32_t tx_id, std::uint32_t rx_id)
{
    auto peer = std::make_unique<PortPeer>();
    peer->runtime = std::make_unique<ParticipantRuntime>(autonomous_options(std::move(name), uri, step));
    auto* controller = peer->runtime->participant().CreateCanController(kNetwork, kNetwork);
    SilKitCanPortOptions port_options;
    port_options.bitrate = kBitrate;
    peer->port = std::make_unique<SilKitCanPort>(*controller, port_options);
    peer->runtime->add_communication_ready_handler([port = peer->port.get()] { port->start(); });
    peer->runtime->set_step_handler([raw = peer.get(), tx_id, rx_id](SimTime now, SimDuration) {
        if (!raw->port)
        {
            return;
        }
        raw->port->release_before(now, [raw, rx_id](const TimedFrame& frame) {
            if (frame.frame.id == rx_id)
            {
                raw->rx_from_other.fetch_add(1, std::memory_order_release);
            }
        });
        raw->port->release_events_before(now, [](const vehicle_sil::can::PortEvent&) {});
        if (raw->send_enabled.load(std::memory_order_acquire))
        {
            const std::uint64_t seq = raw->sent.fetch_add(1, std::memory_order_relaxed);
            TimedFrame out;
            out.time = now;
            out.frame = make_ext_frame(tx_id, static_cast<std::uint8_t>(seq & 0xFFu));
            const SendResult result = raw->port->send(out);
            if (result != SendResult::Accepted && result != SendResult::QueueFull)
            {
                throw std::runtime_error("unexpected send failure in departure test");
            }
        }
    });
    peer->runtime->start(scaled_timeout(30s));
    return peer;
}

} // namespace

TEST_CASE(netsim_async_produce_survives_concurrent_departures_and_same_name_rejoin)
{
    const TempLogDir log_dir;
    InProcessRegistry registry;

    auto host_cfg = SilKit::Config::ParticipantConfigurationFromString(
        vehicle_sil::default_participant_configuration_with(registry.uri, logging_members(log_dir.path(), "netsim_host")));
    auto sim_participant = SilKit::CreateParticipant(host_cfg, "NetSimHost", registry.uri);
    auto* sim_life = sim_participant->CreateLifecycleService({orch::OperationMode::Autonomous});
    auto* sim_ts = sim_life->CreateTimeSyncService();

    auto* net_sim = SilKit::Experimental::Participant::CreateNetworkSimulator(sim_participant.get());
    auto network = std::make_unique<StressCanNetwork>();
    auto* raw_network = network.get();
    net_sim->SimulateNetwork(kNetwork, ns::SimulatedNetworkType::CAN, std::move(network));
    net_sim->Start();

    std::mutex step_mutex;
    std::condition_variable step_cv;
    bool step_pending = false;
    bool stop_worker = false;
    std::chrono::nanoseconds step_now{0};

    std::thread step_worker([&] {
        while (true)
        {
            std::chrono::nanoseconds now{0};
            {
                std::unique_lock lock(step_mutex);
                step_cv.wait(lock, [&] { return step_pending || stop_worker; });
                if (stop_worker && !step_pending)
                {
                    break;
                }
                now = step_now;
                step_pending = false;
            }
            raw_network->produce_burst(now);
            sim_ts->CompleteSimulationStep();
        }
    });

    auto cleanup_host = [&] {
        {
            const std::lock_guard lock(step_mutex);
            stop_worker = true;
        }
        step_cv.notify_one();
        if (step_worker.joinable())
        {
            step_worker.join();
        }
        sim_participant.reset();
    };
    const ScopeExit host_guard([&] { cleanup_host(); });

    sim_ts->SetSimulationStepHandlerAsync(
        [&](std::chrono::nanoseconds now, std::chrono::nanoseconds) {
            {
                const std::lock_guard lock(step_mutex);
                step_now = now;
                step_pending = true;
            }
            step_cv.notify_one();
        },
        1ms);

    auto sim_done = sim_life->StartLifecycle();

    auto stop_host = [&](bool verify_shutdown) {
        std::optional<std::future_status> wait_status;
        std::optional<orch::ParticipantState> final_state;
        std::exception_ptr get_error;

        if (sim_participant)
        {
            const ScopeExit finish_cleanup([&] { cleanup_host(); });
            sim_life->Stop("done");
            wait_status = sim_done.wait_for(scaled_timeout(30s));
            if (*wait_status == std::future_status::ready)
            {
                try
                {
                    final_state = sim_done.get();
                }
                catch (...)
                {
                    get_error = std::current_exception();
                }
            }
        }
        else
        {
            cleanup_host();
        }

        if (verify_shutdown)
        {
            CHECK(wait_status == std::future_status::ready);
            if (get_error)
            {
                std::rethrow_exception(get_error);
            }
            CHECK(final_state == orch::ParticipantState::Shutdown);
        }
    };

    try
    {
        AutonomousCanPeer anchor("AnchorECU", registry.uri, 2ms, kStressCanId);
        CHECK(eventually([&] { return anchor.rx_count() > 0; }, scaled_timeout(20s)));

        // Repeatedly join and depart transient autonomous CAN participants while the async worker produces frames.
        for (int i = 0; i < 6; ++i)
        {
            AutonomousCanPeer leaf("Leaf_" + std::to_string(i + 1), registry.uri, 2ms, kStressCanId);
            CHECK(eventually([&] { return leaf.rx_count() > 0; }, scaled_timeout(20s)));
            leaf.stop();
        }

        // Next valid operation: surviving anchor continues receiving frames after departures.
        const std::uint64_t anchor_after_departures = anchor.rx_count();
        CHECK(eventually([&] { return anchor.rx_count() > anchor_after_departures; }, scaled_timeout(20s)));

        // Same-name rejoin after clean departure succeeds and receives frames.
        {
            AutonomousCanPeer transient("TransientECU", registry.uri, 2ms, kStressCanId);
            CHECK(eventually([&] { return transient.rx_count() > 0; }, scaled_timeout(20s)));
            transient.stop();
        }
        {
            AutonomousCanPeer transient_rejoined("TransientECU", registry.uri, 2ms, kStressCanId);
            CHECK(eventually([&] { return transient_rejoined.rx_count() > 0; }, scaled_timeout(20s)));
            transient_rejoined.stop();
        }

        anchor.stop();
    }
    catch (...)
    {
        stop_host(false);
        throw;
    }

    stop_host(true);

    const auto errors = collect_error_log_lines(log_dir.path(), "netsim_host");
    if (!errors.empty())
    {
        std::ostringstream msg;
        msg << "unexpected SIL Kit error log lines (" << errors.size() << "): " << errors.front();
        throw std::runtime_error(msg.str());
    }
}

TEST_CASE(can_bus_simulator_survives_mid_run_autonomous_departure)
{
    const TempLogDir log_dir;
    InProcessRegistry registry;

    std::unique_ptr<CanBusSimulator> simulator;
    auto sim_runtime = std::make_unique<ParticipantRuntime>(
        autonomous_options("NetworkSimulator", registry.uri, 1ms,
                           logging_config_text(registry.uri, log_dir.path(), "can_bus_sim")));

    CanBusSimulatorOptions options;
    options.default_bitrate = kBitrate;
    options.allow_dynamic_departure = true;
    simulator = std::make_unique<CanBusSimulator>(sim_runtime->participant(), std::vector<std::string>{kNetwork}, options);
    sim_runtime->set_step_handler([&simulator](SimTime now, SimDuration step) { simulator->step(now, step); });
    sim_runtime->start(scaled_timeout(30s));

    auto stop_sim = [&] {
        if (sim_runtime)
        {
            sim_runtime->stop("done");
            sim_runtime.reset();
        }
        simulator.reset();
    };

    try
    {
        auto steady = start_port_peer("SteadyECU", registry.uri, 1ms, kSteadyCanId, kLeavingCanId);
        auto leaving = start_port_peer("LeavingECU", registry.uri, 1ms, kLeavingCanId, kSteadyCanId);

        CHECK(eventually([&] { return simulator->statistics(kNetwork).controllers == 2u; }, scaled_timeout(20s)));

        steady->send_enabled.store(true, std::memory_order_release);
        leaving->send_enabled.store(true, std::memory_order_release);

        // Confirm detailed simulation is active and both peers exchange frames before departure.
        CHECK(eventually([&] { return steady->rx_from_other.load(std::memory_order_acquire) > 0 &&
                                      leaving->rx_from_other.load(std::memory_order_acquire) > 0; },
                         scaled_timeout(20s)));

        // Depart while frames remain in flight.
        leaving->stop();
        leaving.reset();

        CHECK(eventually([&] { return simulator->statistics(kNetwork).controllers == 1u; }, scaled_timeout(20s)));
        const std::uint64_t tx_after_departure = simulator->statistics(kNetwork).transmissions;

        // Next valid operation: surviving peer continues sending through CanBusSimulator cleanly.
        CHECK(eventually([&] { return simulator->statistics(kNetwork).transmissions > tx_after_departure; },
                         scaled_timeout(20s)));

        // Same-name rejoin receives frames from the surviving peer through CanBusSimulator.
        auto rejoined = start_port_peer("LeavingECU", registry.uri, 1ms, kLeavingCanId, kSteadyCanId);
        CHECK(eventually([&] { return simulator->statistics(kNetwork).controllers == 2u; }, scaled_timeout(20s)));
        CHECK(eventually([&] { return rejoined->rx_from_other.load(std::memory_order_acquire) > 0; },
                         scaled_timeout(20s)));

        rejoined->stop();
        rejoined.reset();
        steady->stop();
        steady.reset();
    }
    catch (...)
    {
        stop_sim();
        throw;
    }

    stop_sim();

    const auto errors = collect_error_log_lines(log_dir.path(), "can_bus_sim");
    if (!errors.empty())
    {
        std::ostringstream msg;
        msg << "unexpected SIL Kit error log lines (" << errors.size() << "): " << errors.front();
        throw std::runtime_error(msg.str());
    }
}

TEST_CASE(can_bus_simulator_dynamic_departure_guards_and_fault_rejection)
{
    CHECK(vehicle_sil::can::silkit_supports_netsim_departure());

    InProcessRegistry registry;
    CanFaultRule rule;
    rule.network = kNetwork;
    rule.participant = "SteadyECU";
    rule.direction = CanFaultDirection::Tx;
    rule.from = SimTime{0ms};
    rule.until = SimTime{100ms};

    // Dynamic departure + selective CAN fault rule must be rejected before creating the simulator,
    // leaving the participant clean for a subsequent valid construction.
    {
        ParticipantRuntime runtime(autonomous_options("NetSimGuard", registry.uri, 1ms));
        CanBusSimulatorOptions invalid_opts;
        invalid_opts.allow_dynamic_departure = true;
        invalid_opts.faults.push_back(rule);
        bool threw_invalid = false;
        try
        {
            CanBusSimulator sim(runtime.participant(), std::vector<std::string>{kNetwork}, invalid_opts);
        }
        catch (const std::invalid_argument&)
        {
            threw_invalid = true;
        }
        CHECK(threw_invalid);

        // Next valid operation on the same participant: dynamic departure without faults succeeds.
        CanBusSimulatorOptions valid_dynamic_opts;
        valid_dynamic_opts.allow_dynamic_departure = true;
        CanBusSimulator valid_sim(runtime.participant(), std::vector<std::string>{kNetwork}, valid_dynamic_opts);
        CHECK(valid_sim.networks() == std::vector<std::string>{kNetwork});
    }

    // Adjacent static coordinated control: default allow_dynamic_departure == false + faults still works.
    {
        ParticipantRuntimeOptions static_opts;
        static_opts.participant_name = "NetSimStaticFaults";
        static_opts.registry_uri = registry.uri;
        static_opts.lifecycle_mode = LifecycleMode::Coordinated;
        static_opts.virtual_time = VirtualTimeOptions{1ms, std::nullopt};
        ParticipantRuntime runtime(static_opts);

        CanBusSimulatorOptions fault_opts;
        CHECK(!fault_opts.allow_dynamic_departure);
        fault_opts.faults.push_back(rule);
        CanBusSimulator static_sim(runtime.participant(), std::vector<std::string>{kNetwork}, fault_opts);
        CHECK(static_sim.networks() == std::vector<std::string>{kNetwork});
        CHECK(static_sim.fault_reports().size() == 1u);
    }
}
