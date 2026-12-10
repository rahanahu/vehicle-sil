// SPDX-License-Identifier: MIT
//
// Selective wire-time [from, until) communication fault injection tests for
// vehicle_sil::can::CanBusSimulator and vehicle_sil_can_bus_simulator.
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/can/host.hpp"
#include "vehicle_sil/can/raw_channel.hpp"
#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"
#include "vehicle_sil/can_silkit/silkit_can_port.hpp"
#include "vehicle_sil/core/bind_host.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/process.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/capi/NetworkSimulator.h>
#include <silkit/experimental/netsim/all.hpp>
#include <silkit/experimental/participant/ParticipantExtensions.hpp>
#include <silkit/services/can/all.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <unistd.h>
#endif

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
namespace orch = SilKit::Services::Orchestration;
namespace sk = SilKit::Services::Can;
namespace ns = SilKit::Experimental::NetworkSimulation;

using vehicle_sil::bind_host;
using vehicle_sil::ParticipantRuntime;
using vehicle_sil::SimDuration;
using vehicle_sil::SimTime;
using vehicle_sil::SimulationController;
using vehicle_sil::SimulationControllerOptions;
using vehicle_sil::to_ns;
using vehicle_sil::VirtualTimeOptions;
using vehicle_sil::can::CanBusSimulator;
using vehicle_sil::can::CanBusSimulatorOptions;
using vehicle_sil::can::CanFaultDirection;
using vehicle_sil::can::CanFaultEndReason;
using vehicle_sil::can::CanFaultRule;
using vehicle_sil::can::CanFaultRuleReport;
using vehicle_sil::can::Frame;
using vehicle_sil::can::Host;
using vehicle_sil::can::IdFormat;
using vehicle_sil::can::RawChannel;
using vehicle_sil::can::RawSendStatus;
using vehicle_sil::can::SilKitCanPort;
using vehicle_sil::can::SilKitCanPortOptions;
using vehicle_sil::can::TimedFrame;
using vehicle_sil::can::TransmitEvent;
using vehicle_sil::unit::coordinated_options;
using vehicle_sil::unit::InProcessRegistry;
using vehicle_sil::unit::start_together;
using vehicle_sil::unit::throws_with;

namespace {

SimTime at(SimDuration t)
{
    return SimTime{} + t;
}

Frame make_seq_frame(std::uint32_t baseId, std::uint8_t seq, std::uint8_t tag = 0, std::uint8_t length = 8)
{
    Frame f{};
    f.id = baseId + seq;
    f.format = IdFormat::Extended;
    f.length = length;
    if (length >= 1)
    {
        f.data[0] = seq;
    }
    if (length >= 2)
    {
        f.data[1] = tag;
    }
    return f;
}

std::uint64_t current_pid() noexcept
{
#ifdef _WIN32
    return static_cast<std::uint64_t>(::GetCurrentProcessId());
#else
    return static_cast<std::uint64_t>(::getpid());
#endif
}

std::filesystem::path fault_scratch_dir()
{
    static std::atomic<std::uint64_t> counter{0};
    const auto id = counter.fetch_add(1, std::memory_order_relaxed);
    const auto dir = std::filesystem::temp_directory_path() /
                     ("vehicle_sil_can_netsim_faults_" + std::to_string(current_pid()) + "_" + std::to_string(id));
    std::filesystem::create_directories(dir);
    return dir;
}

void SilKitCALL noop_metadata_callback(void*, const char*, const char*, const char*) {}

struct TapFramesState
{
    std::mutex mutex;
    bool closed = false;
    std::vector<std::pair<int, std::int64_t>> frames;
};

struct WarningLogState
{
    std::mutex mutex;
    std::vector<std::string> warnings;
};

/// Stops every runtime before scope exit (normal or exception unwind) destroys Host,
/// RawChannel, SilKitCanPort, or callback-captured locals (see bind_host.hpp).
struct StopRuntimesGuard
{
    std::vector<ParticipantRuntime*> runtimes;
    void stop_all() noexcept
    {
        for (auto* rt : runtimes)
        {
            if (rt != nullptr)
            {
                rt->stop("test cleanup");
            }
        }
        runtimes.clear();
    }
    ~StopRuntimesGuard() { stop_all(); }
};

struct StraddleCaseResult
{
    std::vector<std::pair<int, std::int64_t>> dash_rx;
    std::vector<std::pair<int, std::int64_t>> tap_rx;
    std::vector<TransmitEvent> tx_events;
    vehicle_sil::can::CanBusSimulatorStatistics sim_stats{};
    std::size_t port_outstanding = 0;
    std::size_t raw_outstanding = 0;
    std::uint64_t port_uncorrelated = 0;
};

StraddleCaseResult run_straddle_case(const CanFaultRule& rule, SimTime burstAt = SimTime{} + 290ms,
                                     SimTime stopAt = SimTime{} + 350ms)
{
    InProcessRegistry reg;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "Engine", "Dashboard", "Tap"};
    ctrlOpts.stop_at = stopAt - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    simOpts.faults.push_back(rule);

    // Declared before `nsRt` so `nsRt` stops and destroys its step handler before `sim`.
    std::unique_ptr<CanBusSimulator> sim;
    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{5ms, std::nullopt, stopAt}));
    sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts);
    nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{5ms, std::nullopt, stopAt}));
    auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPortOptions po;
    po.bitrate = 500'000;
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    StraddleCaseResult out;
    engRaw.on_transmit([&](const TransmitEvent& e) { out.tx_events.push_back(e); });
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        if (now == burstAt)
        {
            for (std::uint8_t seq = 0; seq < 25; ++seq)
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF1000u, seq), seq) == RawSendStatus::Ok);
            }
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    ParticipantRuntime dashRt(coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{5ms, std::nullopt, stopAt}));
    auto* dashCan = dashRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort dashPort(*dashCan, po);
    Host dashHost;
    RawChannel dashRaw;
    dashRaw.on_frame([&](const TimedFrame& tf) {
        out.dash_rx.emplace_back(static_cast<int>(tf.frame.id - 0x18FF1000u), to_ns(tf.time));
    });
    dashHost.add(dashRaw, dashPort);
    dashRt.add_communication_ready_handler([&] { dashPort.start(); });
    bind_host(dashRt, dashHost);

    auto tapState = std::make_shared<TapFramesState>();
    ParticipantRuntime tapRt(coordinated_options("Tap", reg.uri, VirtualTimeOptions{5ms, std::nullopt, stopAt}));
    auto* tapCan = tapRt.participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
    tapCan->AddFrameHandler(
        [tapState](sk::ICanController*, const sk::CanFrameEvent& e) {
            const std::lock_guard lk(tapState->mutex);
            if (!tapState->closed)
            {
                tapState->frames.emplace_back(static_cast<int>(e.frame.canId - 0x18FF1000u), e.timestamp.count());
            }
        },
        static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    tapRt.add_communication_ready_handler([tapCan, tapState] {
        {
            const std::lock_guard lk(tapState->mutex);
            if (tapState->closed)
            {
                return;
            }
        }
        tapCan->Start();
    });
    tapRt.set_step_handler([](SimTime, SimDuration) {});

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &dashRt, &tapRt};
    StopRuntimesGuard stopGuard{runtimes};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    ctrl.wait_until_finished(scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }
    {
        const std::lock_guard lk(tapState->mutex);
        tapState->closed = true;
        out.tap_rx = tapState->frames;
    }

    out.port_outstanding = engPort.statistics().outstanding + dashPort.statistics().outstanding;
    out.raw_outstanding = engRaw.statistics().outstanding + dashRaw.statistics().outstanding;
    out.port_uncorrelated = engPort.statistics().tx_uncorrelated + dashPort.statistics().tx_uncorrelated;
    out.sim_stats = sim->statistics("CAN1");

    stopGuard.stop_all();
    engPort.close();
    dashPort.close();
    CHECK(!engHost.failed());
    CHECK(!dashHost.failed());
    return out;
}

} // namespace

TEST_CASE(controller_metadata_api_rejects_null_and_clears_output_on_miss)
{
    SilKit_Bool found = SilKit_True;
    alignas(std::max_align_t) unsigned char dummyStorage[sizeof(void*)]{};
    auto* nonNullSim = reinterpret_cast<SilKit_Experimental_NetworkSimulator*>(dummyStorage);
    CHECK_EQ(SilKit_Experimental_NetworkSimulator_GetControllerMetadata(
                 nullptr, 1, &found, nullptr, &noop_metadata_callback),
             SilKit_ReturnCode_BADPARAMETER);
    CHECK_EQ(SilKit_Experimental_NetworkSimulator_GetControllerMetadata(
                 nonNullSim, 1, nullptr, nullptr, &noop_metadata_callback),
             SilKit_ReturnCode_BADPARAMETER);
    CHECK_EQ(SilKit_Experimental_NetworkSimulator_GetControllerMetadata(
                 nonNullSim, 1, &found, nullptr, nullptr),
             SilKit_ReturnCode_BADPARAMETER);

    InProcessRegistry reg;
    auto cfg = SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(reg.uri));
    auto part = SilKit::CreateParticipant(cfg, "MetaProbe", reg.uri);
    auto* netSim = SilKit::Experimental::Participant::CreateNetworkSimulator(part.get());

    ns::ControllerMetadata dirty{"stale_participant", "stale_controller", "stale_network"};
    CHECK(!netSim->GetControllerMetadata(0, dirty));
    CHECK(dirty.participantName.empty());
    CHECK(dirty.controllerName.empty());
    CHECK(dirty.networkName.empty());

    dirty = {"stale_participant", "stale_controller", "stale_network"};
    CHECK(!netSim->GetControllerMetadata(999'999, dirty));
    CHECK(dirty.participantName.empty());
    CHECK(dirty.controllerName.empty());
    CHECK(dirty.networkName.empty());
}

TEST_CASE(fault_rule_validation_rejects_invalid_rules_in_constructor_and_cli)
{
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"", "Engine", "", CanFaultDirection::Tx, at(0ms), at(100ms), true}});
        },
        "network must not be empty"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"CAN1", "", "", CanFaultDirection::Tx, at(0ms), at(100ms), true}});
        },
        "participant must not be empty"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"TYPO_CAN", "Engine", "", CanFaultDirection::Tx, at(0ms), at(100ms), true}});
        },
        "unknown network 'TYPO_CAN'"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"CAN1", "Engine", "", CanFaultDirection::Tx, at(-1ms), at(100ms), true}});
        },
        "0 <= from < until"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"CAN1", "Engine", "", CanFaultDirection::Tx, at(100ms), at(100ms), true}});
        },
        "0 <= from < until"));
    CHECK(throws_with<std::invalid_argument>(
        [] {
            CanBusSimulator::validate_fault_rules(
                {"CAN1"}, {{"CAN1", "Engine", "", CanFaultDirection::Tx, at(200ms), at(100ms), true}});
        },
        "0 <= from < until"));

    InProcessRegistry reg;
    auto cfg = SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(reg.uri));
    auto part = SilKit::CreateParticipant(cfg, "CtorValidation", reg.uri);
    CanBusSimulatorOptions badOpts;
    badOpts.faults.push_back({"CAN1", "", "CAN1", CanFaultDirection::Both, at(0ms), at(100ms), true});
    CHECK(throws_with<std::invalid_argument>(
        [&] { CanBusSimulator sim(*part, {"CAN1"}, badOpts); }, "participant must not be empty"));

    vehicle_sil::process::CaptureOptions capOpts;
    capOpts.timeout = scaled_timeout(15s);

    const auto helpRun = vehicle_sil::process::run_captured(VEHICLE_SIL_CAN_BUS_SIMULATOR, {"--help"}, capOpts);
    CHECK(helpRun.exit_code && *helpRun.exit_code == 0);
    CHECK(helpRun.standard_output.find("--fault") != std::string::npos);
    CHECK(helpRun.standard_output.find("<network>:<participant>[/<controller>]:<tx|rx|both>:<from_ms>:<until_ms>") !=
          std::string::npos);
    CHECK(helpRun.standard_output.find("--fault-report") != std::string::npos);

    const auto configPath = fault_scratch_dir() / "netsim-cli-val.yaml";
    std::ofstream(configPath) << "SchemaVersion: 1\n"
                                 "SimulationStepSizeNanoseconds: 5000000\n"
                                 "SimulatedNetworks:\n"
                                 "  - Name: CAN1\n"
                                 "    Type: CAN\n";
    const std::string cfgArg = vehicle_sil::process::utf8_from_path(configPath);

    const std::vector<std::string> usageErrorSpecs{
        "",
        "::both:0:100",
        "CAN1::tx:0:100",
        "CAN1:/CAN1_Primary:tx:0:100",
        "CAN1:DualCtrlPeer/:tx:0:100",
        "CAN1:Engine/Ctrl1/Ctrl2:tx:0:100",
        "CAN1:DualCtrlPeer:CAN1_Primary:tx:0:100",
        "CAN1:Engine:bad_dir:0:100",
        "CAN1:Engine:tx:-5:100",
        "CAN1:Engine:tx:100:100",
        "CAN1:Engine:tx:200:100",
    };
    for (const auto& spec : usageErrorSpecs)
    {
        const auto res =
            vehicle_sil::process::run_captured(VEHICLE_SIL_CAN_BUS_SIMULATOR, {"--fault", spec, cfgArg}, capOpts);
        CHECK(res.exit_code && *res.exit_code == 4);
    }

    const auto unknownNet = vehicle_sil::process::run_captured(
        VEHICLE_SIL_CAN_BUS_SIMULATOR, {"--fault", "TYPO_CAN:Engine:tx:0:100", cfgArg}, capOpts);
    CHECK(unknownNet.exit_code && *unknownNet.exit_code == 3);
    CHECK(unknownNet.standard_output.find("TYPO_CAN") != std::string::npos);

    const auto emptyReport = vehicle_sil::process::run_captured(
        VEHICLE_SIL_CAN_BUS_SIMULATOR, {"--fault-report", "", cfgArg}, capOpts);
    CHECK(emptyReport.exit_code && *emptyReport.exit_code == 4);

    const auto missingReportVal = vehicle_sil::process::run_captured(
        VEHICLE_SIL_CAN_BUS_SIMULATOR, {cfgArg, "--fault-report"}, capOpts);
    CHECK(missingReportVal.exit_code && *missingReportVal.exit_code == 4);

    // --start-timeout-ms accepts up to 1e12 ms (matching ecu_executable::kMaxMillis) and rejects 1e12 + 1.
    const auto maxStartTimeoutAccepted = vehicle_sil::process::run_captured(
        VEHICLE_SIL_CAN_BUS_SIMULATOR,
        {"--start-timeout-ms", "1000000000000", "--fault", "TYPO_CAN:Engine:tx:0:100", cfgArg}, capOpts);
    CHECK(maxStartTimeoutAccepted.exit_code && *maxStartTimeoutAccepted.exit_code == 3);

    const auto overMaxStartTimeoutRejected = vehicle_sil::process::run_captured(
        VEHICLE_SIL_CAN_BUS_SIMULATOR, {"--start-timeout-ms", "1000000000001", cfgArg}, capOpts);
    CHECK(overMaxStartTimeoutRejected.exit_code && *overMaxStartTimeoutRejected.exit_code == 4);
}

TEST_CASE(wire_cut_straddling_frame_preserves_fifo_order_zero_tap_leak_and_tx_rx_symmetry)
{
    // 25 extended 8-byte frames at 500 kbit/s (262 us each) sent at t = 290 ms with step_sim = 5 ms:
    // frames 0..18 finish in 295.262 .. 299.978 ms (< 300 ms); frame 19 starts at 299.978 ms and
    // would finish at 300.240 ms (straddling T1 = 300 ms); frames 20..24 remain queued at 300 ms.
    const auto txCut =
        run_straddle_case({"CAN1", "Engine", "", CanFaultDirection::Tx, at(300ms), at(900ms), true});
    const auto rxCut =
        run_straddle_case({"CAN1", "Dashboard", "", CanFaultDirection::Rx, at(300ms), at(900ms), true});
    const auto bothCut =
        run_straddle_case({"CAN1", "Engine", "", CanFaultDirection::Both, at(300ms), at(900ms), true});

    CHECK_EQ(txCut.dash_rx.size(), 19u);
    CHECK(txCut.dash_rx == rxCut.dash_rx);
    CHECK(txCut.dash_rx == bothCut.dash_rx);
    CHECK_EQ(txCut.dash_rx.back().first, 18);
    CHECK_EQ(txCut.dash_rx.back().second, 299'978'000LL);

    const auto count_in_window = [](const std::vector<std::pair<int, std::int64_t>>& frames) {
        return std::count_if(frames.begin(), frames.end(), [](const auto& p) {
            return p.second >= 300'000'000LL && p.second < 900'000'000LL;
        });
    };
    CHECK_EQ(txCut.tap_rx.size(), 19u);
    CHECK_EQ(count_in_window(txCut.tap_rx), 0);
    CHECK_EQ(bothCut.tap_rx.size(), 19u);
    CHECK_EQ(count_in_window(bothCut.tap_rx), 0);
    CHECK_EQ(rxCut.tap_rx.size(), 25u);
    CHECK_EQ(count_in_window(rxCut.tap_rx), 6);

    for (const auto* res : {&txCut, &bothCut})
    {
        CHECK_EQ(res->tx_events.size(), 25u);
        for (std::size_t i = 0; i < res->tx_events.size(); ++i)
        {
            CHECK_EQ(res->tx_events[i].token, i);
            if (i < 19)
            {
                CHECK(res->tx_events[i].kind == TransmitEvent::Kind::Completed);
                CHECK(res->tx_events[i].time < at(300ms));
            }
            else
            {
                CHECK(res->tx_events[i].kind == TransmitEvent::Kind::Failed);
                CHECK(res->tx_events[i].time == at(300ms));
            }
            if (i > 0)
            {
                CHECK(res->tx_events[i - 1].time <= res->tx_events[i].time);
            }
        }
        CHECK_EQ(res->sim_stats.transmissions, 19u);
        CHECK_EQ(res->sim_stats.fault_tx_canceled, 6u);
        CHECK_EQ(res->port_outstanding, 0u);
        CHECK_EQ(res->raw_outstanding, 0u);
        CHECK_EQ(res->port_uncorrelated, 0u);
    }
    CHECK_EQ(rxCut.sim_stats.transmissions, 25u);
    CHECK_EQ(rxCut.sim_stats.fault_tx_canceled, 0u);
    CHECK_EQ(rxCut.sim_stats.fault_rx_suppressed, 6u);
    CHECK_EQ(rxCut.port_outstanding, 0u);
    CHECK_EQ(rxCut.raw_outstanding, 0u);
}

TEST_CASE(cross_step_slow_bus_straddle_and_mid_step_split_keep_strict_fifo_order)
{
    // Part A: 50 kbit/s (2.620 ms per 8-byte extended frame) with 1 ms steps and T1 = 100 ms.
    // Engine sends seq 0, 1, 2 at 98 ms and seq 3 at 99 ms:
    // - At step 99 ms, seq 0 starts at 99.000 ms (straddling 100 ms -> held until 100 ms) while
    //   seq 1, 2 stay queued in CanBusModel.
    // - At step 100 ms, seq 0 (in flight) and seq 1, 2 (in CanBusModel) are canceled BEFORE seq 3 (in StepInbox).
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 115ms;

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetSim", "Engine", "Tap"};
        ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
        SimulationController ctrl(ctrlOpts);

        CanBusSimulatorOptions simOpts;
        simOpts.default_bitrate = 50'000;
        simOpts.faults.push_back({"CAN1", "Engine", "", CanFaultDirection::Tx, at(100ms), at(200ms), true});

        std::unique_ptr<CanBusSimulator> sim;
        ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts);
        nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPortOptions po;
        po.bitrate = 50'000;
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        std::vector<TransmitEvent> events;
        engRaw.on_transmit([&](const TransmitEvent& e) { events.push_back(e); });
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            if (now == at(98ms))
            {
                for (std::uint8_t seq = 0; seq < 3; ++seq)
                {
                    CHECK(engRaw.send(make_seq_frame(0x18FF2000u, seq), seq) == RawSendStatus::Ok);
                }
            }
            else if (now == at(99ms))
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF2000u, 3), 3) == RawSendStatus::Ok);
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        auto tapState = std::make_shared<TapFramesState>();
        ParticipantRuntime tapRt(coordinated_options("Tap", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        auto* tapCan = tapRt.participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
        tapCan->AddFrameHandler(
            [tapState](sk::ICanController*, const sk::CanFrameEvent& e) {
                const std::lock_guard lk(tapState->mutex);
                if (!tapState->closed)
                {
                    tapState->frames.emplace_back(static_cast<int>(e.frame.canId), e.timestamp.count());
                }
            },
            static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
        tapRt.add_communication_ready_handler([tapCan, tapState] {
            {
                const std::lock_guard lk(tapState->mutex);
                if (tapState->closed)
                {
                    return;
                }
            }
            tapCan->Start();
        });
        tapRt.set_step_handler([](SimTime, SimDuration) {});

        std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &tapRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        ctrl.wait_until_finished(scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }
        std::size_t tapCount = 0;
        {
            const std::lock_guard lk(tapState->mutex);
            tapState->closed = true;
            tapCount = tapState->frames.size();
        }
        stopGuard.stop_all();
        engPort.close();
        CHECK(!engHost.failed());

        CHECK_EQ(tapCount, 0u);
        CHECK_EQ(events.size(), 4u);
        for (std::size_t i = 0; i < 4; ++i)
        {
            CHECK(events[i].kind == TransmitEvent::Kind::Failed);
            CHECK_EQ(events[i].token, i);
            CHECK(events[i].time == at(100ms));
        }
        CHECK_EQ(sim->statistics("CAN1").transmissions, 0u);
        CHECK_EQ(sim->statistics("CAN1").fault_tx_canceled, 4u);
        CHECK_EQ(engPort.statistics().outstanding, 0u);
        CHECK_EQ(engRaw.statistics().outstanding, 0u);
    }

    // Part B: Mid-step split at T1 = 102 ms inside step_sim = 10 ms ([100, 110) ms) with 32-frame burst at 90 ms.
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 130ms;

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetSim", "Engine", "Tap"};
        ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
        SimulationController ctrl(ctrlOpts);

        CanBusSimulatorOptions simOpts;
        simOpts.default_bitrate = 500'000;
        simOpts.faults.push_back({"CAN1", "Engine", "", CanFaultDirection::Tx, at(102ms), at(200ms), true});

        auto warnState = std::make_shared<WarningLogState>();
        std::unique_ptr<CanBusSimulator> sim;
        ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
        sim = std::make_unique<CanBusSimulator>(
            nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts,
            [warnState](CanBusSimulator::LogLevel lvl, std::string_view msg) {
                if (lvl == CanBusSimulator::LogLevel::Warning)
                {
                    const std::lock_guard lk(warnState->mutex);
                    warnState->warnings.emplace_back(msg);
                }
            });
        nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPortOptions po;
        po.bitrate = 500'000;
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        std::vector<TransmitEvent> events;
        engRaw.on_transmit([&](const TransmitEvent& e) { events.push_back(e); });
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            if (now == at(90ms))
            {
                for (std::uint8_t seq = 0; seq < 32; ++seq)
                {
                    CHECK(engRaw.send(make_seq_frame(0x18FF3000u, seq), seq) == RawSendStatus::Ok);
                }
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        auto tapState = std::make_shared<TapFramesState>();
        ParticipantRuntime tapRt(coordinated_options("Tap", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
        auto* tapCan = tapRt.participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
        tapCan->AddFrameHandler(
            [tapState](sk::ICanController*, const sk::CanFrameEvent& e) {
                const std::lock_guard lk(tapState->mutex);
                if (!tapState->closed)
                {
                    tapState->frames.emplace_back(static_cast<int>(e.frame.canId - 0x18FF3000u), e.timestamp.count());
                }
            },
            static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
        tapRt.add_communication_ready_handler([tapCan, tapState] {
            {
                const std::lock_guard lk(tapState->mutex);
                if (tapState->closed)
                {
                    return;
                }
            }
            tapCan->Start();
        });
        tapRt.set_step_handler([](SimTime, SimDuration) {});

        std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &tapRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        ctrl.wait_until_finished(scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }
        std::vector<std::pair<int, std::int64_t>> tapFrames;
        {
            const std::lock_guard lk(tapState->mutex);
            tapState->closed = true;
            tapFrames = tapState->frames;
        }
        std::vector<std::string> warnings;
        {
            const std::lock_guard lk(warnState->mutex);
            warnings = warnState->warnings;
        }
        stopGuard.stop_all();
        engPort.close();
        CHECK(!engHost.failed());

        CHECK_EQ(tapFrames.size(), 7u);
        for (const auto& [seq, ts] : tapFrames)
        {
            (void)seq;
            CHECK(ts < 102'000'000LL);
        }
        CHECK_EQ(events.size(), 32u);
        for (std::size_t i = 0; i < 32; ++i)
        {
            CHECK_EQ(events[i].token, i);
            if (i < 7)
            {
                CHECK(events[i].kind == TransmitEvent::Kind::Completed);
                CHECK(events[i].time < at(102ms));
            }
            else
            {
                CHECK(events[i].kind == TransmitEvent::Kind::Failed);
                CHECK(events[i].time == at(102ms));
            }
        }
        CHECK_EQ(sim->statistics("CAN1").transmissions, 7u);
        CHECK_EQ(sim->statistics("CAN1").fault_tx_canceled, 25u);
        CHECK_EQ(warnings.size(), 1u);
        if (!warnings.empty())
        {
            CHECK(warnings[0].find("not aligned to simulator step") != std::string::npos);
        }
    }
}

TEST_CASE(straddling_wire_cut_frees_bus_at_cutoff_and_defers_until_cutoff_preserving_reset_fifo)
{
    // Part A: At 10 kbit/s, an 8-byte extended frame takes 13.1 ms and a 0-byte standard frame
    // takes 4.7 ms. FaultySender starts an extended frame at 99 ms (normal end 112.1 ms) and is
    // cut by [100 ms, 101 ms). Truncating bus_free() to 100 ms allows HealthySender's urgent 0x001
    // frame (ready at 100 ms) to transmit at [100.0 ms, 104.7 ms] instead of jamming until 112.1 ms.
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 120ms;

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetSim", "FaultySender", "HealthySender", "Receiver"};
        ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
        SimulationController ctrl(ctrlOpts);

        CanBusSimulatorOptions simOpts;
        simOpts.default_bitrate = 10'000;
        simOpts.faults.push_back({"CAN1", "FaultySender", "", CanFaultDirection::Tx, at(100ms), at(101ms), true});

        std::unique_ptr<CanBusSimulator> sim;
        ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts);
        nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

        SilKitCanPortOptions po;
        po.bitrate = 10'000;

        ParticipantRuntime faultyRt(
            coordinated_options("FaultySender", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        auto* faultyCan = faultyRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPort faultyPort(*faultyCan, po);
        Host faultyHost;
        RawChannel faultyRaw;
        std::vector<TransmitEvent> faultyEvents;
        faultyRaw.on_transmit([&](const TransmitEvent& e) { faultyEvents.push_back(e); });
        faultyHost.add(faultyRaw, faultyPort);
        faultyHost.set_application([&](SimTime now) {
            if (now == at(98ms))
            {
                CHECK(faultyRaw.send(make_seq_frame(0x18FF4000u, 0), 7) == RawSendStatus::Ok);
            }
        });
        faultyRt.add_communication_ready_handler([&] { faultyPort.start(); });
        bind_host(faultyRt, faultyHost);

        ParticipantRuntime healthyRt(
            coordinated_options("HealthySender", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        auto* healthyCan = healthyRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPort healthyPort(*healthyCan, po);
        Host healthyHost;
        RawChannel healthyRaw;
        healthyHost.add(healthyRaw, healthyPort);
        healthyHost.set_application([&](SimTime now) {
            if (now == at(99ms))
            {
                Frame urgent{};
                urgent.id = 0x001u;
                urgent.format = IdFormat::Standard;
                urgent.length = 0;
                CHECK(healthyRaw.send(urgent, 1) == RawSendStatus::Ok);
            }
        });
        healthyRt.add_communication_ready_handler([&] { healthyPort.start(); });
        bind_host(healthyRt, healthyHost);

        ParticipantRuntime rxRt(coordinated_options("Receiver", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        auto* rxCan = rxRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPort rxPort(*rxCan, po);
        Host rxHost;
        RawChannel rxRaw;
        std::vector<TimedFrame> rxFrames;
        rxRaw.on_frame([&](const TimedFrame& tf) { rxFrames.push_back(tf); });
        rxHost.add(rxRaw, rxPort);
        rxRt.add_communication_ready_handler([&] { rxPort.start(); });
        bind_host(rxRt, rxHost);

        std::vector<ParticipantRuntime*> runtimes{&nsRt, &faultyRt, &healthyRt, &rxRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        ctrl.wait_until_finished(scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }

        CHECK_EQ(faultyPort.statistics().outstanding, 0u);
        CHECK_EQ(healthyPort.statistics().outstanding, 0u);
        stopGuard.stop_all();
        faultyPort.close();
        healthyPort.close();
        rxPort.close();

        CHECK_EQ(sim->statistics("CAN1").fault_tx_canceled, 1u);
        CHECK_EQ(sim->statistics("CAN1").transmissions, 1u);
        CHECK_EQ(faultyEvents.size(), 1u);
        if (!faultyEvents.empty())
        {
            CHECK(faultyEvents[0].kind == TransmitEvent::Kind::Failed);
            CHECK_EQ(faultyEvents[0].token, 7u);
            CHECK(faultyEvents[0].time == at(100ms));
        }
        CHECK_EQ(rxFrames.size(), 1u);
        if (!rxFrames.empty())
        {
            CHECK_EQ(rxFrames[0].frame.id, 0x001u);
            CHECK_EQ(to_ns(rxFrames[0].time), 104'700'000LL);
        }
    }

    // Part B: At 50 kbit/s (2.62 ms per frame), step_sim = 1 ms, Engine sends token 0 and token 1 at
    // 98 ms and calls Reset() + Start() at 99 ms. Verify strict FIFO order (token 0 before token 1)
    // both when Reset() precedes T1 = 101 ms (`now < T1`) AND when Reset() coincides with T1 = 100 ms (`now == T1`).
    for (const SimDuration t1 : {101ms, 100ms})
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 115ms;

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetSim", "Engine"};
        ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
        SimulationController ctrl(ctrlOpts);

        CanBusSimulatorOptions simOpts;
        simOpts.default_bitrate = 50'000;
        simOpts.faults.push_back({"CAN1", "Engine", "", CanFaultDirection::Tx, at(t1), at(200ms), true});

        std::unique_ptr<CanBusSimulator> sim;
        ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts);
        nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

        SilKitCanPortOptions po;
        po.bitrate = 50'000;
        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{1ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        std::vector<TransmitEvent> events;
        engRaw.on_transmit([&](const TransmitEvent& e) { events.push_back(e); });
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            if (now == at(98ms))
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF4100u, 0), 0) == RawSendStatus::Ok);
                CHECK(engRaw.send(make_seq_frame(0x18FF4100u, 1), 1) == RawSendStatus::Ok);
            }
            else if (now == at(99ms))
            {
                engCan->Reset();
                engCan->Start();
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        ctrl.wait_until_finished(scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }
        CHECK_EQ(engPort.statistics().outstanding, 0u);
        CHECK_EQ(engRaw.statistics().outstanding, 0u);
        stopGuard.stop_all();
        engPort.close();

        CHECK_EQ(events.size(), 2u);
        if (events.size() == 2)
        {
            CHECK(events[0].kind == TransmitEvent::Kind::Failed);
            CHECK_EQ(events[0].token, 0u);
            CHECK(events[1].kind == TransmitEvent::Kind::Failed);
            CHECK_EQ(events[1].token, 1u);
            CHECK(events[0].time <= events[1].time);
        }
        const auto st = sim->statistics("CAN1");
        CHECK_EQ(st.fault_tx_canceled + st.rejected_requests, 2u);
        if (t1 == 101ms)
        {
            CHECK_EQ(st.fault_tx_canceled, 0u);
            CHECK_EQ(st.rejected_requests, 2u);
        }
    }

    // Part C: Standard 500 kbit/s (step_sim = 5 ms), Engine:tx:[300 ms, 900 ms), 25-frame burst at
    // 290 ms + Reset() at 295 ms (`T1 == now == 300 ms`). All 25 tokens (0..24) must arrive in strict FIFO order.
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 320ms;

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetSim", "Engine"};
        ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
        SimulationController ctrl(ctrlOpts);

        CanBusSimulatorOptions simOpts;
        simOpts.default_bitrate = 500'000;
        simOpts.faults.push_back({"CAN1", "Engine", "", CanFaultDirection::Tx, at(300ms), at(900ms), true});

        std::unique_ptr<CanBusSimulator> sim;
        ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
        sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts);
        nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

        SilKitCanPortOptions po;
        po.bitrate = 500'000;
        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        std::vector<TransmitEvent> events;
        engRaw.on_transmit([&](const TransmitEvent& e) { events.push_back(e); });
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            if (now == at(290ms))
            {
                for (std::uint8_t seq = 0; seq < 25; ++seq)
                {
                    CHECK(engRaw.send(make_seq_frame(0x18FF4300u, seq), seq) == RawSendStatus::Ok);
                }
            }
            else if (now == at(295ms))
            {
                engCan->Reset();
                engCan->Start();
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        ctrl.wait_until_finished(scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }
        CHECK_EQ(engPort.statistics().outstanding, 0u);
        CHECK_EQ(engRaw.statistics().outstanding, 0u);
        stopGuard.stop_all();
        engPort.close();

        CHECK_EQ(events.size(), 25u);
        for (std::size_t i = 0; i < events.size(); ++i)
        {
            CHECK_EQ(events[i].token, i);
            if (i > 0)
            {
                CHECK(events[i - 1].time <= events[i].time);
            }
        }
    }
}

TEST_CASE(rx_cutoff_suppresses_t2_straddling_frames_with_per_frame_tx_rx_both_symmetry)
{
    // Part A: Periodic single frames across T2 = 200 ms at 50 kbit/s (2.62 ms/frame, step_sim = 2 ms).
    // Frames sent at {94, 196, 200} ms occupy wire intervals [96.0, 98.62], [198.0, 200.62], [202.0, 204.62] ms.
    // The 196 ms frame starts at 198.0 ms < T2 = 200 ms and ends at 200.62 ms > T2, so TX, RX, and Both
    // rules on [100 ms, 200 ms) all suppress it and deliver the exact same {94, 200} ms set.
    const auto run_single_t2 = [](const CanFaultRule& rule) {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 220ms;

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetSim", "Engine", "Dashboard"};
        ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
        SimulationController ctrl(ctrlOpts);

        CanBusSimulatorOptions simOpts;
        simOpts.default_bitrate = 50'000;
        simOpts.faults.push_back(rule);

        std::unique_ptr<CanBusSimulator> sim;
        ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{2ms, std::nullopt, kStop}));
        sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts);
        nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

        SilKitCanPortOptions po;
        po.bitrate = 50'000;

        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{2ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            const auto ms = to_ns(now) / 1'000'000;
            if (ms == 94 || ms == 196 || ms == 200)
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF4200u, static_cast<std::uint8_t>(ms)),
                                  static_cast<std::uint64_t>(ms)) == RawSendStatus::Ok);
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        ParticipantRuntime dashRt(
            coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{2ms, std::nullopt, kStop}));
        auto* dashCan = dashRt.participant().CreateCanController("CAN1", "CAN1");
        SilKitCanPort dashPort(*dashCan, po);
        Host dashHost;
        RawChannel dashRaw;
        std::vector<int> dashSentMs;
        dashRaw.on_frame([&](const TimedFrame& tf) { dashSentMs.push_back(static_cast<int>(tf.frame.data[0])); });
        dashHost.add(dashRaw, dashPort);
        dashRt.add_communication_ready_handler([&] { dashPort.start(); });
        bind_host(dashRt, dashHost);

        std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &dashRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        ctrl.wait_until_finished(scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }
        stopGuard.stop_all();
        engPort.close();
        dashPort.close();
        return dashSentMs;
    };

    const auto txSingle = run_single_t2({"CAN1", "Engine", "", CanFaultDirection::Tx, at(100ms), at(200ms), true});
    const auto rxSingle = run_single_t2({"CAN1", "Dashboard", "", CanFaultDirection::Rx, at(100ms), at(200ms), true});
    const auto bothSingle = run_single_t2({"CAN1", "Engine", "", CanFaultDirection::Both, at(100ms), at(200ms), true});
    CHECK(txSingle == (std::vector<int>{94, 200}));
    CHECK(rxSingle == txSingle);
    CHECK(bothSingle == txSingle);

    // Part B: 25-frame burst at 890 ms across T2 = 900 ms under Dashboard:rx:[300 ms, 900 ms).
    // Frames 0..18 finish < 900 ms, frame 19 straddles T2 (899.978 .. 900.240 ms) and is ALSO suppressed,
    // while unfaulted Engine's remaining queued frames 20..24 start at >= 900.240 ms >= T2 and deliver.
    const auto rxBurstAtT2 = run_straddle_case(
        {"CAN1", "Dashboard", "", CanFaultDirection::Rx, at(300ms), at(900ms), true}, at(890ms), at(930ms));
    CHECK_EQ(rxBurstAtT2.sim_stats.transmissions, 25u);
    CHECK_EQ(rxBurstAtT2.sim_stats.fault_rx_suppressed, 20u);
    CHECK_EQ(rxBurstAtT2.dash_rx.size(), 5u);
    for (std::size_t i = 0; i < rxBurstAtT2.dash_rx.size(); ++i)
    {
        CHECK_EQ(rxBurstAtT2.dash_rx[i].first, static_cast<int>(20 + i));
    }
}

TEST_CASE(congested_pre_fault_queue_produces_zero_post_recovery_zombie_frames)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 240ms;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "Engine", "HighPrio", "Dashboard"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    simOpts.transmit_queue_capacity = 64;
    simOpts.faults.push_back({"CAN1", "Engine", "", CanFaultDirection::Tx, at(100ms), at(200ms), true});

    std::unique_ptr<CanBusSimulator> sim;
    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts);
    nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;
    po.transmit_queue_capacity = 64;

    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    std::vector<TransmitEvent> engTxEvents;
    engRaw.on_transmit([&](const TransmitEvent& e) { engTxEvents.push_back(e); });
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        if (now == at(90ms))
        {
            for (std::uint8_t i = 0; i < 6; ++i)
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF5000u, i, 90), i) == RawSendStatus::Ok);
            }
        }
        else if (now == at(210ms))
        {
            CHECK(engRaw.send(make_seq_frame(0x18FF5000u, 99, 210), 99) == RawSendStatus::Ok);
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    ParticipantRuntime hpRt(coordinated_options("HighPrio", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* hpCan = hpRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort hpPort(*hpCan, po);
    Host hpHost;
    RawChannel hpRaw;
    hpHost.add(hpRaw, hpPort);
    hpHost.set_application([&](SimTime now) {
        const auto ms = to_ns(now) / 1'000'000;
        if (ms >= 90 && ms <= 195)
        {
            for (std::uint8_t i = 0; i < 20; ++i)
            {
                static_cast<void>(hpRaw.send(make_seq_frame(0x00010000u, i)));
            }
        }
    });
    hpRt.add_communication_ready_handler([&] { hpPort.start(); });
    bind_host(hpRt, hpHost);

    SilKitCanPortOptions dashPo;
    dashPo.inbox_capacity = 2048;
    dashPo.bitrate = 500'000;
    ParticipantRuntime dashRt(coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* dashCan = dashRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort dashPort(*dashCan, dashPo);
    Host dashHost;
    RawChannel dashRaw({.receive_capacity = 2048});
    std::vector<std::pair<std::uint8_t, std::int64_t>> engFramesAtDash;
    dashRaw.on_frame([&](const TimedFrame& tf) {
        if ((tf.frame.id & 0xFFFF0000u) == 0x18FF0000u)
        {
            engFramesAtDash.emplace_back(tf.frame.data[1], to_ns(tf.time));
        }
    });
    dashHost.add(dashRaw, dashPort);
    dashRt.add_communication_ready_handler([&] { dashPort.start(); });
    bind_host(dashRt, dashHost);

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &hpRt, &dashRt};
    StopRuntimesGuard stopGuard{runtimes};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    ctrl.wait_until_finished(scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }

    CHECK_EQ(engPort.statistics().outstanding, 0u);
    CHECK_EQ(engRaw.statistics().outstanding, 0u);
    CHECK_EQ(hpPort.statistics().outstanding, 0u);
    CHECK_EQ(dashPort.statistics().outstanding, 0u);

    stopGuard.stop_all();
    engPort.close();
    hpPort.close();
    dashPort.close();

    CHECK_EQ(engFramesAtDash.size(), 1u);
    if (!engFramesAtDash.empty())
    {
        CHECK_EQ(engFramesAtDash[0].first, 210u);
        CHECK(engFramesAtDash[0].second > 215'000'000LL);
    }
    CHECK_EQ(sim->statistics("CAN1").fault_tx_canceled, 6u);
    CHECK_EQ(engTxEvents.size(), 7u);
    for (std::size_t i = 0; i < 6; ++i)
    {
        CHECK(engTxEvents[i].kind == TransmitEvent::Kind::Failed);
        CHECK_EQ(engTxEvents[i].token, i);
        CHECK(engTxEvents[i].time == at(100ms));
    }
    CHECK(engTxEvents[6].kind == TransmitEvent::Kind::Completed);
    CHECK_EQ(engTxEvents[6].token, 99u);
}

TEST_CASE(overlapping_rules_act_as_union_and_multi_controller_participant_isolates_target)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 130ms;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "DualCtrlPeer", "Receiver"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    auto tapState = std::make_shared<TapFramesState>();
    auto* tapCan = ctrl.runtime().participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
    tapCan->AddFrameHandler(
        [tapState](sk::ICanController*, const sk::CanFrameEvent& e) {
            const std::lock_guard lk(tapState->mutex);
            if (!tapState->closed)
            {
                tapState->frames.emplace_back(static_cast<int>(e.frame.canId), e.timestamp.count());
            }
        },
        static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    ctrl.runtime().add_communication_ready_handler([tapCan, tapState] {
        {
            const std::lock_guard lk(tapState->mutex);
            if (tapState->closed)
            {
                return;
            }
        }
        tapCan->Start();
    });

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    // Overlapping windows [30, 70) + [50, 90) = union [30, 90) on ONLY CAN1_Primary of DualCtrlPeer.
    simOpts.faults.push_back({"CAN1", "DualCtrlPeer", "CAN1_Primary", CanFaultDirection::Tx, at(30ms), at(70ms), true});
    simOpts.faults.push_back({"CAN1", "DualCtrlPeer", "CAN1_Primary", CanFaultDirection::Tx, at(50ms), at(90ms), true});
    // Participant-level RX rule on SimulationController with preserve_tap = true keeps tapCan receiving.
    simOpts.faults.push_back({"CAN1", "SimulationController", "", CanFaultDirection::Rx, at(30ms), at(90ms), true});

    std::unique_ptr<CanBusSimulator> sim;
    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts);
    nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;

    ParticipantRuntime dualRt(coordinated_options("DualCtrlPeer", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
    auto* cPrimary = dualRt.participant().CreateCanController("CAN1_Primary", "CAN1");
    auto* cBackup = dualRt.participant().CreateCanController("CAN1_Backup", "CAN1");
    SilKitCanPort pPrimary(*cPrimary, po);
    SilKitCanPort pBackup(*cBackup, po);
    Host dualHost;
    RawChannel rPrimary;
    RawChannel rBackup;
    std::vector<int> primaryOkMs;
    std::vector<int> primaryFailMs;
    std::vector<int> backupOkMs;
    rPrimary.on_transmit([&](const TransmitEvent& e) {
        const int sentMs = static_cast<int>(to_ns(e.send_time) / 1'000'000);
        if (e.kind == TransmitEvent::Kind::Completed)
        {
            primaryOkMs.push_back(sentMs);
        }
        else
        {
            primaryFailMs.push_back(sentMs);
        }
    });
    rBackup.on_transmit([&](const TransmitEvent& e) {
        CHECK(e.kind == TransmitEvent::Kind::Completed);
        backupOkMs.push_back(static_cast<int>(to_ns(e.send_time) / 1'000'000));
    });
    dualHost.add(rPrimary, pPrimary);
    dualHost.add(rBackup, pBackup);
    dualHost.set_application([&](SimTime now) {
        const int ms = static_cast<int>(to_ns(now) / 1'000'000);
        if (ms >= 10 && ms <= 100)
        {
            CHECK(rPrimary.send(make_seq_frame(0x18FFA000u, static_cast<std::uint8_t>(ms)), static_cast<std::uint64_t>(ms)) ==
                  RawSendStatus::Ok);
            CHECK(rBackup.send(make_seq_frame(0x18FFB000u, static_cast<std::uint8_t>(ms)), static_cast<std::uint64_t>(ms)) ==
                  RawSendStatus::Ok);
        }
    });
    dualRt.add_communication_ready_handler([&] {
        pPrimary.start();
        pBackup.start();
    });
    bind_host(dualRt, dualHost);

    ParticipantRuntime rxRt(coordinated_options("Receiver", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* rxCan = rxRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort rxPort(*rxCan, po);
    Host rxHost;
    RawChannel rxRaw;
    int primaryRxCount = 0;
    int backupRxCount = 0;
    rxRaw.on_frame([&](const TimedFrame& tf) {
        if ((tf.frame.id & 0xFFFFFF00u) == 0x18FFA000u)
        {
            ++primaryRxCount;
        }
        else if ((tf.frame.id & 0xFFFFFF00u) == 0x18FFB000u)
        {
            ++backupRxCount;
        }
    });
    rxHost.add(rxRaw, rxPort);
    rxRt.add_communication_ready_handler([&] { rxPort.start(); });
    bind_host(rxRt, rxHost);

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &dualRt, &rxRt};
    StopRuntimesGuard stopGuard{runtimes};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    ctrl.wait_until_finished(scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }
    std::size_t tapTotal = 0;
    {
        const std::lock_guard lk(tapState->mutex);
        tapState->closed = true;
        tapTotal = tapState->frames.size();
    }

    CHECK_EQ(pPrimary.statistics().outstanding, 0u);
    CHECK_EQ(pBackup.statistics().outstanding, 0u);
    CHECK_EQ(rPrimary.statistics().outstanding, 0u);
    CHECK_EQ(rBackup.statistics().outstanding, 0u);

    stopGuard.stop_all();
    pPrimary.close();
    pBackup.close();
    rxPort.close();

    CHECK(primaryOkMs == (std::vector<int>{10, 20, 90, 100}));
    CHECK(primaryFailMs == (std::vector<int>{30, 40, 50, 60, 70, 80}));
    CHECK_EQ(primaryRxCount, 4);
    CHECK_EQ(backupOkMs.size(), 10u);
    CHECK_EQ(backupRxCount, 10);
    CHECK_EQ(tapTotal, 14u);
    CHECK_EQ(sim->statistics("CAN1").fault_tx_canceled, 6u);
    CHECK_EQ(sim->statistics("CAN1").fault_rx_suppressed, 0u);

    const auto discovered = sim->controllers("CAN1");
    CHECK_EQ(discovered.size(), 4u);
    for (const auto& info : discovered)
    {
        CHECK(info.metadata_resolved);
        CHECK(info.discovered_before_step0);
        CHECK(info.network_name == "CAN1");
    }
    CHECK_EQ(sim->report_unmatched_faults(), 1u);
}

TEST_CASE(standard_silkit_participant_and_standalone_executable_interoperate_with_faults_and_warnings)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 130ms;

    const auto dir = fault_scratch_dir();
    const auto configPath = dir / "netsim-exec-fault.yaml";
    const auto logPath = dir / "netsim-exec-fault.log";
    std::ofstream(configPath) << "SchemaVersion: 1\n"
                                 "SimulationStepSizeNanoseconds: 5000000\n"
                                 "SimulatedNetworks:\n"
                                 "  - Name: CAN1\n"
                                 "    Type: CAN\n";

    vehicle_sil::process::ChildProcess simChild(
        VEHICLE_SIL_CAN_BUS_SIMULATOR,
        std::vector<std::string>{
            "--connect-uri",
            reg.uri,
            "--log",
            "info",
            "--start-timeout-ms",
            "60000",
            "--default-bitrate",
            "500000",
            "--fault",
            "CAN1:StandardPeer/StdCtrl:tx:40:80",
            "--fault",
            "CAN1:MissingParticipant:rx:13:500",
            vehicle_sil::process::utf8_from_path(configPath),
        },
        logPath);

    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (true)
    {
        std::ifstream log(logPath);
        const std::string text((std::istreambuf_iterator<char>(log)), std::istreambuf_iterator<char>());
        if (text.find("waiting for the simulation to start") != std::string::npos)
        {
            break;
        }
        if (simChild.poll() || std::chrono::steady_clock::now() > deadline)
        {
            throw std::runtime_error("vehicle_sil_can_bus_simulator did not start, log: " +
                                     vehicle_sil::process::utf8_from_path(logPath));
        }
        std::this_thread::sleep_for(10ms);
    }

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetworkSimulator", "StandardPeer", "Engine", "Dashboard"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    struct StdPeerState
    {
        std::mutex mutex;
        bool closed = false;
        int user_cookie = 42;
        int tx_ok = 0;
        int tx_canceled = 0;
        int echoed_cookie = 0;
        int rx_engine = 0;
    };
    auto stdState = std::make_shared<StdPeerState>();

    ParticipantRuntime stdRt(coordinated_options("StandardPeer", reg.uri, VirtualTimeOptions{20ms, std::nullopt, kStop}));
    auto* stdCan = stdRt.participant().CreateCanController("StdCtrl", "CAN1");
    stdCan->AddFrameTransmitHandler([stdState](sk::ICanController*, const sk::CanFrameTransmitEvent& ack) {
        const std::lock_guard lk(stdState->mutex);
        if (stdState->closed)
        {
            return;
        }
        if (ack.userContext == &stdState->user_cookie)
        {
            ++stdState->echoed_cookie;
        }
        if (ack.status == sk::CanTransmitStatus::Transmitted)
        {
            ++stdState->tx_ok;
        }
        else if (ack.status == sk::CanTransmitStatus::Canceled)
        {
            ++stdState->tx_canceled;
        }
    });
    stdCan->AddFrameHandler(
        [stdState](sk::ICanController*, const sk::CanFrameEvent& ev) {
            const std::lock_guard lk(stdState->mutex);
            if (!stdState->closed && ev.frame.canId == 0x18FF1000u)
            {
                ++stdState->rx_engine;
            }
        },
        static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    stdRt.add_communication_ready_handler([stdCan, stdState] {
        {
            const std::lock_guard lk(stdState->mutex);
            if (stdState->closed)
            {
                return;
            }
        }
        stdCan->SetBaudRate(500'000, 0, 0);
        stdCan->Start();
    });
    stdRt.set_step_handler([stdCan, stdState](SimTime now, SimDuration) {
        const auto ms = to_ns(now) / 1'000'000;
        if (ms >= 20 && ms <= 100)
        {
            const std::uint8_t payload[2] = {static_cast<std::uint8_t>(ms), 0xAB};
            sk::CanFrame f{};
            f.canId = 0x200u;
            f.dlc = 2;
            f.dataField = SilKit::Util::Span<const std::uint8_t>(payload, 2);
            stdCan->SendFrame(f, &stdState->user_cookie);
        }
    });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;

    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{20ms, std::nullopt, kStop}));
    auto* engCan = engRt.participant().CreateCanController("CAN", "CAN1");
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        const auto ms = to_ns(now) / 1'000'000;
        if (ms >= 20 && ms <= 100)
        {
            Frame f{};
            f.id = 0x18FF1000u;
            f.format = IdFormat::Extended;
            f.length = 8;
            f.data[0] = static_cast<std::uint8_t>(ms);
            CHECK(engRaw.send(f, static_cast<std::uint64_t>(ms)) == RawSendStatus::Ok);
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    ParticipantRuntime dashRt(coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* dashCan = dashRt.participant().CreateCanController("CAN", "CAN1");
    SilKitCanPort dashPort(*dashCan, po);
    Host dashHost;
    RawChannel dashRaw;
    std::vector<int> dashGotStdMs;
    int dashGotEngine = 0;
    dashRaw.on_frame([&](const TimedFrame& tf) {
        if (tf.frame.id == 0x200u)
        {
            dashGotStdMs.push_back(static_cast<int>(tf.frame.data[0]));
        }
        else if (tf.frame.id == 0x18FF1000u)
        {
            ++dashGotEngine;
        }
    });
    dashHost.add(dashRaw, dashPort);
    dashRt.add_communication_ready_handler([&] { dashPort.start(); });
    bind_host(dashRt, dashHost);

    std::vector<ParticipantRuntime*> runtimes{&stdRt, &engRt, &dashRt};
    StopRuntimesGuard stopGuard{runtimes};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    ctrl.wait_until_finished(scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }

    int stdTxOk = 0;
    int stdTxCanceled = 0;
    int stdEchoedCookie = 0;
    int stdRxEngine = 0;
    {
        const std::lock_guard lk(stdState->mutex);
        stdState->closed = true;
        stdTxOk = stdState->tx_ok;
        stdTxCanceled = stdState->tx_canceled;
        stdEchoedCookie = stdState->echoed_cookie;
        stdRxEngine = stdState->rx_engine;
    }

    CHECK_EQ(engPort.statistics().outstanding, 0u);
    CHECK_EQ(engRaw.statistics().outstanding, 0u);
    stopGuard.stop_all();
    engPort.close();
    dashPort.close();

    const auto exitCode = simChild.wait_for(scaled_timeout(30s));
    CHECK(exitCode && *exitCode == 0);

    CHECK_EQ(stdTxOk, 3);
    CHECK_EQ(stdTxCanceled, 2);
    CHECK_EQ(stdEchoedCookie, 5);
    CHECK_EQ(stdRxEngine, 5);
    CHECK(dashGotStdMs == (std::vector<int>{20, 80, 100}));
    CHECK_EQ(dashGotEngine, 5);

    std::ifstream finalLog(logPath);
    const std::string logText((std::istreambuf_iterator<char>(finalLog)), std::istreambuf_iterator<char>());
    CHECK(logText.find("fault_tx_canceled=2") != std::string::npos);
    CHECK(logText.find("fault_rx_suppressed=0") != std::string::npos);
    CHECK(logText.find("not aligned to simulator step") != std::string::npos);
    CHECK(logText.find("MissingParticipant") != std::string::npos);
    CHECK(logText.find("matched 0 controllers") != std::string::npos);
}

TEST_CASE(unmatched_and_short_window_diagnostics_warn_once_and_tap_override_modes_work)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 60ms;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "Engine"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    auto tapState = std::make_shared<TapFramesState>();
    auto* tapCan = ctrl.runtime().participant().CreateCanController("vehicle_sil_can_tap_CAN1", "CAN1");
    tapCan->AddFrameHandler(
        [tapState](sk::ICanController*, const sk::CanFrameEvent& e) {
            const std::lock_guard lk(tapState->mutex);
            if (!tapState->closed)
            {
                tapState->frames.emplace_back(static_cast<int>(e.frame.canId), e.timestamp.count());
            }
        },
        static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    ctrl.runtime().add_communication_ready_handler([tapCan, tapState] {
        {
            const std::lock_guard lk(tapState->mutex);
            if (tapState->closed)
            {
                return;
            }
        }
        tapCan->Start();
    });

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    // Rule 0: Expired unmatched rule (until = 5 ms <= kStop = 60 ms) AND shorter than step_sim = 10 ms ([0, 5) ms).
    simOpts.faults.push_back({"CAN1", "NoSuchPeerA", "", CanFaultDirection::Tx, at(0ms), at(5ms), true});
    // Rule 1: Unexpired unmatched rule at shutdown (until = 500 ms > kStop = 60 ms).
    simOpts.faults.push_back({"CAN1", "NoSuchPeerB", "", CanFaultDirection::Rx, at(10ms), at(500ms), true});
    // Rule 2: Explicit controller name targeting the passive tap controller suppresses tap RX in [20, 30) ms.
    simOpts.faults.push_back(
        {"CAN1", "SimulationController", "vehicle_sil_can_tap_CAN1", CanFaultDirection::Rx, at(20ms), at(30ms), true});
    // Rule 3: Participant-level rule with preserve_tap = false also suppresses tap RX in [30, 40) ms.
    simOpts.faults.push_back(
        {"CAN1", "SimulationController", "", CanFaultDirection::Rx, at(30ms), at(40ms), false});

    auto warnState = std::make_shared<WarningLogState>();
    std::unique_ptr<CanBusSimulator> sim;
    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
    sim = std::make_unique<CanBusSimulator>(
        nsRt.participant(), std::vector<std::string>{"CAN1"}, simOpts,
        [warnState](CanBusSimulator::LogLevel lvl, std::string_view msg) {
            if (lvl == CanBusSimulator::LogLevel::Warning)
            {
                const std::lock_guard lk(warnState->mutex);
                warnState->warnings.emplace_back(msg);
            }
        });
    nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;
    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
    auto* engCan = engRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        const auto ms = to_ns(now) / 1'000'000;
        // Sends at 0, 10, 20, 30, 40 ms -> drained at 10, 20, 30, 40, 50 ms:
        // drained at 20 ms suppressed by Rule 2 (explicit tap controller), drained at 30 ms suppressed by Rule 3 (preserve_tap = false).
        if (ms <= 40)
        {
            CHECK(engRaw.send(make_seq_frame(0x18FF9000u, static_cast<std::uint8_t>(ms)), static_cast<std::uint64_t>(ms)) ==
                  RawSendStatus::Ok);
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt};
    StopRuntimesGuard stopGuard{runtimes};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    ctrl.wait_until_finished(scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }
    std::size_t tapCount = 0;
    {
        const std::lock_guard lk(tapState->mutex);
        tapState->closed = true;
        tapCount = tapState->frames.size();
    }
    stopGuard.stop_all();
    engPort.close();

    {
        const std::lock_guard lk(warnState->mutex);
        CHECK_EQ(warnState->warnings.size(), 2u);
    }
    CHECK_EQ(sim->report_unmatched_faults(), 2u);
    {
        const std::lock_guard lk(warnState->mutex);
        CHECK_EQ(warnState->warnings.size(), 3u);
    }
    CHECK_EQ(sim->report_unmatched_faults(), 2u);
    {
        const std::lock_guard lk(warnState->mutex);
        CHECK_EQ(warnState->warnings.size(), 3u);
    }

    CHECK_EQ(sim->statistics("CAN1").transmissions, 5u);
    CHECK_EQ(sim->statistics("CAN1").fault_rx_suppressed, 2u);
    CHECK_EQ(tapCount, 3u);
}

TEST_CASE(fault_reports_track_completed_run_ended_unmatched_aborted_and_overlapping_rules)
{
    InProcessRegistry reg;
    constexpr SimTime kStop = SimTime{} + 130ms;

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = reg.uri;
    ctrlOpts.required_participants = {"NetSim", "Engine", "Dashboard"};
    ctrlOpts.stop_at = kStop - SimTime{} + 20ms;
    SimulationController ctrl(ctrlOpts);

    CanBusSimulatorOptions simOpts;
    simOpts.default_bitrate = 500'000;
    // Deliberately interleave CAN2 and CAN1 rules to verify exact input index ordering.
    // Rule 0: 0-match expired on CAN2.
    simOpts.faults.push_back({"CAN2", "MissingOnCan2", "", CanFaultDirection::Rx, at(10ms), at(50ms), true});
    // Rule 1 & Rule 2: overlapping TX rules [30, 70) + [50, 90) on Engine/CAN1_Primary.
    simOpts.faults.push_back({"CAN1", "Engine", "CAN1_Primary", CanFaultDirection::Tx, at(30ms), at(70ms), true});
    simOpts.faults.push_back({"CAN1", "Engine", "CAN1_Primary", CanFaultDirection::Tx, at(50ms), at(90ms), true});
    // Rule 3: RX rule active at shutdown (until = 500 ms > kStop = 130 ms -> RunEnded).
    simOpts.faults.push_back({"CAN1", "Dashboard", "", CanFaultDirection::Rx, at(100ms), at(500ms), true});
    // Rule 4: overlapping RX rule completing right at kStop = 130 ms -> Completed.
    simOpts.faults.push_back({"CAN1", "Dashboard", "", CanFaultDirection::Rx, at(100ms), at(130ms), true});
    // Rule 5: matched rule whose window [200, 400) starts after kStop = 130 ms -> RunEnded with null effective window.
    simOpts.faults.push_back({"CAN1", "Engine", "CAN1_Primary", CanFaultDirection::Both, at(200ms), at(400ms), true});
    // Rule 6: 0-match unexpired on CAN1.
    simOpts.faults.push_back({"CAN1", "NoSuchPeer", "", CanFaultDirection::Both, at(50ms), at(500ms), true});

    std::unique_ptr<CanBusSimulator> sim;
    ParticipantRuntime nsRt(coordinated_options("NetSim", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    sim = std::make_unique<CanBusSimulator>(nsRt.participant(), std::vector<std::string>{"CAN1", "CAN2"}, simOpts);
    nsRt.set_step_handler([&sim](SimTime now, SimDuration step) { sim->step(now, step); });

    SilKitCanPortOptions po;
    po.bitrate = 500'000;

    ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{10ms, std::nullopt, kStop}));
    auto* engCan = engRt.participant().CreateCanController("CAN1_Primary", "CAN1");
    SilKitCanPort engPort(*engCan, po);
    Host engHost;
    RawChannel engRaw;
    engHost.add(engRaw, engPort);
    engHost.set_application([&](SimTime now) {
        const auto ms = to_ns(now) / 1'000'000;
        if (ms >= 10 && ms <= 110)
        {
            CHECK(engRaw.send(make_seq_frame(0x18FF6000u, static_cast<std::uint8_t>(ms)),
                              static_cast<std::uint64_t>(ms)) == RawSendStatus::Ok);
        }
    });
    engRt.add_communication_ready_handler([&] { engPort.start(); });
    bind_host(engRt, engHost);

    ParticipantRuntime dashRt(coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
    auto* dashCan = dashRt.participant().CreateCanController("CAN1", "CAN1");
    SilKitCanPort dashPort(*dashCan, po);
    Host dashHost;
    RawChannel dashRaw;
    int dashRxCount = 0;
    dashRaw.on_frame([&](const TimedFrame&) { ++dashRxCount; });
    dashHost.add(dashRaw, dashPort);
    dashRt.add_communication_ready_handler([&] { dashPort.start(); });
    bind_host(dashRt, dashHost);

    std::vector<ParticipantRuntime*> runtimes{&nsRt, &engRt, &dashRt};
    StopRuntimesGuard stopGuard{runtimes};
    start_together(ctrl, runtimes, scaled_timeout(30s));
    ctrl.wait_until_finished(scaled_timeout(30s));
    for (auto* rt : runtimes)
    {
        const auto state = rt->wait_until_finished(scaled_timeout(30s));
        CHECK(state && *state == orch::ParticipantState::Shutdown);
    }
    stopGuard.stop_all();
    engPort.close();
    dashPort.close();

    // Network-level totals remain boolean-union counts (no double counting).
    const auto stCan1 = sim->statistics("CAN1");
    CHECK_EQ(stCan1.fault_tx_canceled, 6u);
    CHECK_EQ(stCan1.fault_rx_suppressed, 2u);
    CHECK_EQ(dashRxCount, 3); // frames sent at 10, 20, 90 ms

    const auto reports = sim->fault_reports();
    CHECK_EQ(reports.size(), 7u);
    if (reports.size() == 7u)
    {
        for (std::size_t i = 0; i < reports.size(); ++i)
        {
            CHECK_EQ(reports[i].index, i);
            CHECK(reports[i].rule.network == simOpts.faults[i].network);
            CHECK(reports[i].rule.participant == simOpts.faults[i].participant);
            CHECK(reports[i].rule.controller == simOpts.faults[i].controller);
            CHECK(reports[i].rule.direction == simOpts.faults[i].direction);
            CHECK(reports[i].rule.from == simOpts.faults[i].from);
            CHECK(reports[i].rule.until == simOpts.faults[i].until);
        }

        // Rule 0: 0-match expired on CAN2 (reached until = 50 ms -> ScheduledEnd with matched_controllers == 0).
        CHECK_EQ(reports[0].matched_controllers, 0u);
        CHECK_EQ(reports[0].tx_canceled, 0u);
        CHECK_EQ(reports[0].rx_suppressed, 0u);
        CHECK(!reports[0].effective_start.has_value());
        CHECK(!reports[0].effective_end.has_value());
        CHECK(reports[0].end_reason == CanFaultEndReason::ScheduledEnd);

        // Rule 1: [30, 70) TX completed (frames sent at 30, 40, 50, 60 ms).
        CHECK_EQ(reports[1].matched_controllers, 1u);
        CHECK_EQ(reports[1].tx_canceled, 4u);
        CHECK_EQ(reports[1].rx_suppressed, 0u);
        CHECK(reports[1].effective_start == at(30ms));
        CHECK(reports[1].effective_end == at(70ms));
        CHECK(reports[1].end_reason == CanFaultEndReason::ScheduledEnd);

        // Rule 2: [50, 90) TX completed (frames sent at 50, 60, 70, 80 ms).
        CHECK_EQ(reports[2].matched_controllers, 1u);
        CHECK_EQ(reports[2].tx_canceled, 4u);
        CHECK_EQ(reports[2].rx_suppressed, 0u);
        CHECK(reports[2].effective_start == at(50ms));
        CHECK(reports[2].effective_end == at(90ms));
        CHECK(reports[2].end_reason == CanFaultEndReason::ScheduledEnd);

        // Rule 3: [100, 500) RX ended early at kStop = 130 ms (frames sent at 100, 110 ms).
        CHECK_EQ(reports[3].matched_controllers, 1u);
        CHECK_EQ(reports[3].tx_canceled, 0u);
        CHECK_EQ(reports[3].rx_suppressed, 2u);
        CHECK(reports[3].effective_start == at(100ms));
        CHECK(reports[3].effective_end == at(130ms));
        CHECK(reports[3].end_reason == CanFaultEndReason::RunEnded);

        // Rule 4: [100, 130) RX overlapped with Rule 3 and completed at 130 ms.
        CHECK_EQ(reports[4].matched_controllers, 1u);
        CHECK_EQ(reports[4].tx_canceled, 0u);
        CHECK_EQ(reports[4].rx_suppressed, 2u);
        CHECK(reports[4].effective_start == at(100ms));
        CHECK(reports[4].effective_end == at(130ms));
        CHECK(reports[4].end_reason == CanFaultEndReason::ScheduledEnd);

        // Rule 5: [200, 400) never entered before kStop = 130 ms.
        CHECK_EQ(reports[5].matched_controllers, 1u);
        CHECK_EQ(reports[5].tx_canceled, 0u);
        CHECK_EQ(reports[5].rx_suppressed, 0u);
        CHECK(!reports[5].effective_start.has_value());
        CHECK(!reports[5].effective_end.has_value());
        CHECK(reports[5].end_reason == CanFaultEndReason::RunEnded);

        // Rule 6: 0-match unexpired on CAN1 (until = 500 ms > 130 ms -> RunEnded with matched_controllers == 0).
        CHECK_EQ(reports[6].matched_controllers, 0u);
        CHECK_EQ(reports[6].tx_canceled, 0u);
        CHECK_EQ(reports[6].rx_suppressed, 0u);
        CHECK(!reports[6].effective_start.has_value());
        CHECK(!reports[6].effective_end.has_value());
        CHECK(reports[6].end_reason == CanFaultEndReason::RunEnded);
    }

    // Marking aborted transitions only incomplete rules (until > last_step_end) to Aborted.
    sim->mark_aborted();
    const auto abortedReports = sim->fault_reports();
    CHECK_EQ(abortedReports.size(), 7u);
    if (abortedReports.size() == 7u)
    {
        CHECK(abortedReports[0].end_reason == CanFaultEndReason::ScheduledEnd);
        CHECK_EQ(abortedReports[0].matched_controllers, 0u);
        CHECK(abortedReports[1].end_reason == CanFaultEndReason::ScheduledEnd);
        CHECK(abortedReports[2].end_reason == CanFaultEndReason::ScheduledEnd);
        CHECK(abortedReports[3].end_reason == CanFaultEndReason::Aborted);
        CHECK(abortedReports[3].effective_start == at(100ms));
        CHECK(abortedReports[3].effective_end == at(130ms));
        CHECK(abortedReports[4].end_reason == CanFaultEndReason::ScheduledEnd);
        CHECK(abortedReports[5].end_reason == CanFaultEndReason::Aborted);
        CHECK(!abortedReports[5].effective_start.has_value());
        CHECK(abortedReports[6].end_reason == CanFaultEndReason::Aborted);
        CHECK_EQ(abortedReports[6].matched_controllers, 0u);
    }
}

TEST_CASE(standalone_fault_report_writes_deterministic_json_on_shutdown_sigterm_and_fails_on_io_error)
{
    const auto dir = fault_scratch_dir();
    const auto configPath = dir / "netsim-report.yaml";
    std::ofstream(configPath) << "SchemaVersion: 1\n"
                                 "SimulationStepSizeNanoseconds: 5000000\n"
                                 "SimulatedNetworks:\n"
                                 "  - Name: CAN1\n"
                                 "    Type: CAN\n";
    const std::string cfgArg = vehicle_sil::process::utf8_from_path(configPath);

    const auto wait_for_ready = [](const std::filesystem::path& logPath, vehicle_sil::process::ChildProcess& child) {
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (true)
        {
            std::ifstream log(logPath);
            const std::string text((std::istreambuf_iterator<char>(log)), std::istreambuf_iterator<char>());
            if (text.find("waiting for the simulation to start") != std::string::npos)
            {
                return;
            }
            if (child.poll() || std::chrono::steady_clock::now() > deadline)
            {
                throw std::runtime_error("vehicle_sil_can_bus_simulator did not start, log: " +
                                         vehicle_sil::process::utf8_from_path(logPath));
            }
            std::this_thread::sleep_for(10ms);
        }
    };

    // Part A: Normal shutdown writes deterministic per-rule JSON with completed, run_ended, and unmatched entries.
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 130ms;
        const auto logPath = dir / "report-normal.log";
        const auto reportPath = dir / "report-normal.json";

        vehicle_sil::process::ChildProcess simChild(
            VEHICLE_SIL_CAN_BUS_SIMULATOR,
            std::vector<std::string>{
                "--connect-uri",
                reg.uri,
                "--log",
                "info",
                "--start-timeout-ms",
                "1000000000000",
                "--default-bitrate",
                "500000",
                "--fault",
                "CAN1:Engine/CAN:tx:40:80",
                "--fault",
                "CAN1:Dashboard:rx:100:500",
                "--fault",
                "CAN1:MissingPeer:both:10:500",
                "--fault-report",
                vehicle_sil::process::utf8_from_path(reportPath),
                cfgArg,
            },
            logPath);
        wait_for_ready(logPath, simChild);

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetworkSimulator", "Engine", "Dashboard"};
        ctrlOpts.stop_at = kStop - SimTime{} + 10ms;
        SimulationController ctrl(ctrlOpts);

        SilKitCanPortOptions po;
        po.bitrate = 500'000;

        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{20ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN", "CAN1");
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            const auto ms = to_ns(now) / 1'000'000;
            if (ms == 20 || ms == 40 || ms == 60 || ms == 80 || ms == 100)
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF7000u, static_cast<std::uint8_t>(ms)),
                                  static_cast<std::uint64_t>(ms)) == RawSendStatus::Ok);
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        ParticipantRuntime dashRt(
            coordinated_options("Dashboard", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
        auto* dashCan = dashRt.participant().CreateCanController("CAN", "CAN1");
        SilKitCanPort dashPort(*dashCan, po);
        Host dashHost;
        RawChannel dashRaw;
        dashHost.add(dashRaw, dashPort);
        dashRt.add_communication_ready_handler([&] { dashPort.start(); });
        bind_host(dashRt, dashHost);

        std::vector<ParticipantRuntime*> runtimes{&engRt, &dashRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        ctrl.wait_until_finished(scaled_timeout(30s));
        for (auto* rt : runtimes)
        {
            const auto state = rt->wait_until_finished(scaled_timeout(30s));
            CHECK(state && *state == orch::ParticipantState::Shutdown);
        }
        stopGuard.stop_all();
        engPort.close();
        dashPort.close();

        const auto exitCode = simChild.wait_for(scaled_timeout(30s));
        CHECK(exitCode && *exitCode == 0);

        std::ifstream repIn(reportPath, std::ios::binary);
        CHECK(repIn.good());
        const std::string json((std::istreambuf_iterator<char>(repIn)), std::istreambuf_iterator<char>());

        // Rule 0: scheduled_end with optional "controller": "CAN".
        const std::string expectedRule0 =
            "    {\n"
            "      \"index\": 0,\n"
            "      \"placement\": \"can_bus_simulator\",\n"
            "      \"network\": \"CAN1\",\n"
            "      \"participant\": \"Engine\",\n"
            "      \"controller\": \"CAN\",\n"
            "      \"direction\": \"tx\",\n"
            "      \"requested_start_ms\": 40,\n"
            "      \"requested_end_ms\": 80,\n"
            "      \"effective_start_ms\": 40,\n"
            "      \"effective_end_ms\": 80,\n"
            "      \"end_reason\": \"scheduled_end\",\n"
            "      \"drop_counts\": {\n"
            "        \"tx_canceled\": 2,\n"
            "        \"rx_suppressed\": 0\n"
            "      },\n"
            "      \"matched_controllers\": 1\n"
            "    },";
        CHECK(json.find(expectedRule0) != std::string::npos);

        // Rule 1: run_ended without "controller", effective_start_ms = 100, rx_suppressed = 1.
        const std::string expectedRule1Prefix =
            "    {\n"
            "      \"index\": 1,\n"
            "      \"placement\": \"can_bus_simulator\",\n"
            "      \"network\": \"CAN1\",\n"
            "      \"participant\": \"Dashboard\",\n"
            "      \"direction\": \"rx\",\n"
            "      \"requested_start_ms\": 100,\n"
            "      \"requested_end_ms\": 500,\n"
            "      \"effective_start_ms\": 100,\n"
            "      \"effective_end_ms\": ";
        const std::size_t r1Pos = json.find(expectedRule1Prefix);
        CHECK(r1Pos != std::string::npos);
        if (r1Pos != std::string::npos)
        {
            const std::size_t numStart = r1Pos + expectedRule1Prefix.size();
            const std::size_t comma = json.find(',', numStart);
            CHECK(comma != std::string::npos);
            if (comma != std::string::npos)
            {
                const int effEndMs = std::stoi(json.substr(numStart, comma - numStart));
                CHECK(effEndMs >= 130 && effEndMs < 500);
            }
        }
        const std::string expectedRule1Suffix =
            "      \"end_reason\": \"run_ended\",\n"
            "      \"drop_counts\": {\n"
            "        \"tx_canceled\": 0,\n"
            "        \"rx_suppressed\": 1\n"
            "      },\n"
            "      \"matched_controllers\": 1\n"
            "    },";
        CHECK(json.find(expectedRule1Suffix) != std::string::npos);

        // Rule 2: 0-match rule (matched_controllers = 0, null effective window, end_reason = "run_ended").
        const std::string expectedRule2 =
            "    {\n"
            "      \"index\": 2,\n"
            "      \"placement\": \"can_bus_simulator\",\n"
            "      \"network\": \"CAN1\",\n"
            "      \"participant\": \"MissingPeer\",\n"
            "      \"direction\": \"both\",\n"
            "      \"requested_start_ms\": 10,\n"
            "      \"requested_end_ms\": 500,\n"
            "      \"effective_start_ms\": null,\n"
            "      \"effective_end_ms\": null,\n"
            "      \"end_reason\": \"run_ended\",\n"
            "      \"drop_counts\": {\n"
            "        \"tx_canceled\": 0,\n"
            "        \"rx_suppressed\": 0\n"
            "      },\n"
            "      \"matched_controllers\": 0\n"
            "    }";
        CHECK(json.find(expectedRule2) != std::string::npos);
    }

    // Part B: Unwritable --fault-report path logs an error and exits non-zero (exit code 1).
    {
        InProcessRegistry reg;
        constexpr SimTime kStop = SimTime{} + 20ms;
        const auto logPath = dir / "report-ioerr.log";
        const auto badReportPath = dir / "nonexistent_subdir" / "report.json";

        vehicle_sil::process::ChildProcess simChild(
            VEHICLE_SIL_CAN_BUS_SIMULATOR,
            std::vector<std::string>{
                "--connect-uri",
                reg.uri,
                "--log",
                "info",
                "--start-timeout-ms",
                "60000",
                "--fault",
                "CAN1:Engine:tx:0:10",
                "--fault-report",
                vehicle_sil::process::utf8_from_path(badReportPath),
                cfgArg,
            },
            logPath);
        wait_for_ready(logPath, simChild);

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetworkSimulator", "Engine"};
        ctrlOpts.stop_at = kStop - SimTime{} + 10ms;
        SimulationController ctrl(ctrlOpts);

        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{5ms, std::nullopt, kStop}));
        auto* engCan = engRt.participant().CreateCanController("CAN", "CAN1");
        engRt.add_communication_ready_handler([engCan] { engCan->Start(); });
        engRt.set_step_handler([](SimTime, SimDuration) {});

        std::vector<ParticipantRuntime*> runtimes{&engRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));
        ctrl.wait_until_finished(scaled_timeout(30s));
        const auto state = engRt.wait_until_finished(scaled_timeout(30s));
        stopGuard.stop_all();
        CHECK(state && *state == orch::ParticipantState::Shutdown);

        const auto exitCode = simChild.wait_for(scaled_timeout(30s));
        CHECK(exitCode && *exitCode == 1);

        std::ifstream finalLog(logPath);
        const std::string logText((std::istreambuf_iterator<char>(finalLog)), std::istreambuf_iterator<char>());
        CHECK(logText.find("fault report:") != std::string::npos);
    }

#ifndef _WIN32
    // Part C: SIGTERM interruption mid-window still writes the --fault-report JSON file.
    {
        InProcessRegistry reg;
        const auto reportPath = dir / "report-sigterm.json";

        std::mutex logMutex;
        bool simReady = false;
        vehicle_sil::process::ProcessOptions procOpts;
        procOpts.on_line = [&](vehicle_sil::process::Stream, std::string_view line) {
            if (line.find("waiting for the simulation to start") != std::string_view::npos)
            {
                const std::lock_guard lk(logMutex);
                simReady = true;
            }
        };
        vehicle_sil::process::Process simProc(
            VEHICLE_SIL_CAN_BUS_SIMULATOR,
            std::vector<std::string>{
                "--connect-uri",
                reg.uri,
                "--log",
                "info",
                "--start-timeout-ms",
                "60000",
                "--fault",
                "CAN1:Engine:tx:20:50000",
                "--fault-report",
                vehicle_sil::process::utf8_from_path(reportPath),
                cfgArg,
            },
            std::move(procOpts));

        const auto readyDeadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (true)
        {
            {
                const std::lock_guard lk(logMutex);
                if (simReady)
                {
                    break;
                }
            }
            CHECK(!simProc.poll().has_value());
            CHECK(std::chrono::steady_clock::now() <= readyDeadline);
            std::this_thread::sleep_for(10ms);
        }

        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = reg.uri;
        ctrlOpts.required_participants = {"NetworkSimulator", "Engine"};
        ctrlOpts.stop_at = 60s;
        SimulationController ctrl(ctrlOpts);

        std::atomic<bool> reachedMidWindow{false};
        ParticipantRuntime engRt(coordinated_options("Engine", reg.uri, VirtualTimeOptions{5ms, std::nullopt, std::nullopt}));
        auto* engCan = engRt.participant().CreateCanController("CAN", "CAN1");
        SilKitCanPortOptions po;
        po.bitrate = 500'000;
        SilKitCanPort engPort(*engCan, po);
        Host engHost;
        RawChannel engRaw;
        engHost.add(engRaw, engPort);
        engHost.set_application([&](SimTime now) {
            if (now == at(30ms))
            {
                CHECK(engRaw.send(make_seq_frame(0x18FF8000u, 1), 1) == RawSendStatus::Ok);
            }
            if (now >= at(60ms))
            {
                reachedMidWindow.store(true, std::memory_order_release);
                std::this_thread::sleep_for(10ms);
            }
        });
        engRt.add_communication_ready_handler([&] { engPort.start(); });
        bind_host(engRt, engHost);

        std::vector<ParticipantRuntime*> runtimes{&engRt};
        StopRuntimesGuard stopGuard{runtimes};
        start_together(ctrl, runtimes, scaled_timeout(30s));

        const auto midDeadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (!reachedMidWindow.load(std::memory_order_acquire))
        {
            CHECK(std::chrono::steady_clock::now() <= midDeadline);
            std::this_thread::sleep_for(5ms);
        }

        CHECK(simProc.request_stop());

        const auto exitStatus = simProc.wait_for(scaled_timeout(30s));
        CHECK(exitStatus.has_value());
        CHECK(!exitStatus || !exitStatus->signal.has_value());

        ctrl.stop("sigterm test finished");
        ctrl.wait_until_finished(scaled_timeout(30s));
        engRt.wait_until_finished(scaled_timeout(30s));
        stopGuard.stop_all();
        engPort.close();

        std::ifstream repIn(reportPath, std::ios::binary);
        CHECK(repIn.good());
        const std::string json((std::istreambuf_iterator<char>(repIn)), std::istreambuf_iterator<char>());
        CHECK(json.find("\"placement\": \"can_bus_simulator\"") != std::string::npos);
        CHECK(json.find("\"participant\": \"Engine\"") != std::string::npos);
        CHECK(json.find("\"requested_start_ms\": 20") != std::string::npos);
        CHECK(json.find("\"requested_end_ms\": 50000") != std::string::npos);
        CHECK(json.find("\"effective_start_ms\": 20") != std::string::npos);
        CHECK(json.find("\"end_reason\": \"run_ended\"") != std::string::npos);
        CHECK(json.find("\"tx_canceled\": 1") != std::string::npos);
        CHECK(json.find("\"matched_controllers\": 1") != std::string::npos);
    }
#endif
}

TEST_CASE(standalone_sigterm_before_start_exits_cleanly_without_signal_kill)
{
#ifndef _WIN32
    const auto dir = fault_scratch_dir();
    const auto configPath = dir / "netsim-early-sigterm.yaml";
    std::ofstream(configPath) << "SchemaVersion: 1\n"
                                 "SimulationStepSizeNanoseconds: 5000000\n"
                                 "SimulatedNetworks:\n"
                                 "  - Name: CAN1\n"
                                 "    Type: CAN\n";
    const std::string cfgArg = vehicle_sil::process::utf8_from_path(configPath);

    InProcessRegistry reg;
    std::mutex logMutex;
    bool simReady = false;
    vehicle_sil::process::ProcessOptions procOpts;
    procOpts.on_line = [&](vehicle_sil::process::Stream, std::string_view line) {
        if (line.find("waiting for the simulation to start") != std::string_view::npos)
        {
            const std::lock_guard lk(logMutex);
            simReady = true;
        }
    };
    vehicle_sil::process::Process simProc(
        VEHICLE_SIL_CAN_BUS_SIMULATOR,
        std::vector<std::string>{
            "--connect-uri",
            reg.uri,
            "--log",
            "info",
            "--start-timeout-ms",
            "60000",
            cfgArg,
        },
        std::move(procOpts));

    const auto readyDeadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (true)
    {
        {
            const std::lock_guard lk(logMutex);
            if (simReady)
            {
                break;
            }
        }
        CHECK(!simProc.poll().has_value());
        CHECK(std::chrono::steady_clock::now() <= readyDeadline);
        std::this_thread::sleep_for(5ms);
    }

    CHECK(simProc.request_stop());
    const auto exitStatus = simProc.wait_for(scaled_timeout(30s));
    CHECK(exitStatus.has_value());
    CHECK(!exitStatus || !exitStatus->signal.has_value());
    CHECK(exitStatus && exitStatus->code == 3);
#endif
}
