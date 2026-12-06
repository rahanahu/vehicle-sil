// SPDX-License-Identifier: MIT
//
// Standalone pure-SIL-Kit CAN FD writer/reader demo peer (zero vehicle_sil/ includes or libs),
// modeled after Vector SIL Kit's Demos/communication/Can/{CanWriterDemo,CanReaderDemo}.cpp.
//
// Supports:
//   --role writer | reader
//   --mode autonomous-async | coordinated-sync
//   --name <participant>
//   --registry-uri <silkit://loopback:port>
//   --network <can_network>
//   --step-ms <ms>            (coordinated-sync simulation step duration; default 5)
//   --period-ms <ms>          (frame period: wall-clock ms in autonomous-async, virtual ms in coordinated-sync)
//   --silkit-config <file>    (optional SIL Kit participant configuration JSON/YAML)
//   --summary <file>          (JSON summary with exact counts, error counters, and 64-bit FNV-1a payload hash)
//   --stdin-control           (interactive stdin control: "send <N>", "free", "stop")

#include <silkit/SilKit.hpp>
#include <silkit/SilKitVersion.hpp>
#include <silkit/config/all.hpp>
#include <silkit/services/can/all.hpp>
#include <silkit/services/orchestration/all.hpp>
#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <array>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <future>
#include <iomanip>
#include <iostream>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
namespace sk_can = SilKit::Services::Can;
namespace sk_orch = SilKit::Services::Orchestration;

enum class Role
{
    Writer,
    Reader,
};

enum class Mode
{
    AutonomousAsync,
    CoordinatedSync,
};

struct BurstSegment
{
    std::uint32_t can_id = 0;
    std::uint64_t count = 0;
};

struct Options
{
    Role role = Role::Writer;
    Mode mode = Mode::AutonomousAsync;
    std::string name{};
    std::string registry_uri = "silkit://127.0.0.1:8500";
    std::string network = "CAN1";
    std::int64_t step_ms = 5;
    std::int64_t period_ms = 10;
    std::uint32_t can_id = 3u;
    std::string silkit_config_path{};
    std::string summary_path{};
    bool stdin_control = false;
    std::int64_t burst_at_step_ms = -1;
    std::vector<BurstSegment> burst_segments{};
    bool burst_fd_64 = false;
    bool j1939_tp_demo = false;
};

constexpr std::uint64_t kFnvOffsetBasis64 = 14695981039346656037ULL;
constexpr std::uint64_t kFnvPrime64 = 1099511628211ULL;

std::uint64_t fnv1a_byte(std::uint64_t h, std::uint8_t b) noexcept
{
    h ^= static_cast<std::uint64_t>(b);
    h *= kFnvPrime64;
    return h;
}

std::uint64_t hash_frame(std::uint64_t h, std::uint32_t can_id, sk_can::CanFrameFlagMask raw_flags,
                         std::uint16_t dlc, const std::uint8_t* data, std::size_t len) noexcept
{
    for (int shift = 0; shift < 32; shift += 8)
    {
        h = fnv1a_byte(h, static_cast<std::uint8_t>((can_id >> shift) & 0xFFu));
    }
    const std::uint8_t canonical_flags = static_cast<std::uint8_t>(
        ((raw_flags & static_cast<sk_can::CanFrameFlagMask>(sk_can::CanFrameFlag::Ide)) ? 1u : 0u) |
        ((raw_flags & static_cast<sk_can::CanFrameFlagMask>(sk_can::CanFrameFlag::Rtr)) ? 2u : 0u) |
        ((raw_flags & static_cast<sk_can::CanFrameFlagMask>(sk_can::CanFrameFlag::Fdf)) ? 4u : 0u));
    h = fnv1a_byte(h, canonical_flags);
    h = fnv1a_byte(h, static_cast<std::uint8_t>(dlc & 0xFFu));
    h = fnv1a_byte(h, static_cast<std::uint8_t>(len & 0xFFu));
    for (std::size_t i = 0; i < len; ++i)
    {
        h = fnv1a_byte(h, data[i]);
    }
    return h;
}

std::string hex_u64(std::uint64_t v)
{
    std::ostringstream os;
    os << std::hex << std::nouppercase << std::setfill('0') << std::setw(16) << v;
    return os.str();
}

std::string json_escape(const std::string& input)
{
    std::string out;
    out.reserve(input.size() + 4u);
    for (char c : input)
    {
        switch (c)
        {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default: out.push_back(c); break;
        }
    }
    return out;
}

std::int64_t parse_i64(const char* raw, const char* flag, std::int64_t min_val, std::int64_t max_val)
{
    const std::string s(raw);
    if (s.empty() || std::isspace(static_cast<unsigned char>(s.front())))
    {
        throw std::invalid_argument(std::string("invalid integer for ") + flag + ": " + s);
    }
    std::size_t pos = 0;
    const long long parsed = std::stoll(s, &pos, 10);
    if (pos != s.size())
    {
        throw std::invalid_argument(std::string("trailing characters in ") + flag + ": " + s);
    }
    const auto v = static_cast<std::int64_t>(parsed);
    if (v < min_val || v > max_val)
    {
        throw std::out_of_range(std::string(flag) + " out of range");
    }
    return v;
}

bool parse_args(int argc, char** argv, Options& opt)
{
    for (int i = 1; i < argc; ++i)
    {
        const std::string arg = argv[i];
        auto need = [&](const char* flag) -> const char* {
            if (i + 1 >= argc)
            {
                throw std::invalid_argument(std::string("missing value for ") + flag);
            }
            return argv[++i];
        };

        if (arg == "--role")
        {
            const std::string r = need("--role");
            if (r == "writer")
            {
                opt.role = Role::Writer;
            }
            else if (r == "reader")
            {
                opt.role = Role::Reader;
            }
            else
            {
                throw std::invalid_argument("unknown --role: " + r);
            }
        }
        else if (arg == "--mode")
        {
            const std::string m = need("--mode");
            if (m == "autonomous-async")
            {
                opt.mode = Mode::AutonomousAsync;
            }
            else if (m == "coordinated-sync")
            {
                opt.mode = Mode::CoordinatedSync;
            }
            else
            {
                throw std::invalid_argument("unknown --mode: " + m);
            }
        }
        else if (arg == "--name")
        {
            opt.name = need("--name");
        }
        else if (arg == "--registry-uri")
        {
            opt.registry_uri = need("--registry-uri");
        }
        else if (arg == "--network")
        {
            opt.network = need("--network");
        }
        else if (arg == "--step-ms")
        {
            opt.step_ms = parse_i64(need("--step-ms"), "--step-ms", 1, 60'000);
        }
        else if (arg == "--period-ms")
        {
            opt.period_ms = parse_i64(need("--period-ms"), "--period-ms", 1, 60'000);
        }
        else if (arg == "--silkit-config")
        {
            opt.silkit_config_path = need("--silkit-config");
        }
        else if (arg == "--summary")
        {
            opt.summary_path = need("--summary");
        }
        else if (arg == "--stdin-control")
        {
            opt.stdin_control = true;
        }
        else if (arg == "--burst-at-step-ms")
        {
            opt.burst_at_step_ms = parse_i64(need("--burst-at-step-ms"), "--burst-at-step-ms", 0, 60'000);
        }
        else if (arg == "--burst-seq")
        {
            const std::string spec = need("--burst-seq");
            std::stringstream ss(spec);
            std::string item;
            while (std::getline(ss, item, ','))
            {
                const auto colon = item.find(':');
                if (colon == std::string::npos || colon == 0 || colon + 1 >= item.size())
                {
                    throw std::invalid_argument("invalid --burst-seq segment: " + item);
                }
                const unsigned long cid = std::stoul(item.substr(0, colon), nullptr, 0);
                const unsigned long long cnt = std::stoull(item.substr(colon + 1), nullptr, 10);
                if (cid > 0x7FFu || cnt == 0 || cnt > 100'000ULL)
                {
                    throw std::invalid_argument("--burst-seq segment out of range: " + item);
                }
                opt.burst_segments.push_back(BurstSegment{static_cast<std::uint32_t>(cid), static_cast<std::uint64_t>(cnt)});
            }
            if (opt.burst_segments.empty())
            {
                throw std::invalid_argument("--burst-seq must contain at least one <id>:<count> segment");
            }
        }
        else if (arg == "--burst-fd-64")
        {
            opt.burst_fd_64 = true;
        }
        else if (arg == "--j1939-tp-demo")
        {
            opt.j1939_tp_demo = true;
        }
        else if (arg == "--help" || arg == "-h")
        {
            std::cout << "usage: silkit_can_demo_peer --role writer|reader --mode autonomous-async|coordinated-sync [options]\n";
            return false;
        }
        else
        {
            throw std::invalid_argument("unknown argument: " + arg);
        }
    }
    if (opt.name.empty())
    {
        opt.name = (opt.role == Role::Writer) ? "CanWriter" : "CanReader";
    }
    if (opt.network.empty())
    {
        throw std::invalid_argument("--network must be non-empty");
    }
    return true;
}

std::array<std::uint8_t, 12> format_fd_payload(std::uint64_t seq)
{
    // 12-byte CAN FD payload (DLC = 9): "CANFD #00001" ..
    char buf[16]{};
    std::snprintf(buf, sizeof(buf), "CANFD #%05llu", static_cast<unsigned long long>(seq % 100000ULL));
    std::array<std::uint8_t, 12> out{};
    for (std::size_t i = 0; i < out.size(); ++i)
    {
        out[i] = static_cast<std::uint8_t>(buf[i]);
    }
    return out;
}

} // namespace

int main(int argc, char** argv)
{
    Options opt;
    try
    {
        if (!parse_args(argc, argv, opt))
        {
            return 0;
        }
    }
    catch (const std::exception& ex)
    {
        std::cerr << "invalid argument: " << ex.what() << "\n";
        return 2;
    }

    try
    {
        // Declare all callback/worker-shared state BEFORE `participant` so reverse-order teardown
        // destroys `participant` (stopping SIL Kit's I/O threads) before any captured state.
        std::mutex out_mu;
        auto print_line = [&](const std::string& line) {
            const std::lock_guard lock(out_mu);
            std::cout << line << "\n" << std::flush;
        };

        std::mutex ctrl_mu;
        std::condition_variable ctrl_cv;
        std::uint64_t allowed_tx = opt.stdin_control ? 0 : UINT64_MAX;
        bool unlimited_tx = !opt.stdin_control;
        bool stop_requested = false;
        bool lifecycle_stopping = false;
        bool worker_started = false;
        bool ready_printed = false;

        std::atomic<std::uint64_t> tx_sent{0};
        std::atomic<std::uint64_t> tx_ack_ok{0};
        std::atomic<std::uint64_t> tx_ack_err{0};
        std::uint64_t tx_hash = kFnvOffsetBasis64;

        std::mutex rx_mu;
        std::uint64_t rx_count = 0;
        std::uint64_t rx_untimed_count = 0;
        std::uint64_t rx_timed_count = 0;
        std::uint64_t rx_hash = kFnvOffsetBasis64;
        std::atomic<std::uint64_t> bus_error_count{0};

        std::uint64_t steps = 0;
        bool have_first_step = false;
        std::int64_t next_tx_ns = 0;
        const std::int64_t period_ns = opt.period_ms * 1'000'000LL;
        bool stop_sent_to_lifecycle = false;

        std::shared_ptr<SilKit::Config::IParticipantConfiguration> config;
        if (!opt.silkit_config_path.empty())
        {
            config = SilKit::Config::ParticipantConfigurationFromFile(opt.silkit_config_path);
        }
        else
        {
            config = SilKit::Config::ParticipantConfigurationFromString(
                R"({"Middleware":{"AcceptorUris":["tcp://127.0.0.1:0"],"EnableDomainSockets":false}})");
        }

        auto participant = SilKit::CreateParticipant(config, opt.name, opt.registry_uri);
        auto* can = participant->CreateCanController("CanController1", opt.network);

        can->AddErrorStateChangeHandler([&](sk_can::ICanController*, const sk_can::CanErrorStateChangeEvent& ev) {
            if (ev.errorState != sk_can::CanErrorState::ErrorActive &&
                ev.errorState != sk_can::CanErrorState::NotAvailable)
            {
                bus_error_count.fetch_add(1u, std::memory_order_relaxed);
            }
        });

        if (opt.role == Role::Writer)
        {
            can->AddFrameTransmitHandler([&](sk_can::ICanController*, const sk_can::CanFrameTransmitEvent& ack) {
                if (ack.status == sk_can::CanTransmitStatus::Transmitted)
                {
                    const std::uint64_t n = tx_ack_ok.fetch_add(1u, std::memory_order_acq_rel) + 1u;
                    ctrl_cv.notify_all();
                    print_line("ACKED " + std::to_string(n));
                }
                else
                {
                    tx_ack_err.fetch_add(1u, std::memory_order_relaxed);
                }
            });
        }
        else
        {
            can->AddFrameHandler(
                [&](sk_can::ICanController*, const sk_can::CanFrameEvent& ev) {
                    std::uint64_t count_now = 0;
                    {
                        const std::lock_guard lock(rx_mu);
                        ++rx_count;
                        count_now = rx_count;
                        if (ev.timestamp.count() < 0)
                        {
                            ++rx_untimed_count;
                        }
                        else
                        {
                            ++rx_timed_count;
                        }
                        rx_hash = hash_frame(rx_hash, ev.frame.canId, ev.frame.flags, ev.frame.dlc,
                                             ev.frame.dataField.data(), ev.frame.dataField.size());
                    }
                    print_line("RX " + std::to_string(count_now));
                },
                static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
        }

        const auto op_mode = (opt.mode == Mode::AutonomousAsync) ? sk_orch::OperationMode::Autonomous
                                                                 : sk_orch::OperationMode::Coordinated;
        auto* lifecycle = participant->CreateLifecycleService({op_mode});

        // Match CanWriterDemo.cpp / CanReaderDemo.cpp controller initialization in CommunicationReady.
        lifecycle->SetCommunicationReadyHandler([can]() {
            can->SetBaudRate(10'000, 1'000'000, 2'000'000);
            can->Start();
        });

        auto send_one_fd_frame = [&]() {
            const std::uint64_t seq = tx_sent.fetch_add(1u, std::memory_order_acq_rel) + 1u;
            const auto payload = format_fd_payload(seq);
            sk_can::CanFrame frame{};
            frame.canId = opt.can_id;
            frame.flags = static_cast<sk_can::CanFrameFlagMask>(sk_can::CanFrameFlag::Fdf) |
                          static_cast<sk_can::CanFrameFlagMask>(sk_can::CanFrameFlag::Brs);
            frame.dlc = 9u; // 12-byte CAN FD frame
            frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
            tx_hash = hash_frame(tx_hash, frame.canId, frame.flags, frame.dlc, payload.data(), payload.size());
            can->SendFrame(frame);
        };

        std::thread async_worker;
        if (opt.mode == Mode::AutonomousAsync)
        {
            lifecycle->SetStartingHandler([&]() {
                {
                    const std::lock_guard lock(ctrl_mu);
                    worker_started = true;
                }
                ctrl_cv.notify_all();
                print_line("READY");
            });
            lifecycle->SetStopHandler([&]() {
                {
                    const std::lock_guard lock(ctrl_mu);
                    lifecycle_stopping = true;
                }
                ctrl_cv.notify_all();
            });
            lifecycle->SetShutdownHandler([&]() {
                {
                    const std::lock_guard lock(ctrl_mu);
                    lifecycle_stopping = true;
                }
                ctrl_cv.notify_all();
            });

            async_worker = std::thread([&]() {
                {
                    std::unique_lock lock(ctrl_mu);
                    ctrl_cv.wait(lock, [&] { return worker_started || lifecycle_stopping; });
                }
                while (true)
                {
                    bool do_send = false;
                    bool do_stop = false;
                    {
                        std::unique_lock lock(ctrl_mu);
                        if (opt.role == Role::Writer)
                        {
                            ctrl_cv.wait(lock, [&] {
                                return lifecycle_stopping || stop_requested || unlimited_tx ||
                                       tx_sent.load(std::memory_order_acquire) < allowed_tx;
                            });
                            if (lifecycle_stopping)
                            {
                                break;
                            }
                            if (stop_requested)
                            {
                                do_stop = true;
                            }
                            else if (unlimited_tx || tx_sent.load(std::memory_order_acquire) < allowed_tx)
                            {
                                do_send = true;
                            }
                        }
                        else
                        {
                            ctrl_cv.wait(lock, [&] { return lifecycle_stopping || stop_requested; });
                            if (lifecycle_stopping)
                            {
                                break;
                            }
                            if (stop_requested)
                            {
                                do_stop = true;
                            }
                        }
                    }

                    if (do_stop)
                    {
                        if (opt.role == Role::Writer)
                        {
                            // Wait briefly for in-flight TX acks before stopping lifecycle.
                            std::unique_lock lock(ctrl_mu);
                            ctrl_cv.wait_for(lock, 2s, [&] {
                                return tx_ack_ok.load(std::memory_order_acquire) >=
                                       tx_sent.load(std::memory_order_acquire);
                            });
                        }
                        print_line("STOPPING " + std::to_string(tx_sent.load(std::memory_order_acquire)));
                        try
                        {
                            lifecycle->Stop("stdin stop");
                        }
                        catch (const std::exception&)
                        {
                        }
                        break;
                    }

                    if (do_send)
                    {
                        send_one_fd_frame();
                        std::unique_lock lock(ctrl_mu);
                        ctrl_cv.wait_for(lock, std::chrono::milliseconds(opt.period_ms),
                                         [&] { return lifecycle_stopping || stop_requested; });
                    }
                }
            });
        }
        else
        {
            auto* time_sync = lifecycle->CreateTimeSyncService();
            time_sync->SetSimulationStepHandler(
                [&](std::chrono::nanoseconds now, std::chrono::nanoseconds /*duration*/) {
                    if (!ready_printed)
                    {
                        ready_printed = true;
                        print_line("READY");
                    }
                    const std::int64_t now_ns = now.count();
                    if (!have_first_step)
                    {
                        have_first_step = true;
                        next_tx_ns = now_ns;
                    }

                    bool want_stop = false;
                    bool can_send = false;
                    {
                        const std::lock_guard lock(ctrl_mu);
                        want_stop = stop_requested;
                        can_send = !stop_requested &&
                                   (unlimited_tx || tx_sent.load(std::memory_order_acquire) < allowed_tx);
                    }

                    if (want_stop && !stop_sent_to_lifecycle)
                    {
                        stop_sent_to_lifecycle = true;
                        print_line("STOPPING " + std::to_string(tx_sent.load(std::memory_order_acquire)));
                        lifecycle->Stop("stdin stop");
                        ++steps;
                        return;
                    }

                    if (opt.j1939_tp_demo)
                    {
                        if (opt.role == Role::Writer)
                        {
                            struct ScheduledJ1939Frame
                            {
                                std::int64_t at_ms;
                                std::uint32_t can_id;
                                std::array<std::uint8_t, 8> data;
                            };
                            static constexpr std::array<ScheduledJ1939Frame, 13> kSchedule{{
                                // 5 ms: 8-byte PDU2 single (PGN 0xF004, SA=0x21, no DA) + 8-byte PDU1 specific (PGN 0xEF00, SA=0x21, DA=0x33)
                                {5, 0x0CF00421u, {0xAAu, 0x01u, 0x02u, 0x03u, 0x04u, 0x05u, 0x06u, 0x07u}},
                                {5, 0x18EF3321u, {0x01u, 0x02u, 0x03u, 0x04u, 0x05u, 0x06u, 0x07u, 0x08u}},
                                // 10..25 ms: Wave-5 20-byte BAM (PGN 0xFECA, SA=0x21, DA=0xFF, payload 0x10..0x23)
                                {10, 0x1CECFF21u, {0x20u, 0x14u, 0x00u, 0x03u, 0xFFu, 0xCAu, 0xFEu, 0x00u}},
                                {15, 0x1CEBFF21u, {0x01u, 0x10u, 0x11u, 0x12u, 0x13u, 0x14u, 0x15u, 0x16u}},
                                {20, 0x1CEBFF21u, {0x02u, 0x17u, 0x18u, 0x19u, 0x1Au, 0x1Bu, 0x1Cu, 0x1Du}},
                                {25, 0x1CEBFF21u, {0x03u, 0x1Eu, 0x1Fu, 0x20u, 0x21u, 0x22u, 0x23u, 0xFFu}},
                                // 30..55 ms: 20-byte RTS/CTS (PGN 0xFECE, SA=0x10 -> DA=0x21, payload 0x30..0x43, DT3 at 45 ms, EOMA at 55 ms)
                                {30, 0x1CEC2110u, {0x10u, 0x14u, 0x00u, 0x03u, 0xFFu, 0xCEu, 0xFEu, 0x00u}},
                                {35, 0x1CEC1021u, {0x11u, 0x03u, 0x01u, 0xFFu, 0xFFu, 0xCEu, 0xFEu, 0x00u}},
                                {40, 0x1CEB2110u, {0x01u, 0x30u, 0x31u, 0x32u, 0x33u, 0x34u, 0x35u, 0x36u}},
                                {40, 0x1CEB2110u, {0x02u, 0x37u, 0x38u, 0x39u, 0x3Au, 0x3Bu, 0x3Cu, 0x3Du}},
                                {45, 0x1CEB2110u, {0x03u, 0x3Eu, 0x3Fu, 0x40u, 0x41u, 0x42u, 0x43u, 0xFFu}},
                                {55, 0x1CEC1021u, {0x13u, 0x14u, 0x00u, 0x03u, 0xFFu, 0xCEu, 0xFEu, 0x00u}},
                                // 60..65 ms: Aborted RTS/CTS (PGN 0xFEEB, SA=0x21 -> DA=0x10, receiver abort reason 2)
                                {60, 0x1CEC1021u, {0x10u, 0x14u, 0x00u, 0x03u, 0xFFu, 0xEBu, 0xFEu, 0x00u}},
                            }};
                            static constexpr ScheduledJ1939Frame kAbortFrame{
                                65, 0x1CEC2110u, {0xFFu, 0x02u, 0xFFu, 0xFFu, 0xFFu, 0xEBu, 0xFEu, 0x00u}};
                            auto emit_ext = [&](const ScheduledJ1939Frame& item) {
                                sk_can::CanFrame frame{};
                                frame.canId = item.can_id;
                                frame.flags = static_cast<sk_can::CanFrameFlagMask>(sk_can::CanFrameFlag::Ide);
                                frame.dlc = 8u;
                                frame.dataField = SilKit::Util::Span<const std::uint8_t>(
                                    item.data.data(), item.data.size());
                                tx_hash = hash_frame(tx_hash, frame.canId, frame.flags, frame.dlc,
                                                     item.data.data(), item.data.size());
                                can->SendFrame(frame);
                                tx_sent.fetch_add(1u, std::memory_order_acq_rel);
                            };
                            const std::int64_t now_ms = now_ns / 1'000'000LL;
                            for (const auto& item : kSchedule)
                            {
                                if (item.at_ms == now_ms)
                                {
                                    emit_ext(item);
                                }
                            }
                            if (kAbortFrame.at_ms == now_ms)
                            {
                                emit_ext(kAbortFrame);
                            }
                        }
                        ++steps;
                        return;
                    }

                    if (!opt.burst_segments.empty())
                    {
                        const std::int64_t burst_ns =
                            (opt.burst_at_step_ms >= 0 ? opt.burst_at_step_ms : 0) * 1'000'000LL;
                        if (opt.role == Role::Writer && now_ns >= burst_ns &&
                            tx_sent.load(std::memory_order_acquire) == 0u)
                        {
                            for (const auto& seg : opt.burst_segments)
                            {
                                for (std::uint64_t idx = 0; idx < seg.count; ++idx)
                                {
                                    const std::uint16_t seq_tail = static_cast<std::uint16_t>((idx + 1u) & 0xFFFFu);
                                    sk_can::CanFrame frame{};
                                    frame.canId = seg.can_id;
                                    if (opt.burst_fd_64)
                                    {
                                        std::array<std::uint8_t, 64> fd_buf{};
                                        fd_buf.fill(0xABu);
                                        fd_buf[0] = static_cast<std::uint8_t>((seg.can_id >> 4u) & 0xFFu);
                                        fd_buf[1] = static_cast<std::uint8_t>((seg.can_id & 0xFu) << 4u);
                                        fd_buf[2] = static_cast<std::uint8_t>((seq_tail >> 8u) & 0xFFu);
                                        fd_buf[3] = static_cast<std::uint8_t>(seq_tail & 0xFFu);
                                        frame.flags = static_cast<sk_can::CanFrameFlagMask>(sk_can::CanFrameFlag::Fdf) |
                                                      static_cast<sk_can::CanFrameFlagMask>(sk_can::CanFrameFlag::Brs);
                                        frame.dlc = 15u;
                                        frame.dataField =
                                            SilKit::Util::Span<const std::uint8_t>(fd_buf.data(), fd_buf.size());
                                        tx_hash = hash_frame(tx_hash, frame.canId, frame.flags, frame.dlc,
                                                             fd_buf.data(), fd_buf.size());
                                        can->SendFrame(frame);
                                    }
                                    else
                                    {
                                        const std::array<std::uint8_t, 4> std_buf{
                                            static_cast<std::uint8_t>((seg.can_id >> 4u) & 0xFFu),
                                            static_cast<std::uint8_t>((seg.can_id & 0xFu) << 4u),
                                            static_cast<std::uint8_t>((seq_tail >> 8u) & 0xFFu),
                                            static_cast<std::uint8_t>(seq_tail & 0xFFu),
                                        };
                                        frame.flags = 0;
                                        frame.dlc = 4u;
                                        frame.dataField =
                                            SilKit::Util::Span<const std::uint8_t>(std_buf.data(), std_buf.size());
                                        tx_hash = hash_frame(tx_hash, frame.canId, frame.flags, frame.dlc,
                                                             std_buf.data(), std_buf.size());
                                        can->SendFrame(frame);
                                    }
                                    tx_sent.fetch_add(1u, std::memory_order_acq_rel);
                                }
                            }
                        }
                        ++steps;
                        return;
                    }

                    if (opt.role == Role::Writer && can_send && now_ns >= next_tx_ns)
                    {
                        send_one_fd_frame();
                        while (next_tx_ns <= now_ns)
                        {
                            next_tx_ns += period_ns;
                        }
                    }
                    else if (now_ns >= next_tx_ns)
                    {
                        while (next_tx_ns <= now_ns)
                        {
                            next_tx_ns += period_ns;
                        }
                    }
                    ++steps;
                },
                std::chrono::milliseconds(opt.step_ms));
        }

        std::thread stdin_thread;
        if (opt.stdin_control)
        {
            stdin_thread = std::thread([&]() {
                std::string line;
                while (std::getline(std::cin, line))
                {
                    if (!line.empty() && line.back() == '\r')
                    {
                        line.pop_back();
                    }
                    if (line.empty())
                    {
                        continue;
                    }
                    if (line == "stop")
                    {
                        {
                            const std::lock_guard lock(ctrl_mu);
                            stop_requested = true;
                        }
                        ctrl_cv.notify_all();
                        return;
                    }
                    if (line == "free")
                    {
                        {
                            const std::lock_guard lock(ctrl_mu);
                            unlimited_tx = true;
                        }
                        ctrl_cv.notify_all();
                        continue;
                    }
                    if (line.rfind("send ", 0) == 0)
                    {
                        const auto add = static_cast<std::uint64_t>(
                            parse_i64(line.c_str() + 5, "send", 1, 1'000'000));
                        {
                            const std::lock_guard lock(ctrl_mu);
                            allowed_tx += add;
                        }
                        ctrl_cv.notify_all();
                        continue;
                    }
                }
            });
        }

        auto final_state_future = lifecycle->StartLifecycle();
        const auto final_state = final_state_future.get();

        {
            const std::lock_guard lock(ctrl_mu);
            lifecycle_stopping = true;
        }
        ctrl_cv.notify_all();

        if (async_worker.joinable())
        {
            async_worker.join();
        }
        if (stdin_thread.joinable())
        {
            stdin_thread.join();
        }

        // Tear down participant BEFORE reading final counters/hashes and writing summary JSON.
        participant.reset();

        const std::uint64_t final_hash = (opt.role == Role::Writer) ? tx_hash : rx_hash;
        std::ostringstream json;
        json << "{\n"
             << "  \"participant\": \"" << json_escape(opt.name) << "\",\n"
             << "  \"role\": \"" << (opt.role == Role::Writer ? "writer" : "reader") << "\",\n"
             << "  \"mode\": \"" << (opt.mode == Mode::AutonomousAsync ? "autonomous-async" : "coordinated-sync") << "\",\n"
             << "  \"final_state\": \"" << sk_orch::to_string(final_state) << "\",\n"
             << "  \"steps\": " << steps << ",\n"
             << "  \"tx_sent\": " << tx_sent.load() << ",\n"
             << "  \"tx_ack_ok\": " << tx_ack_ok.load() << ",\n"
             << "  \"tx_ack_err\": " << tx_ack_err.load() << ",\n"
             << "  \"rx_count\": " << rx_count << ",\n"
             << "  \"rx_untimed_count\": " << rx_untimed_count << ",\n"
             << "  \"rx_timed_count\": " << rx_timed_count << ",\n"
             << "  \"bus_error_count\": " << bus_error_count.load() << ",\n"
             << "  \"fnv1a64\": \"" << hex_u64(final_hash) << "\"\n"
             << "}\n";

        if (!opt.summary_path.empty())
        {
            std::ofstream sout(opt.summary_path, std::ios::binary | std::ios::trunc);
            if (!sout)
            {
                std::cerr << "failed to open summary path: " << opt.summary_path << "\n";
                return 1;
            }
            sout << json.str();
            sout.flush();
            if (!sout)
            {
                std::cerr << "failed to write summary path: " << opt.summary_path << "\n";
                return 1;
            }
        }
        print_line("SUMMARY_WRITTEN");
        return (final_state == sk_orch::ParticipantState::Shutdown) ? 0 : 1;
    }
    catch (const std::exception& ex)
    {
        std::cerr << "silkit_can_demo_peer error: " << ex.what() << "\n";
        return 1;
    }
}
