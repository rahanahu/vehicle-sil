// SPDX-License-Identifier: MIT
//
// Standalone standard Vector SIL Kit C++17 test participant (zero vehicle-sil headers or libs).
//
// Joins a coordinated virtual-time SIL Kit simulation with two CAN controllers on a single
// participant (bus-a and bus-b) and publishes the same CAN ID on both buses:
//   - bus-a: sends `can-id` every `period-a-ms` with constant payload `10 20 30 40`.
//   - bus-b: before `change-at-ms`, sends `can-id` every `period-b-init-ms` with `10 20 30 40`;
//            at/after `change-at-ms`, sends `can-id` every `period-b-changed-ms` with byte 2
//            incremented (`0x30 + seq_after_change`) while keeping bytes 0, 1, 3 unchanged.
//   - optional `stop-id` (>= 0): sends on `bus-b` every `period-a-ms` while `now_ms <= stop-after-ms`,
//     then stops sending so monitors can exercise stale detection while `can-id` keeps updating.

#include <silkit/SilKit.hpp>
#include <silkit/SilKitVersion.hpp>
#include <silkit/config/all.hpp>
#include <silkit/services/can/all.hpp>
#include <silkit/services/orchestration/all.hpp>
#include <silkit/services/orchestration/string_utils.hpp>

#include <array>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>

namespace {

// Maximum millisecond duration whose conversion to nanoseconds fits in int64_t without overflow.
constexpr std::int64_t kMaxMillis = 1'000'000'000'000LL;
constexpr std::uint32_t kMaxStdCanId = 0x7FFu;
constexpr std::uint32_t kMaxExtCanId = 0x1FFFFFFFu;

struct Options
{
    std::string name = "DualBusPeer";
    std::string registry_uri = "silkit://127.0.0.1:8500";
    std::int64_t step_ms = 10;
    std::string bus_a = "CAN_A";
    std::string bus_b = "CAN_B";
    std::uint32_t can_id = 0x200u;
    bool extended = false;
    std::int64_t period_a_ms = 50;
    std::int64_t period_b_init_ms = 50;
    std::int64_t period_b_changed_ms = 20;
    std::int64_t change_at_ms = 150;
    std::int64_t stop_id = -1;
    std::int64_t stop_after_ms = 100;
    std::string silkit_config_path;
    std::string summary_path;
};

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

std::int64_t parse_i64_strict(const char* raw, const char* flag, std::int64_t min_val, std::int64_t max_val,
                              int base = 10)
{
    const std::string s(raw);
    if (s.empty() || std::isspace(static_cast<unsigned char>(s.front())))
    {
        throw std::invalid_argument(std::string("invalid integer for ") + flag + ": " + s);
    }
    std::size_t pos = 0;
    const long long parsed = std::stoll(s, &pos, base);
    if (pos != s.size())
    {
        throw std::invalid_argument(std::string("trailing characters in ") + flag + ": " + s);
    }
    const std::int64_t value = static_cast<std::int64_t>(parsed);
    if (value < min_val || value > max_val)
    {
        throw std::out_of_range(std::string(flag) + " out of range [" + std::to_string(min_val) + ", " +
                                std::to_string(max_val) + "]: " + s);
    }
    return value;
}

std::uint64_t parse_u64_strict(const char* raw, const char* flag, std::uint64_t max_val)
{
    const std::string s(raw);
    if (s.empty() || std::isspace(static_cast<unsigned char>(s.front())) || s.front() == '-' || s.front() == '+')
    {
        throw std::invalid_argument(std::string("invalid unsigned integer for ") + flag + ": " + s);
    }
    std::size_t pos = 0;
    const unsigned long long parsed = std::stoull(s, &pos, 0);
    if (pos != s.size())
    {
        throw std::invalid_argument(std::string("trailing characters in ") + flag + ": " + s);
    }
    const std::uint64_t value = static_cast<std::uint64_t>(parsed);
    if (value > max_val)
    {
        throw std::out_of_range(std::string(flag) + " out of range [0, " + std::to_string(max_val) + "]: " + s);
    }
    return value;
}

bool parse_args(int argc, char** argv, Options& opt)
{
    std::uint64_t raw_can_id = opt.can_id;
    bool can_id_specified = false;
    bool stop_id_specified = false;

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

        if (arg == "--name")
        {
            opt.name = need("--name");
        }
        else if (arg == "--registry-uri")
        {
            opt.registry_uri = need("--registry-uri");
        }
        else if (arg == "--step-ms")
        {
            opt.step_ms = parse_i64_strict(need("--step-ms"), "--step-ms", 1, kMaxMillis);
        }
        else if (arg == "--bus-a")
        {
            opt.bus_a = need("--bus-a");
        }
        else if (arg == "--bus-b")
        {
            opt.bus_b = need("--bus-b");
        }
        else if (arg == "--can-id")
        {
            raw_can_id = parse_u64_strict(need("--can-id"), "--can-id", kMaxExtCanId);
            can_id_specified = true;
        }
        else if (arg == "--extended")
        {
            opt.extended = true;
        }
        else if (arg == "--period-a-ms")
        {
            opt.period_a_ms = parse_i64_strict(need("--period-a-ms"), "--period-a-ms", 0, kMaxMillis);
        }
        else if (arg == "--period-b-init-ms")
        {
            opt.period_b_init_ms = parse_i64_strict(need("--period-b-init-ms"), "--period-b-init-ms", 0, kMaxMillis);
        }
        else if (arg == "--period-b-changed-ms")
        {
            opt.period_b_changed_ms =
                parse_i64_strict(need("--period-b-changed-ms"), "--period-b-changed-ms", 0, kMaxMillis);
        }
        else if (arg == "--change-at-ms")
        {
            opt.change_at_ms = parse_i64_strict(need("--change-at-ms"), "--change-at-ms", 0, kMaxMillis);
        }
        else if (arg == "--stop-id")
        {
            opt.stop_id = parse_i64_strict(need("--stop-id"), "--stop-id", -1, static_cast<std::int64_t>(kMaxExtCanId), 0);
            stop_id_specified = true;
        }
        else if (arg == "--stop-after-ms")
        {
            opt.stop_after_ms = parse_i64_strict(need("--stop-after-ms"), "--stop-after-ms", 0, kMaxMillis);
        }
        else if (arg == "--silkit-config")
        {
            opt.silkit_config_path = need("--silkit-config");
        }
        else if (arg == "--summary")
        {
            opt.summary_path = need("--summary");
        }
        else if (arg == "--help" || arg == "-h")
        {
            std::cout << "usage: standard_silkit_dual_bus_peer [--name NAME] [--registry-uri URI]\n"
                      << "  [--step-ms MS] [--bus-a NET] [--bus-b NET]\n"
                      << "  [--can-id ID] [--extended] [--period-a-ms MS]\n"
                      << "  [--period-b-init-ms MS] [--period-b-changed-ms MS] [--change-at-ms MS]\n"
                      << "  [--stop-id ID] [--stop-after-ms MS]\n"
                      << "  [--silkit-config FILE] [--summary JSON]\n";
            return false;
        }
        else
        {
            throw std::invalid_argument("unknown argument: " + arg);
        }
    }

    if (opt.name.empty() || opt.bus_a.empty() || opt.bus_b.empty())
    {
        throw std::invalid_argument("--name, --bus-a, and --bus-b must be non-empty");
    }

    const std::uint32_t max_id = opt.extended ? kMaxExtCanId : kMaxStdCanId;
    if (can_id_specified)
    {
        if (raw_can_id > max_id)
        {
            throw std::out_of_range("--can-id exceeds " + std::string(opt.extended ? "29-bit" : "11-bit") +
                                    " CAN ID range");
        }
        opt.can_id = static_cast<std::uint32_t>(raw_can_id);
    }
    if (stop_id_specified && opt.stop_id >= 0 && static_cast<std::uint64_t>(opt.stop_id) > max_id)
    {
        throw std::out_of_range("--stop-id exceeds " + std::string(opt.extended ? "29-bit" : "11-bit") +
                                " CAN ID range");
    }
    return true;
}

void send_can_frame(SilKit::Services::Can::ICanController* ctrl, std::uint32_t id, bool extended,
                    const std::array<std::uint8_t, 4>& payload)
{
    SilKit::Services::Can::CanFrame frame{};
    frame.canId = id;
    frame.flags = extended
                      ? static_cast<SilKit::Services::Can::CanFrameFlagMask>(
                            SilKit::Services::Can::CanFrameFlag::Ide)
                      : 0u;
    frame.dlc = static_cast<std::uint16_t>(payload.size());
    frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
    ctrl->SendFrame(frame);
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
        // Declare all callback-captured state BEFORE `participant` so reverse-order destruction
        // tears down `participant` (and stops SIL Kit's I/O threads) before any captured object.
        std::atomic<std::uint64_t> tx_ack_ok{0};
        std::atomic<std::uint64_t> tx_ack_err{0};

        bool have_first_step = false;
        std::int64_t first_step_ns = 0;
        std::int64_t next_a_ns = 0;
        std::int64_t next_b_ns = 0;
        std::int64_t next_stop_ns = 0;
        bool b_changed = false;
        std::uint32_t seq_b_after_change = 0;
        std::uint32_t stop_seq = 0;
        std::uint64_t steps = 0;
        std::uint64_t tx_a_total = 0;
        std::uint64_t tx_b_total = 0;
        std::uint64_t tx_stop_total = 0;

        const std::int64_t period_a_ns = opt.period_a_ms * 1'000'000LL;
        const std::int64_t period_b_init_ns = opt.period_b_init_ms * 1'000'000LL;
        const std::int64_t period_b_changed_ns = opt.period_b_changed_ms * 1'000'000LL;
        const std::string silkit_version = SilKit::Version::String();

        std::shared_ptr<SilKit::Config::IParticipantConfiguration> config;
        if (!opt.silkit_config_path.empty())
        {
            config = SilKit::Config::ParticipantConfigurationFromFile(opt.silkit_config_path);
        }
        else
        {
            config = SilKit::Config::ParticipantConfigurationFromString("");
        }

        auto participant = SilKit::CreateParticipant(config, opt.name, opt.registry_uri);
        auto* can_a = participant->CreateCanController("CanControllerA", opt.bus_a);
        auto* can_b = participant->CreateCanController("CanControllerB", opt.bus_b);

        const auto on_tx_ack = [&](SilKit::Services::Can::ICanController*,
                                   const SilKit::Services::Can::CanFrameTransmitEvent& ack) {
            if (ack.status == SilKit::Services::Can::CanTransmitStatus::Transmitted)
            {
                tx_ack_ok.fetch_add(1u, std::memory_order_relaxed);
            }
            else
            {
                tx_ack_err.fetch_add(1u, std::memory_order_relaxed);
            }
        };
        can_a->AddFrameTransmitHandler(on_tx_ack);
        can_b->AddFrameTransmitHandler(on_tx_ack);

        SilKit::Services::Orchestration::LifecycleConfiguration lifecycle_cfg{};
        lifecycle_cfg.operationMode = SilKit::Services::Orchestration::OperationMode::Coordinated;
        auto* lifecycle = participant->CreateLifecycleService(lifecycle_cfg);

        lifecycle->SetCommunicationReadyHandler([can_a, can_b]() {
            can_a->SetBaudRate(500'000, 2'000'000, 0);
            can_a->Start();
            can_b->SetBaudRate(500'000, 2'000'000, 0);
            can_b->Start();
        });

        auto* time_sync = lifecycle->CreateTimeSyncService();
        time_sync->SetSimulationStepHandler(
            [&, can_a, can_b](std::chrono::nanoseconds now, std::chrono::nanoseconds /*duration*/) {
                const std::int64_t now_ns = now.count();
                const std::int64_t now_ms = now_ns / 1'000'000LL;
                if (!have_first_step)
                {
                    have_first_step = true;
                    first_step_ns = now_ns;
                    next_a_ns = first_step_ns;
                    next_b_ns = first_step_ns;
                    next_stop_ns = first_step_ns;
                }

                // Bus A: constant 4-byte payload 10 20 30 40 every period-a-ms.
                if (period_a_ns > 0 && now_ns >= next_a_ns)
                {
                    const std::array<std::uint8_t, 4> payload{0x10u, 0x20u, 0x30u, 0x40u};
                    send_can_frame(can_a, opt.can_id, opt.extended, payload);
                    ++tx_a_total;
                    while (next_a_ns <= now_ns)
                    {
                        next_a_ns += period_a_ns;
                    }
                }

                // Bus B: primary CAN ID (switches payload byte 2 and period at change-at-ms).
                if (!b_changed && now_ms >= opt.change_at_ms)
                {
                    b_changed = true;
                    next_b_ns = now_ns;
                }
                if (!b_changed)
                {
                    if (period_b_init_ns > 0 && now_ns >= next_b_ns)
                    {
                        const std::array<std::uint8_t, 4> payload{0x10u, 0x20u, 0x30u, 0x40u};
                        send_can_frame(can_b, opt.can_id, opt.extended, payload);
                        ++tx_b_total;
                        while (next_b_ns <= now_ns)
                        {
                            next_b_ns += period_b_init_ns;
                        }
                    }
                }
                else
                {
                    if (period_b_changed_ns > 0 && now_ns >= next_b_ns)
                    {
                        ++seq_b_after_change;
                        const std::uint8_t byte2 =
                            static_cast<std::uint8_t>((0x30u + seq_b_after_change) & 0xFFu);
                        const std::array<std::uint8_t, 4> payload{0x10u, 0x20u, byte2, 0x40u};
                        send_can_frame(can_b, opt.can_id, opt.extended, payload);
                        ++tx_b_total;
                        while (next_b_ns <= now_ns)
                        {
                            next_b_ns += period_b_changed_ns;
                        }
                    }
                }

                // Optional stop-id on Bus B: sends every period-a-ms until now_ms > stop-after-ms.
                if (opt.stop_id >= 0 && period_a_ns > 0 && now_ms <= opt.stop_after_ms && now_ns >= next_stop_ns)
                {
                    const std::array<std::uint8_t, 4> payload{
                        0xAAu, 0xBBu, 0xCCu, static_cast<std::uint8_t>(stop_seq & 0xFFu)};
                    send_can_frame(can_b, static_cast<std::uint32_t>(opt.stop_id), opt.extended, payload);
                    ++stop_seq;
                    ++tx_stop_total;
                    while (next_stop_ns <= now_ns)
                    {
                        next_stop_ns += period_a_ns;
                    }
                }

                ++steps;
            },
            std::chrono::milliseconds(opt.step_ms));

        auto final_state_future = lifecycle->StartLifecycle();
        const auto final_state = final_state_future.get();

        // Tear down participant before reading final atomic counts or writing summary files.
        participant.reset();

        std::ostringstream json;
        json << "{\n"
             << "  \"participant\": \"" << json_escape(opt.name) << "\",\n"
             << "  \"silkit_version\": \"" << json_escape(silkit_version) << "\",\n"
             << "  \"bus_a\": \"" << json_escape(opt.bus_a) << "\",\n"
             << "  \"bus_b\": \"" << json_escape(opt.bus_b) << "\",\n"
             << "  \"step_ms\": " << opt.step_ms << ",\n"
             << "  \"final_state\": \"" << SilKit::Services::Orchestration::to_string(final_state) << "\",\n"
             << "  \"steps\": " << steps << ",\n"
             << "  \"tx_a_total\": " << tx_a_total << ",\n"
             << "  \"tx_b_total\": " << tx_b_total << ",\n"
             << "  \"tx_stop_total\": " << tx_stop_total << ",\n"
             << "  \"tx_ack_ok\": " << tx_ack_ok.load() << ",\n"
             << "  \"tx_ack_err\": " << tx_ack_err.load() << "\n"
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
        std::cout << json.str() << std::flush;

        return (final_state == SilKit::Services::Orchestration::ParticipantState::Shutdown) ? 0 : 1;
    }
    catch (const std::exception& ex)
    {
        std::cerr << "standard_silkit_dual_bus_peer error: " << ex.what() << "\n";
        return 1;
    }
}
