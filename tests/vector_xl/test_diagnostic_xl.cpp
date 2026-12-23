// SPDX-License-Identifier: MIT
//
// Tests of examples/diagnostic/diagnostic_xl_runner.cpp against the test-only fake XL backend:
//  - CLI argument validation (--xl-target, --xl-channel, --expect-xl, --help/-h)
//  - Single-enumeration channel verification: replacement A->B (virtual & physical),
//    indistinguishable duplicate tuples, missing channel, driver/activate failures (0 opens/sends, no ready)
//  - Real-time request filtering (wrong frames rejected, valid 0x709 succeeds) and clean stop + re-open
//  - Port QueueFull vs no-response timeout, port stays open, zero automatic retries after queue recovery
//  - Fault after timeout (preserves past TimedOut AND Fault, exit 1, 0 handles left, fresh open succeeds),
//    initial chip-state refusal Warning (no Fault), concurrent Fault/Stop race, stop/failure before ready
#include "diagnostic_xl_runner.hpp"
#include "fake_xl_control.hpp"
#include "test_harness.hpp"
#include "test_timeout_scale.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil::diagnostic_example;
using namespace vehicle_sil::vector_xl;
using vehicle_sil::cli::kExitFailed;
using vehicle_sil::cli::kExitOk;
using vehicle_sil::cli::kExitSetupFailed;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::unit::throws;

namespace {

constexpr unsigned kVirtual1Idx = 0;
constexpr unsigned kPhysical1Idx = 2;

DirectXlOptions virtual1_options()
{
    DirectXlOptions o;
    o.target = XlTarget::Virtual;
    o.channel = 1;
    o.expected = ExpectedXlChannel{fake_xl::kVirtualHwType, 0, 0, 0};
    return o;
}

DirectXlOptions physical1_options()
{
    DirectXlOptions o;
    o.target = XlTarget::Physical;
    o.channel = 1;
    o.expected = ExpectedXlChannel{fake_xl::kDeviceHwType, 0, 12345, 0};
    return o;
}

struct CapturedIo
{
    std::mutex mutex;
    std::condition_variable cv;
    std::vector<std::string> stdout_chunks;
    std::vector<std::string> stderr_chunks;
    std::size_t ready_count = 0;
    std::optional<DiagnosticResult> first_result;

    DirectXlRuntimeConfig make_config(std::chrono::milliseconds bus_state_interval = 20ms)
    {
        DirectXlRuntimeConfig cfg;
        cfg.handle_stop_signals = false;
        cfg.port_options.bus_state_interval = bus_state_interval;
        cfg.port_options.wait_timeout = 10ms;
        cfg.port_options.drain_timeout = 100ms;
        cfg.write_stdout = [this](std::string_view text) {
            {
                const std::lock_guard lock(mutex);
                stdout_chunks.emplace_back(text);
                if (text == std::string(kReadyLine) + "\n")
                {
                    ++ready_count;
                }
            }
            cv.notify_all();
            return true;
        };
        cfg.write_stderr = [this](std::string_view text) {
            {
                const std::lock_guard lock(mutex);
                stderr_chunks.emplace_back(text);
            }
            cv.notify_all();
        };
        cfg.diagnostic_options.on_result = [this](const DiagnosticResult& r) {
            {
                const std::lock_guard lock(mutex);
                if (!first_result)
                {
                    first_result = r;
                }
            }
            cv.notify_all();
        };
        return cfg;
    }

    bool wait_ready(std::chrono::milliseconds limit = 5000ms)
    {
        std::unique_lock lock(mutex);
        return cv.wait_for(lock, scaled_timeout(limit), [this] { return ready_count > 0; });
    }

    std::optional<DiagnosticResult> wait_result(std::chrono::milliseconds limit = 5000ms)
    {
        std::unique_lock lock(mutex);
        cv.wait_for(lock, scaled_timeout(limit), [this] { return first_result.has_value(); });
        return first_result;
    }

    std::string all_stdout()
    {
        const std::lock_guard lock(mutex);
        std::string out;
        for (const auto& s : stdout_chunks)
        {
            out += s;
        }
        return out;
    }

    std::string all_stderr()
    {
        const std::lock_guard lock(mutex);
        std::string out;
        for (const auto& s : stderr_chunks)
        {
            out += s;
        }
        return out;
    }
};

} // namespace

TEST_CASE(diagnostic_xl_cli_parsing_and_validation)
{
    // Valid space-separated and '=' forms.
    {
        const auto opts = parse_direct_xl_options(
            {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0"});
        CHECK(!opts.help);
        CHECK(opts.target == XlTarget::Virtual);
        CHECK_EQ(opts.channel, 1u);
        CHECK(opts.expected == (ExpectedXlChannel{100, 0, 0, 0}));
    }
    {
        const auto opts = parse_direct_xl_options(
            {"--xl-target=physical", "--xl-channel=2", "--expect-xl=200,0,12345,1"});
        CHECK(opts.target == XlTarget::Physical);
        CHECK_EQ(opts.channel, 2u);
        CHECK(opts.expected == (ExpectedXlChannel{200, 0, 12345, 1}));
    }
    {
        CHECK(parse_direct_xl_options({"--help"}).help);
        CHECK(parse_direct_xl_options({"-h"}).help);
    }

    // Invalid combinations and malformed values.
    const std::vector<std::vector<std::string_view>> badArgs{
        {},
        {"--xl-target", "virtual", "--xl-channel", "1"},
        {"--xl-target", "virtual", "--expect-xl", "100,0,0,0"},
        {"--xl-channel", "1", "--expect-xl", "100,0,0,0"},
        {"--xl-target", "invalid", "--xl-channel", "1", "--expect-xl", "100,0,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "0", "--expect-xl", "100,0,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "65", "--expect-xl", "100,0,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0,1"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "-1,0,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "+1,0,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "0x64,0,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100, 0,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "4294967296,0,0,0"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0", "--bitrate", "250000"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0", "--xl-channel", "1"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0", "extra"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl"},
    };
    for (const auto& args : badArgs)
    {
        CHECK(throws<DirectXlUsageError>([&] { static_cast<void>(parse_direct_xl_options(args)); }));
    }
}

TEST_CASE(diagnostic_xl_channel_replacement_and_indistinguishable_rejected)
{
    // 1. Virtual channel A disappears, Virtual channel B shifts into --xl-channel 1.
    //    Must refuse without opening or transmitting and without emitting vector-xl-ready.
    {
        fake_xl::reset();
        fake_xl::set_channels({
            {"Virtual Channel 2", fake_xl::kVirtualHwType, true, true, 0, 1, 0, "Virtual CAN"},
        });
        fake_xl::TestNode node(0);
        CapturedIo io;
        const auto res = run_direct_xl(virtual1_options(), io.make_config());
        CHECK_EQ(res.exit_code, kExitSetupFailed);
        CHECK(!res.ready_emitted);
        CHECK_EQ(io.ready_count, 0u);
        CHECK_EQ(fake_xl::activations(0), 0u);
        CHECK(!fake_xl::port_state(0).open);
        CHECK(!node.receive(10ms).has_value());
        CHECK(io.all_stderr().find("re-select") != std::string::npos);
    }

    // 2. Physical device A disappears, Physical device B shifts into --xl-channel 1.
    //    Must refuse without opening or transmitting and without emitting vector-xl-ready.
    {
        fake_xl::reset();
        fake_xl::set_channels({
            {"Virtual Channel 1", fake_xl::kVirtualHwType, true, true, 0, 0, 0, "Virtual CAN"},
            {"Other CAN Device Channel 1", fake_xl::kDeviceHwType, false, true, 1, 0, 67890, "Test Onboard CAN"},
        });
        fake_xl::TestNode node(1);
        CapturedIo io;
        const auto res = run_direct_xl(physical1_options(), io.make_config());
        CHECK_EQ(res.exit_code, kExitSetupFailed);
        CHECK(!res.ready_emitted);
        CHECK_EQ(io.ready_count, 0u);
        CHECK_EQ(fake_xl::activations(1), 0u);
        CHECK(!fake_xl::port_state(1).open);
        CHECK(!node.receive(10ms).has_value());
        CHECK(io.all_stderr().find("re-select") != std::string::npos);
    }

    // 3. Indistinguishable channels: two physical channels report the exact same 4-tuple.
    {
        fake_xl::reset();
        fake_xl::set_channels({
            {"Device A Ch1", fake_xl::kDeviceHwType, false, true, 0, 0, 12345, "Test Onboard CAN"},
            {"Device B Ch1", fake_xl::kDeviceHwType, false, true, 0, 0, 12345, "Test Onboard CAN"},
        });
        CapturedIo io;
        const auto res = run_direct_xl(physical1_options(), io.make_config());
        CHECK_EQ(res.exit_code, kExitSetupFailed);
        CHECK(!res.ready_emitted);
        CHECK_EQ(fake_xl::activations(0), 0u);
        CHECK_EQ(fake_xl::activations(1), 0u);
        CHECK(!fake_xl::port_state(0).open);
        CHECK(io.all_stderr().find("indistinguishable") != std::string::npos);
    }

    // 4. Target channel missing entirely -> setup failed, 0 opens, no ready.
    {
        fake_xl::reset();
        fake_xl::set_channels({});
        CapturedIo io;
        const auto res = run_direct_xl(virtual1_options(), io.make_config());
        CHECK_EQ(res.exit_code, kExitSetupFailed);
        CHECK(!res.ready_emitted);
        CHECK_EQ(io.ready_count, 0u);
    }

    // 5. Driver open failure and port activation failure -> setup failed, no ready.
    {
        fake_xl::reset();
        fake_xl::set_fail_open_driver(true);
        CapturedIo io;
        const auto res = run_direct_xl(virtual1_options(), io.make_config());
        CHECK_EQ(res.exit_code, kExitSetupFailed);
        CHECK(!res.ready_emitted);
        CHECK_EQ(io.ready_count, 0u);
    }
    {
        fake_xl::reset();
        fake_xl::set_activate_fails(true);
        CapturedIo io;
        const auto res = run_direct_xl(virtual1_options(), io.make_config());
        CHECK_EQ(res.exit_code, kExitSetupFailed);
        CHECK(!res.ready_emitted);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 6. Correct selection on both virtual and physical channels is permitted and emits ready once.
    for (const auto& [opts, chIdx] : {std::pair{virtual1_options(), kVirtual1Idx},
                                      std::pair{physical1_options(), kPhysical1Idx}})
    {
        fake_xl::reset();
        CapturedIo io;
        DirectXlStopHandle stop;
        DirectXlRunResult res;
        std::thread runner([&] { res = run_direct_xl(opts, io.make_config(), &stop); });
        CHECK(io.wait_ready());
        CHECK(fake_xl::port_state(chIdx).open);
        CHECK(fake_xl::port_state(chIdx).active);
        stop.request_stop();
        runner.join();
        CHECK_EQ(res.exit_code, kExitOk);
        CHECK(res.ready_emitted);
        CHECK_EQ(io.ready_count, 1u);
        CHECK(!fake_xl::port_state(chIdx).open);
    }
}

TEST_CASE(diagnostic_xl_realtime_request_filtering_and_reopen)
{
    fake_xl::reset();

    auto run_once = [](const DirectXlOptions& opts, unsigned chIdx) {
        fake_xl::TestNode responder(chIdx);
        CapturedIo io;
        DirectXlStopHandle stop;
        DirectXlRunResult res;
        std::thread runner([&] { res = run_direct_xl(opts, io.make_config(), &stop); });

        CHECK(io.wait_ready());
        // Wait for the real-time diagnostic request (0x701 [0x01], scheduled 100 ms after first step).
        const auto req = responder.receive(scaled_timeout(3000ms));
        CHECK(req.has_value());
        if (req)
        {
            CHECK_EQ(req->id, kRequestId);
            CHECK(!req->extended);
            CHECK_EQ(req->dlc, 1u);
            CHECK_EQ(req->data.size(), 1u);
            CHECK_EQ(req->data[0], kInitialCorrelation);

            // Inject wrong frames first: wrong ID, extended ID, wrong length, wrong correlation.
            responder.send(fake_xl::Frame{0x708, false, false, 1, {kInitialCorrelation}});
            responder.send(fake_xl::Frame{kResponseId, true, false, 1, {kInitialCorrelation}});
            responder.send(fake_xl::Frame{kResponseId, false, false, 0, {}});
            responder.send(fake_xl::Frame{kResponseId, false, false, 2, {kInitialCorrelation, 0x99}});
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {static_cast<std::uint8_t>(kInitialCorrelation ^ 0xFF)}});

            // Now send the single valid matching response.
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {kInitialCorrelation}});
        }

        const auto diag = io.wait_result();
        CHECK(diag.has_value());
        if (diag)
        {
            CHECK(diag->outcome == RequestOutcome::Succeeded);
        }

        stop.request_stop();
        runner.join();
        CHECK_EQ(res.exit_code, kExitOk);
        CHECK(res.ready_emitted);
        CHECK_EQ(io.ready_count, 1u);
        CHECK(res.diagnostic_result.has_value());
        CHECK(res.diagnostic_result->outcome == RequestOutcome::Succeeded);
        CHECK_EQ(res.diagnostic_stats.succeeded, 1u);
        CHECK_EQ(res.diagnostic_stats.terminal_count(), 1u);
        CHECK(!fake_xl::port_state(chIdx).open);
    };

    // First session on Virtual Channel 1, stop, then re-open and verify first request succeeds again.
    run_once(virtual1_options(), kVirtual1Idx);
    run_once(virtual1_options(), kVirtual1Idx);
}

TEST_CASE(diagnostic_xl_queue_full_and_no_response_with_zero_retries)
{
    // 1. Transmit QueueFull -> SendFailed only (NOT TimedOut); port stays open; 0 retries after recovery.
    {
        fake_xl::reset();
        fake_xl::set_transmit_queue_full(true);
        fake_xl::TestNode observer(kVirtual1Idx);
        CapturedIo io;
        DirectXlStopHandle stop;
        DirectXlRunResult res;
        std::thread runner([&] { res = run_direct_xl(virtual1_options(), io.make_config(), &stop); });

        CHECK(io.wait_ready());
        const auto diag = io.wait_result();
        CHECK(diag.has_value());
        if (diag)
        {
            CHECK(diag->outcome == RequestOutcome::SendFailed);
        }
        // Port must stay open and active on SendFailed alone.
        CHECK(fake_xl::port_state(kVirtual1Idx).open);
        CHECK(fake_xl::port_state(kVirtual1Idx).active);

        // Recover transmit queue and confirm zero automatic retries are ever emitted.
        fake_xl::set_transmit_queue_full(false);
        CHECK(!observer.receive(150ms).has_value());

        stop.request_stop();
        runner.join();
        CHECK_EQ(res.exit_code, kExitOk);
        CHECK(res.diagnostic_result.has_value());
        CHECK(res.diagnostic_result->outcome == RequestOutcome::SendFailed);
        CHECK_EQ(res.diagnostic_stats.send_failed, 1u);
        CHECK_EQ(res.diagnostic_stats.timed_out, 0u);
        CHECK_EQ(res.diagnostic_stats.terminal_count(), 1u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 2. No responder -> TimedOut only (NOT SendFailed); port stays open; 0 retries.
    {
        fake_xl::reset();
        fake_xl::TestNode observer(kVirtual1Idx);
        CapturedIo io;
        DirectXlStopHandle stop;
        DirectXlRunResult res;
        std::thread runner([&] { res = run_direct_xl(virtual1_options(), io.make_config(), &stop); });

        CHECK(io.wait_ready());
        const auto firstReq = observer.receive(scaled_timeout(3000ms));
        CHECK(firstReq.has_value());
        const auto diag = io.wait_result();
        CHECK(diag.has_value());
        if (diag)
        {
            CHECK(diag->outcome == RequestOutcome::TimedOut);
        }
        // Port stays open on timeout alone and never retries.
        CHECK(fake_xl::port_state(kVirtual1Idx).open);
        CHECK(fake_xl::port_state(kVirtual1Idx).active);
        CHECK(!observer.receive(150ms).has_value());

        stop.request_stop();
        runner.join();
        CHECK_EQ(res.exit_code, kExitOk);
        CHECK(res.diagnostic_result.has_value());
        CHECK(res.diagnostic_result->outcome == RequestOutcome::TimedOut);
        CHECK_EQ(res.diagnostic_stats.timed_out, 1u);
        CHECK_EQ(res.diagnostic_stats.send_failed, 0u);
        CHECK_EQ(res.diagnostic_stats.terminal_count(), 1u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }
}

TEST_CASE(diagnostic_xl_fault_after_timeout_stop_race_and_recovery)
{
    // 1. Timeout happens first, then device disappears -> Fault ends run with exit 1,
    //    past TimedOut diagnostic result is NOT overwritten, Fault is preserved,
    //    0 handles remain, and a fresh session succeeds after device returns.
    {
        fake_xl::reset();
        CapturedIo io;
        DirectXlRunResult res;
        std::thread runner([&] { res = run_direct_xl(physical1_options(), io.make_config(20ms)); });

        CHECK(io.wait_ready());
        const auto diag = io.wait_result();
        CHECK(diag.has_value());
        if (diag)
        {
            CHECK(diag->outcome == RequestOutcome::TimedOut);
        }

        // Wait until at least one chip-state query succeeded so device_lost produces Fault (not initial Warning).
        CHECK(vehicle_sil::unit::eventually([] { return fake_xl::chip_state_requests() > 0; }, 5s));
        fake_xl::set_device_lost(true);

        runner.join();
        CHECK_EQ(res.exit_code, kExitFailed);
        CHECK(res.ready_emitted);
        CHECK(res.diagnostic_result.has_value());
        CHECK(res.diagnostic_result->outcome == RequestOutcome::TimedOut);
        CHECK(res.fault_reason.has_value());
        CHECK(io.all_stderr().find("device removed") != std::string::npos);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);

        // Restore device: fresh open and first request must succeed.
        fake_xl::set_device_lost(false);
        fake_xl::TestNode responder(kPhysical1Idx);
        CapturedIo io2;
        DirectXlStopHandle stop2;
        DirectXlRunResult res2;
        std::thread runner2([&] { res2 = run_direct_xl(physical1_options(), io2.make_config(20ms), &stop2); });
        CHECK(io2.wait_ready());
        const auto req = responder.receive(scaled_timeout(3000ms));
        CHECK(req.has_value());
        if (req)
        {
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
        }
        const auto diag2 = io2.wait_result();
        CHECK(diag2.has_value());
        if (diag2)
        {
            CHECK(diag2->outcome == RequestOutcome::Succeeded);
        }
        stop2.request_stop();
        runner2.join();
        CHECK_EQ(res2.exit_code, kExitOk);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }

    // 2. Initial chip-state query refused -> existing Warning behavior (monitoring stops, NO Fault).
    {
        fake_xl::reset();
        fake_xl::set_chip_state_refused(true);
        CapturedIo io;
        DirectXlStopHandle stop;
        DirectXlRunResult res;
        std::thread runner([&] { res = run_direct_xl(physical1_options(), io.make_config(20ms), &stop); });

        CHECK(io.wait_ready());
        CHECK(vehicle_sil::unit::eventually([] { return fake_xl::chip_state_requests() >= 1; }, 5s));
        // Wait for the diagnostic request to time out (~130 ms): still no Fault.
        const auto diag = io.wait_result();
        CHECK(diag.has_value());
        CHECK(fake_xl::port_state(kPhysical1Idx).open);

        stop.request_stop();
        runner.join();
        CHECK_EQ(res.exit_code, kExitOk);
        CHECK(!res.fault_reason.has_value());
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }

    // 3. Concurrent Fault and Stop race: never deadlocks, never joins on receive thread, 0 handles left.
    for (int iter = 0; iter < 5; ++iter)
    {
        fake_xl::reset();
        CapturedIo io;
        DirectXlStopHandle stop;
        DirectXlRunResult res;
        std::thread runner([&] { res = run_direct_xl(physical1_options(), io.make_config(10ms), &stop); });
        CHECK(io.wait_ready());
        CHECK(vehicle_sil::unit::eventually([] { return fake_xl::chip_state_requests() > 0; }, 5s));
        fake_xl::set_device_lost(true);
        stop.request_stop();
        runner.join();
        CHECK(res.exit_code == kExitOk || res.exit_code == kExitFailed);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }

    // 4. Stop winning before ready: never emits vector-xl-ready, never hangs, exits 0, 0 handles left.
    {
        fake_xl::reset();
        CapturedIo io;
        DirectXlStopHandle stop;
        stop.request_stop();
        const auto res = run_direct_xl(virtual1_options(), io.make_config(), &stop);
        CHECK_EQ(res.exit_code, kExitOk);
        CHECK(!res.ready_emitted);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 5. RealTimeDriver step failure (on_failure callback): exits 1 with reason on stderr, 0 handles left.
    {
        fake_xl::reset();
        CapturedIo io;
        auto cfg = io.make_config();
        cfg.diagnostic_options.request_delay = 20ms;
        cfg.diagnostic_options.response_timeout = 20ms;
        cfg.diagnostic_options.on_result = [](const DiagnosticResult&) {
            throw std::runtime_error("driver step failure");
        };
        const auto res = run_direct_xl(virtual1_options(), cfg);
        CHECK_EQ(res.exit_code, kExitFailed);
        CHECK(res.fault_reason.has_value());
        CHECK(io.all_stderr().find("driver step failure") != std::string::npos);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 6. Setup failure after adapter started (invalid driver max_idle), stdout write returning
    //    false, and stdout callback throwing during ready: unwinds cleanly in order, 0 handles left.
    {
        fake_xl::reset();
        CapturedIo io;
        auto cfg = io.make_config();
        cfg.driver_options.max_idle = 0ms;
        const auto res = run_direct_xl(virtual1_options(), cfg);
        CHECK_EQ(res.exit_code, kExitSetupFailed);
        CHECK(!res.ready_emitted);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }
    {
        fake_xl::reset();
        CapturedIo io;
        auto cfg = io.make_config();
        cfg.write_stdout = [](std::string_view) { return false; };
        const auto res = run_direct_xl(virtual1_options(), cfg);
        CHECK_EQ(res.exit_code, kExitSetupFailed);
        CHECK(!res.ready_emitted);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }
    {
        fake_xl::reset();
        CapturedIo io;
        auto cfg = io.make_config();
        cfg.write_stdout = [](std::string_view) -> bool { throw std::runtime_error("stdout sink threw"); };
        CHECK(throws<std::runtime_error>([&] { static_cast<void>(run_direct_xl(virtual1_options(), cfg)); }));
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }
}
