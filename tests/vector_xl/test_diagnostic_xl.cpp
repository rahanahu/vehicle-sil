// SPDX-License-Identifier: MIT
//
// Tests of examples/diagnostic/diagnostic_xl_runner.cpp against the test-only fake XL backend:
//  - CLI argument validation (--xl-target, --xl-channel, --expect-xl, --help/-h)
//  - Single-enumeration channel verification: replacement A->B (virtual & physical),
//    indistinguishable duplicate tuples, missing channel, driver/activate failures (0 opens/sends, no ready)
//  - Real-time request filtering (wrong frames rejected, valid 0x709 succeeds) and clean stop + re-open
//  - Port QueueFull vs no-response timeout, port stays open, zero automatic retries after queue recovery
//  - Fault after timeout (preserves past TimedOut AND Fault, exit 1, 0 handles left, fresh open succeeds),
//    initial chip-state refusal Warning (no Fault), concurrent Fault/Stop race, stop/failure before ready,
//    stop accepted after ready suppresses new request before teardown
#include "diagnostic_core.hpp"
#include "diagnostic_xl_runner.hpp"
#include "fake_xl_control.hpp"
#include "test_harness.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/cli/args.hpp"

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
    std::vector<std::string> result_lines;

    DirectXlRuntimeConfig make_config(std::chrono::milliseconds bus_state_interval = 20ms,
                                      const std::atomic<bool>* stop_requested = nullptr)
    {
        DirectXlRuntimeConfig cfg;
        cfg.handle_stop_signals = false;
        cfg.stop_requested = stop_requested;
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
                else if (text.find("[diagnostic] result=") == 0)
                {
                    result_lines.emplace_back(text);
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
        return cfg;
    }

    bool wait_ready(std::chrono::milliseconds limit = 5000ms)
    {
        std::unique_lock lock(mutex);
        return cv.wait_for(lock, scaled_timeout(limit), [this] { return ready_count > 0; });
    }

    std::optional<std::string> wait_result_line(std::chrono::milliseconds limit = 5000ms)
    {
        std::unique_lock lock(mutex);
        if (!cv.wait_for(lock, scaled_timeout(limit), [this] { return !result_lines.empty(); }))
        {
            return std::nullopt;
        }
        return result_lines.front();
    }

    std::size_t result_count()
    {
        const std::lock_guard lock(mutex);
        return result_lines.size();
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
        const int exitCode = run_direct_xl(virtual1_options(), io.make_config());
        CHECK_EQ(exitCode, kExitSetupFailed);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(io.all_stdout().empty());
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
        const int exitCode = run_direct_xl(physical1_options(), io.make_config());
        CHECK_EQ(exitCode, kExitSetupFailed);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(io.all_stdout().empty());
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
        const int exitCode = run_direct_xl(physical1_options(), io.make_config());
        CHECK_EQ(exitCode, kExitSetupFailed);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(io.all_stdout().empty());
        CHECK_EQ(fake_xl::activations(0), 0u);
        CHECK_EQ(fake_xl::activations(1), 0u);
        CHECK(!fake_xl::port_state(0).open);
        CHECK(io.all_stderr().find("ambiguous") != std::string::npos);
        CHECK(io.all_stderr().find("re-select") != std::string::npos);
    }

    // 4. Target channel missing entirely -> setup failed, 0 opens, no ready.
    {
        fake_xl::reset();
        fake_xl::set_channels({});
        CapturedIo io;
        const int exitCode = run_direct_xl(virtual1_options(), io.make_config());
        CHECK_EQ(exitCode, kExitSetupFailed);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(io.all_stdout().empty());
    }

    // 5. Driver open failure and port activation failure -> setup failed, no ready.
    {
        fake_xl::reset();
        fake_xl::set_fail_open_driver(true);
        CapturedIo io;
        const int exitCode = run_direct_xl(virtual1_options(), io.make_config());
        CHECK_EQ(exitCode, kExitSetupFailed);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(io.all_stdout().empty());
    }
    {
        fake_xl::reset();
        fake_xl::set_activate_fails(true);
        CapturedIo io;
        const int exitCode = run_direct_xl(virtual1_options(), io.make_config());
        CHECK_EQ(exitCode, kExitSetupFailed);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(io.all_stdout().empty());
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 6. Correct selection on both virtual and physical channels is permitted and emits ready once.
    for (const auto& [opts, chIdx] : {std::pair{virtual1_options(), kVirtual1Idx},
                                      std::pair{physical1_options(), kPhysical1Idx}})
    {
        fake_xl::reset();
        CapturedIo io;
        std::atomic<bool> stop{false};
        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(opts, io.make_config(20ms, &stop)); });
        CHECK(io.wait_ready());
        CHECK(fake_xl::port_state(chIdx).open);
        CHECK(fake_xl::port_state(chIdx).active);
        stop.store(true, std::memory_order_release);
        runner.join();
        CHECK_EQ(exitCode, kExitOk);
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
        std::atomic<bool> stop{false};
        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(opts, io.make_config(20ms, &stop)); });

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

        const auto diagLine = io.wait_result_line();
        CHECK(diagLine.has_value());
        if (diagLine)
        {
            CHECK(*diagLine == "[diagnostic] result=succeeded correlation=0x01\n");
        }

        stop.store(true, std::memory_order_release);
        runner.join();
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(io.ready_count, 1u);
        CHECK_EQ(io.result_count(), 1u);
        const std::string out = io.all_stdout();
        CHECK(out.find("vector-xl-ready\n") == 0u);
        CHECK(out.find("[diagnostic] result=succeeded correlation=0x01\n") > 0u);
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
        std::atomic<bool> stop{false};
        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(virtual1_options(), io.make_config(20ms, &stop)); });

        CHECK(io.wait_ready());
        const auto diagLine = io.wait_result_line();
        CHECK(diagLine.has_value());
        if (diagLine)
        {
            CHECK(*diagLine == "[diagnostic] result=send_failed correlation=0x01\n");
        }
        // Port must stay open and active on SendFailed alone.
        CHECK(fake_xl::port_state(kVirtual1Idx).open);
        CHECK(fake_xl::port_state(kVirtual1Idx).active);

        // Recover transmit queue and confirm zero automatic retries are ever emitted.
        fake_xl::set_transmit_queue_full(false);
        CHECK(!observer.receive(150ms).has_value());

        stop.store(true, std::memory_order_release);
        runner.join();
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(io.result_count(), 1u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 2. No responder -> TimedOut only (NOT SendFailed); port stays open; 0 retries.
    {
        fake_xl::reset();
        fake_xl::TestNode observer(kVirtual1Idx);
        CapturedIo io;
        std::atomic<bool> stop{false};
        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(virtual1_options(), io.make_config(20ms, &stop)); });

        CHECK(io.wait_ready());
        const auto firstReq = observer.receive(scaled_timeout(3000ms));
        CHECK(firstReq.has_value());
        const auto diagLine = io.wait_result_line();
        CHECK(diagLine.has_value());
        if (diagLine)
        {
            CHECK(*diagLine == "[diagnostic] result=timed_out correlation=0x01\n");
        }
        // Port stays open on timeout alone and never retries.
        CHECK(fake_xl::port_state(kVirtual1Idx).open);
        CHECK(fake_xl::port_state(kVirtual1Idx).active);
        CHECK(!observer.receive(150ms).has_value());

        stop.store(true, std::memory_order_release);
        runner.join();
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(io.result_count(), 1u);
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
        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(physical1_options(), io.make_config(20ms)); });

        CHECK(io.wait_ready());
        const auto diagLine = io.wait_result_line();
        CHECK(diagLine.has_value());
        if (diagLine)
        {
            CHECK(*diagLine == "[diagnostic] result=timed_out correlation=0x01\n");
        }

        // Wait until at least one chip-state query succeeded so device_lost produces Fault (not initial Warning).
        CHECK(vehicle_sil::unit::eventually([] { return fake_xl::chip_state_requests() > 0; }, 5s));
        fake_xl::set_device_lost(true);

        runner.join();
        CHECK_EQ(exitCode, kExitFailed);
        CHECK_EQ(io.ready_count, 1u);
        CHECK_EQ(io.result_count(), 1u);
        CHECK(io.all_stdout().find("[diagnostic] result=timed_out correlation=0x01\n") != std::string::npos);
        CHECK(io.all_stderr().find("device removed") != std::string::npos);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);

        // Restore device: fresh open and first request must succeed.
        fake_xl::set_device_lost(false);
        fake_xl::TestNode responder(kPhysical1Idx);
        CapturedIo io2;
        std::atomic<bool> stop2{false};
        int exitCode2 = -1;
        std::thread runner2([&] { exitCode2 = run_direct_xl(physical1_options(), io2.make_config(20ms, &stop2)); });
        CHECK(io2.wait_ready());
        const auto req = responder.receive(scaled_timeout(3000ms));
        CHECK(req.has_value());
        if (req)
        {
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
        }
        const auto diag2 = io2.wait_result_line();
        CHECK(diag2.has_value());
        if (diag2)
        {
            CHECK(*diag2 == "[diagnostic] result=succeeded correlation=0x01\n");
        }
        stop2.store(true, std::memory_order_release);
        runner2.join();
        CHECK_EQ(exitCode2, kExitOk);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }

    // 2. Initial chip-state query refused -> existing Warning behavior (monitoring stops, NO Fault).
    {
        fake_xl::reset();
        fake_xl::set_chip_state_refused(true);
        CapturedIo io;
        std::atomic<bool> stop{false};
        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(physical1_options(), io.make_config(20ms, &stop)); });

        CHECK(io.wait_ready());
        CHECK(vehicle_sil::unit::eventually([] { return fake_xl::chip_state_requests() >= 1; }, 5s));
        // Wait for the diagnostic request to time out (~130 ms): still no Fault.
        const auto diagLine = io.wait_result_line();
        CHECK(diagLine.has_value());
        CHECK(fake_xl::port_state(kPhysical1Idx).open);

        stop.store(true, std::memory_order_release);
        runner.join();
        CHECK_EQ(exitCode, kExitOk);
        CHECK(io.all_stderr().empty());
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }

    // 3. Concurrent Fault and Stop race: never deadlocks, never joins on receive thread, 0 handles left.
    for (int iter = 0; iter < 5; ++iter)
    {
        fake_xl::reset();
        CapturedIo io;
        std::atomic<bool> stop{false};
        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(physical1_options(), io.make_config(10ms, &stop)); });
        CHECK(io.wait_ready());
        CHECK(vehicle_sil::unit::eventually([] { return fake_xl::chip_state_requests() > 0; }, 5s));
        fake_xl::set_device_lost(true);
        stop.store(true, std::memory_order_release);
        runner.join();
        CHECK(exitCode == kExitOk || exitCode == kExitFailed);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }

    // 4. Stop winning before ready: never emits vector-xl-ready or result line, never hangs, exits 0, 0 handles left.
    {
        fake_xl::reset();
        CapturedIo io;
        std::atomic<bool> stop{true};
        const int exitCode = run_direct_xl(virtual1_options(), io.make_config(20ms, &stop));
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(io.ready_count, 0u);
        CHECK_EQ(io.result_count(), 0u);
        CHECK(io.all_stdout().empty());
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 5. Ready stdout write failure (returns false -> exit 3, no result line) and stdout throw unwind:
    //    tears down cleanly in order with 0 handles left.
    {
        fake_xl::reset();
        CapturedIo io;
        auto cfg = io.make_config();
        cfg.write_stdout = [](std::string_view) { return false; };
        const int exitCode = run_direct_xl(virtual1_options(), cfg);
        CHECK_EQ(exitCode, kExitSetupFailed);
        CHECK_EQ(io.ready_count, 0u);
        CHECK_EQ(io.result_count(), 0u);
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

TEST_CASE(diagnostic_xl_stop_suppresses_new_request_before_teardown)
{
    // 1. Stop accepted during vector-xl-ready stdout handling (before owner enters teardown):
    //    even across the 100 ms request delay and with unrelated 0x123 frames waking can::Host,
    //    no 0x701 diagnostic request is transmitted, exit code is 0, and the port is closed.
    {
        fake_xl::reset();
        fake_xl::TestNode observer(kVirtual1Idx);
        CapturedIo io;
        std::atomic<bool> stop{false};
        std::size_t txCount = 0;
        std::size_t requestTxCount = 0;

        auto cfg = io.make_config(20ms, &stop);
        const auto baseWriteStdout = std::move(cfg.write_stdout);
        cfg.write_stdout = [&](std::string_view text) {
            const bool ok = baseWriteStdout(text);
            if (text == std::string(kReadyLine) + "\n")
            {
                stop.store(true, std::memory_order_release);
                const auto holdUntil = std::chrono::steady_clock::now() + 180ms;
                while (std::chrono::steady_clock::now() < holdUntil)
                {
                    observer.send(fake_xl::Frame{0x123u, false, false, 1, {0xAAu}});
                    if (const auto frame = observer.receive(30ms))
                    {
                        ++txCount;
                        if (frame->id == kRequestId)
                        {
                            ++requestTxCount;
                        }
                    }
                }
            }
            return ok;
        };

        const int exitCode = run_direct_xl(virtual1_options(), cfg);
        while (const auto frame = observer.receive(10ms))
        {
            ++txCount;
            if (frame->id == kRequestId)
            {
                ++requestTxCount;
            }
        }
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(requestTxCount, 0u);
        CHECK_EQ(txCount, 0u);
        CHECK_EQ(io.ready_count, 1u);
        CHECK_EQ(io.result_count(), 0u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 2. Control: with the same ready callback and unrelated 0x123 traffic, when stop is NOT
    //    requested, the single 0x701 diagnostic request is still sent once and succeeds cleanly.
    {
        fake_xl::reset();
        fake_xl::TestNode responder(kVirtual1Idx);
        CapturedIo io;
        std::atomic<bool> stop{false};
        std::size_t requestTxCount = 0;

        auto cfg = io.make_config(20ms, &stop);
        const auto baseWriteStdout = std::move(cfg.write_stdout);
        cfg.write_stdout = [&](std::string_view text) {
            const bool ok = baseWriteStdout(text);
            if (text == std::string(kReadyLine) + "\n")
            {
                responder.send(fake_xl::Frame{0x123u, false, false, 1, {0xAAu}});
                if (const auto req = responder.receive(scaled_timeout(3000ms));
                    req && req->id == kRequestId && !req->extended && req->dlc == 1u && req->data.size() == 1u &&
                    req->data[0] == kInitialCorrelation)
                {
                    ++requestTxCount;
                    responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
                }
                else
                {
                    stop.store(true, std::memory_order_release);
                }
            }
            else if (text.find("[diagnostic] result=") == 0)
            {
                stop.store(true, std::memory_order_release);
            }
            return ok;
        };

        const int exitCode = run_direct_xl(virtual1_options(), cfg);
        CHECK(!responder.receive(10ms).has_value());
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(requestTxCount, 1u);
        CHECK_EQ(io.ready_count, 1u);
        CHECK_EQ(io.result_count(), 1u);
        CHECK(io.all_stdout() == "vector-xl-ready\n[diagnostic] result=succeeded correlation=0x01\n");
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }
}
