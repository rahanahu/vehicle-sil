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
#include "vehicle_sil/cli/console.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#ifndef _WIN32
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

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
    std::vector<std::string> monitor_unavailable_lines;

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
                if (text.find(kMonitorUnavailablePrefix) == 0)
                {
                    monitor_unavailable_lines.emplace_back(text);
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

    std::optional<std::string> wait_result_line(std::chrono::milliseconds limit = 5000ms)
    {
        std::unique_lock lock(mutex);
        if (!cv.wait_for(lock, scaled_timeout(limit), [this] { return !result_lines.empty(); }))
        {
            return std::nullopt;
        }
        return result_lines.front();
    }

    std::optional<std::string> wait_monitor_unavailable_line(std::chrono::milliseconds limit = 5000ms)
    {
        std::unique_lock lock(mutex);
        if (!cv.wait_for(lock, scaled_timeout(limit), [this] { return !monitor_unavailable_lines.empty(); }))
        {
            return std::nullopt;
        }
        return monitor_unavailable_lines.front();
    }

    std::size_t result_count()
    {
        const std::lock_guard lock(mutex);
        return result_lines.size();
    }

    std::size_t monitor_unavailable_count()
    {
        const std::lock_guard lock(mutex);
        return monitor_unavailable_lines.size();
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
    // Valid space-separated, '=', and --stop-on-stdin-eof forms.
    {
        const auto opts = parse_direct_xl_options(
            {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0"});
        CHECK(!opts.help);
        CHECK(!opts.stop_on_stdin_eof);
        CHECK(opts.target == XlTarget::Virtual);
        CHECK_EQ(opts.channel, 1u);
        CHECK(opts.expected == (ExpectedXlChannel{100, 0, 0, 0}));
    }
    {
        const auto opts = parse_direct_xl_options(
            {"--xl-target=physical", "--xl-channel=2", "--expect-xl=200,0,12345,1", "--stop-on-stdin-eof"});
        CHECK(!opts.help);
        CHECK(opts.stop_on_stdin_eof);
        CHECK(opts.target == XlTarget::Physical);
        CHECK_EQ(opts.channel, 2u);
        CHECK(opts.expected == (ExpectedXlChannel{200, 0, 12345, 1}));
    }
    {
        const auto opts = parse_direct_xl_options(
            {"--stop-on-stdin-eof", "--xl-target", "virtual", "--xl-channel", "3", "--expect-xl", "100,1,0,2"});
        CHECK(opts.stop_on_stdin_eof);
        CHECK_EQ(opts.channel, 3u);
    }
    {
        CHECK(parse_direct_xl_options({"--help"}).help);
        CHECK(parse_direct_xl_options({"-h"}).help);
        CHECK(direct_xl_usage().find("--stop-on-stdin-eof") != std::string::npos);
    }

    // Invalid combinations and malformed values.
    const std::vector<std::vector<std::string_view>> badArgs{
        {},
        {"--stop-on-stdin-eof"},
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
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0", "--stop-on-stdin-eof="},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0", "--stop-on-stdin-eof=1"},
        {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0", "--stop-on-stdin-eof=true"},
        {"--stop-on-stdin-eof", "--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0",
         "--stop-on-stdin-eof"},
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
        CHECK_EQ(io.monitor_unavailable_count(), 0u);
        CHECK(io.all_stderr().empty());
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
        CHECK_EQ(io.monitor_unavailable_count(), 0u);
        CHECK(io.all_stderr().empty());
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
        CHECK_EQ(io.monitor_unavailable_count(), 0u);
        CHECK(io.all_stderr().empty());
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
        CHECK_EQ(io.monitor_unavailable_count(), 0u);
        CHECK(io.all_stdout().find("[diagnostic] result=timed_out correlation=0x01\n") != std::string::npos);
        CHECK(io.all_stderr().find("device removed") != std::string::npos);
        CHECK(io.all_stderr().find(kMonitorUnavailablePrefix) == std::string::npos);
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

    // 2. Initial chip-state query refused -> emits vector-xl-monitor-unavailable with XL reason once,
    //    stops querying, never promotes to Fault, keeps running and exits 0 on normal stop.
    {
        fake_xl::reset();
        fake_xl::set_chip_state_refused(true);
        CapturedIo io;
        std::atomic<bool> stop{false};
        std::atomic<std::size_t> callbackCount{0};
        auto cfg = io.make_config(20ms, &stop);
        cfg.port_options.on_monitor_unavailable = [&](std::string_view reason) {
            callbackCount.fetch_add(1, std::memory_order_relaxed);
            CHECK(reason.find("xlCanRequestChipState failed: no access (fake) (XL status 4)") != std::string_view::npos);
            throw std::runtime_error("callback exception must not escape receive_loop");
        };
        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(physical1_options(), cfg); });

        CHECK(io.wait_ready());
        const auto noticeLine = io.wait_monitor_unavailable_line();
        CHECK(noticeLine.has_value());
        CHECK_EQ(fake_xl::chip_state_requests(), 1u);
        // Wait for the diagnostic request to time out (~130 ms): still no Fault and no extra queries.
        const auto diagLine = io.wait_result_line();
        CHECK(diagLine.has_value());
        if (diagLine)
        {
            CHECK(*diagLine == "[diagnostic] result=timed_out correlation=0x01\n");
        }
        CHECK(fake_xl::port_state(kPhysical1Idx).open);
        CHECK_EQ(fake_xl::chip_state_requests(), 1u);

        stop.store(true, std::memory_order_release);
        runner.join();
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(callbackCount.load(), 1u);
        CHECK_EQ(io.monitor_unavailable_count(), 1u);
        CHECK(io.all_stderr() ==
              "vector-xl-monitor-unavailable xlCanRequestChipState failed: no access (fake) (XL status 4)\n");
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);

        // Next legitimate operation after chip-state queries work again: 0 monitor-unavailable notices.
        fake_xl::set_chip_state_refused(false);
        CapturedIo ioNext;
        std::atomic<bool> stopNext{false};
        int exitNext = -1;
        std::thread runnerNext([&] { exitNext = run_direct_xl(physical1_options(), ioNext.make_config(20ms, &stopNext)); });
        CHECK(ioNext.wait_ready());
        CHECK(vehicle_sil::unit::eventually([] { return fake_xl::chip_state_requests() >= 2; }, 5s));
        stopNext.store(true, std::memory_order_release);
        runnerNext.join();
        CHECK_EQ(exitNext, kExitOk);
        CHECK_EQ(ioNext.monitor_unavailable_count(), 0u);
        CHECK(ioNext.all_stderr().empty());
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

    // 4. Stop winning before open (0 activations) and stop winning in ready gate after port open:
    //    never emits vector-xl-ready or result line, never hangs, exits 0, 0 handles left.
    {
        fake_xl::reset();
        CapturedIo io;
        std::atomic<bool> stop{true};
        const int exitCode = run_direct_xl(virtual1_options(), io.make_config(20ms, &stop));
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(fake_xl::activations(kVirtual1Idx), 0u);
        CHECK_EQ(io.ready_count, 0u);
        CHECK_EQ(io.result_count(), 0u);
        CHECK(io.all_stdout().empty());
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }
    {
        fake_xl::reset();
        DirectXlOptions opts = virtual1_options();
        opts.stop_on_stdin_eof = true;
        CapturedIo io;
        std::size_t pollCall = 0;
        auto cfg = io.make_config(20ms);
        cfg.stdin_is_pipe = [] { return true; };
        cfg.poll_stdin_eof = [&] {
            // 1st poll (pre-open) returns false so XlCanPort activates; 2nd poll (ready gate) returns true.
            return ++pollCall >= 2u;
        };
        const int exitCode = run_direct_xl(opts, cfg);
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(fake_xl::activations(kVirtual1Idx), 1u);
        CHECK_EQ(io.ready_count, 0u);
        CHECK_EQ(io.result_count(), 0u);
        CHECK(io.all_stdout().empty());
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 5. Ready stdout write failure (returns false -> exit 3, no result line), real broken POSIX pipe
    //    under SIGPIPE == SIG_DFL with handle_stop_signals == true, and stdout throw unwind:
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
#ifndef _WIN32
    {
        fake_xl::reset();
        int pipeFds[2] = {-1, -1};
        CHECK_EQ(::pipe(pipeFds), 0);
        if (pipeFds[0] >= 0 && pipeFds[1] >= 0)
        {
            ::close(pipeFds[0]);
            std::FILE* brokenOut = ::fdopen(pipeFds[1], "w");
            CHECK(brokenOut != nullptr);
            if (brokenOut != nullptr)
            {
                struct RestoreSigpipe
                {
                    void (*prev)(int);
                    ~RestoreSigpipe()
                    {
                        if (prev != SIG_ERR)
                        {
                            std::signal(SIGPIPE, prev);
                        }
                    }
                } restore{std::signal(SIGPIPE, SIG_DFL)};

                CapturedIo io;
                auto cfg = io.make_config();
                cfg.handle_stop_signals = true;
                cfg.write_stdout = [brokenOut](std::string_view text) {
                    return vehicle_sil::cli::write_text(brokenOut, text);
                };
                const int exitCode = run_direct_xl(virtual1_options(), cfg);
                CHECK_EQ(exitCode, kExitSetupFailed);
                CHECK(io.all_stderr().find("failed to write vector-xl-ready to stdout") != std::string::npos);
                CHECK(!fake_xl::port_state(kVirtual1Idx).open);

                // ScopedStopSignals must restore the caller's SIG_DFL disposition on exit.
                const auto restored = std::signal(SIGPIPE, SIG_DFL);
                CHECK(restored == SIG_DFL);
                std::fclose(brokenOut);
            }
            else
            {
                ::close(pipeFds[1]);
            }
        }
    }
#endif
    {
        fake_xl::reset();
        fake_xl::TestNode responder(kVirtual1Idx);
        CapturedIo io;
        std::atomic<bool> stop{false};
        std::mutex resultWriteMutex;
        std::condition_variable resultWriteCv;
        bool resultWriteAttempted = false;
        std::size_t resultWriteCount = 0;

        auto cfg = io.make_config(20ms, &stop);
        const auto baseWriteStdout = std::move(cfg.write_stdout);
        cfg.write_stdout = [&](std::string_view text) -> bool {
            if (text.find("[diagnostic] ") == 0)
            {
                {
                    const std::lock_guard lock(resultWriteMutex);
                    resultWriteAttempted = true;
                    ++resultWriteCount;
                }
                resultWriteCv.notify_all();
                return false; // simulate broken stdout pipe on diagnostic result line after ready
            }
            return baseWriteStdout(text);
        };

        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(virtual1_options(), cfg); });

        CHECK(io.wait_ready());
        const auto req = responder.receive(scaled_timeout(3000ms));
        CHECK(req.has_value());
        if (req)
        {
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
        }
        {
            std::unique_lock lock(resultWriteMutex);
            CHECK(resultWriteCv.wait_for(lock, scaled_timeout(5000ms), [&] { return resultWriteAttempted; }));
        }
        CHECK(fake_xl::port_state(kVirtual1Idx).open);

        stop.store(true, std::memory_order_release);
        runner.join();
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(io.ready_count, 1u);
        CHECK_EQ(resultWriteCount, 1u);
        CHECK(io.all_stderr().empty());
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);

        // Next valid operation on the same channel succeeds cleanly after broken post-ready stdout.
        CapturedIo ioNext;
        std::atomic<bool> stopNext{false};
        int exitNext = -1;
        std::thread runnerNext([&] { exitNext = run_direct_xl(virtual1_options(), ioNext.make_config(20ms, &stopNext)); });
        CHECK(ioNext.wait_ready());
        if (const auto req2 = responder.receive(scaled_timeout(3000ms)))
        {
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req2->data[0]}});
        }
        const auto diagNext = ioNext.wait_result_line();
        CHECK(diagNext.has_value());
        if (diagNext)
        {
            CHECK(*diagNext == "[diagnostic] result=succeeded correlation=0x01\n");
        }
        stopNext.store(true, std::memory_order_release);
        runnerNext.join();
        CHECK_EQ(exitNext, kExitOk);
        CHECK(ioNext.all_stderr().empty());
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

TEST_CASE(diagnostic_xl_stop_on_stdin_eof_and_classifiers)
{
    // 1. Pure Windows PeekNamedPipe (startup + poll) and POSIX poll(0) classifiers across all boundary conditions.
    static_assert(classify_windows_stdin_pipe_startup(true, true, 0u));
    static_assert(classify_windows_stdin_pipe_startup(true, false, kWindowsErrorBrokenPipe));
    static_assert(!classify_windows_stdin_pipe_startup(false, true, 0u));
    static_assert(!classify_windows_stdin_pipe_startup(false, false, kWindowsErrorBrokenPipe));
    static_assert(!classify_windows_stdin_pipe_startup(true, false, 0u));
    static_assert(!classify_windows_stdin_pipe_startup(true, false, 1u));   // ERROR_INVALID_FUNCTION (Winsock socket)
    static_assert(!classify_windows_stdin_pipe_startup(true, false, 5u));   // ERROR_ACCESS_DENIED (write-only pipe)
    static_assert(!classify_windows_stdin_pipe_startup(true, false, 6u));   // ERROR_INVALID_HANDLE
    static_assert(!classify_windows_stdin_pipe_startup(true, false, 87u));  // ERROR_INVALID_PARAMETER (Winsock socket)
    static_assert(!classify_windows_stdin_pipe_startup(true, false, 230u)); // ERROR_BAD_PIPE (unconnected named pipe)

    static_assert(classify_windows_stdin_pipe_peek(true, false, kWindowsErrorBrokenPipe));
    static_assert(!classify_windows_stdin_pipe_peek(false, false, kWindowsErrorBrokenPipe));
    static_assert(!classify_windows_stdin_pipe_peek(true, true, 0u));
    static_assert(!classify_windows_stdin_pipe_peek(true, true, kWindowsErrorBrokenPipe));
    static_assert(!classify_windows_stdin_pipe_peek(true, false, 0u));
    static_assert(!classify_windows_stdin_pipe_peek(true, false, 5u));   // ERROR_ACCESS_DENIED
    static_assert(!classify_windows_stdin_pipe_peek(true, false, 6u));   // ERROR_INVALID_HANDLE
    static_assert(!classify_windows_stdin_pipe_peek(true, false, 230u)); // ERROR_BAD_PIPE

    static_assert(classify_posix_stdin_poll_eof(1, true, false, false));
    static_assert(!classify_posix_stdin_poll_eof(0, true, false, false));
    static_assert(!classify_posix_stdin_poll_eof(-1, true, false, false));
    static_assert(!classify_posix_stdin_poll_eof(1, false, false, false));
    static_assert(!classify_posix_stdin_poll_eof(1, true, true, false));
    static_assert(!classify_posix_stdin_poll_eof(1, true, false, true));

    CHECK(sanitize_monitor_unavailable_reason("xlCanRequestChipState failed\r\ndetail line\n") ==
          "xlCanRequestChipState failed detail line");
    CHECK(sanitize_monitor_unavailable_reason("\r\n   \n") == "chip-state query unavailable");
    CHECK(sanitize_monitor_unavailable_reason("") == "chip-state query unavailable");

#ifndef _WIN32
    // 2. Real POSIX descriptors: pipe (open empty, open with unread byte, closed writer),
    //    /dev/null, regular file, and invalid descriptor.
    {
        CHECK(!fd_is_dedicated_pipe(-1));
        CHECK(!poll_fd_pipe_eof(-1));

        const int nullFd = ::open("/dev/null", O_RDONLY);
        CHECK(nullFd >= 0);
        if (nullFd >= 0)
        {
            CHECK(!fd_is_dedicated_pipe(nullFd));
            CHECK(!poll_fd_pipe_eof(nullFd));
            ::close(nullFd);
        }

        std::FILE* tmp = std::tmpfile();
        CHECK(tmp != nullptr);
        if (tmp != nullptr)
        {
            const int regFd = ::fileno(tmp);
            CHECK(!fd_is_dedicated_pipe(regFd));
            CHECK(!poll_fd_pipe_eof(regFd));
            std::fclose(tmp);
        }

        int fds[2] = {-1, -1};
        CHECK_EQ(::pipe(fds), 0);
        if (fds[0] >= 0 && fds[1] >= 0)
        {
            CHECK(fd_is_dedicated_pipe(fds[0]));
            CHECK(!fd_is_dedicated_pipe(fds[1])); // write-only pipe end must be rejected
            CHECK(!poll_fd_pipe_eof(fds[1]));
            CHECK(!poll_fd_pipe_eof(fds[0]));

            // Redirecting STDIN_FILENO to an O_WRONLY pipe end must fail startup with exit 3 and 0 activations.
            {
                fake_xl::reset();
                const int savedStdin = ::fcntl(STDIN_FILENO, F_DUPFD_CLOEXEC, 3);
                CHECK(savedStdin >= 0);
                if (savedStdin >= 0)
                {
                    struct RestoreStdin
                    {
                        int saved;
                        ~RestoreStdin()
                        {
                            (void)::dup2(saved, STDIN_FILENO);
                            ::close(saved);
                        }
                    } restoreStdin{savedStdin};

                    CHECK_EQ(::dup2(fds[1], STDIN_FILENO), STDIN_FILENO);
                    DirectXlOptions opts = virtual1_options();
                    opts.stop_on_stdin_eof = true;
                    CapturedIo io;
                    const int exitCode = run_direct_xl(opts, io.make_config());
                    CHECK_EQ(exitCode, kExitSetupFailed);
                    CHECK_EQ(fake_xl::activations(kVirtual1Idx), 0u);
                    CHECK_EQ(io.ready_count, 0u);
                    CHECK(io.all_stdout().empty());
                    CHECK(io.all_stderr().find("dedicated pipe") != std::string::npos);
                    CHECK(!fake_xl::port_state(kVirtual1Idx).open);
                }
            }

            const char byte = 'x';
            CHECK_EQ(::write(fds[1], &byte, 1), 1);
            CHECK(!poll_fd_pipe_eof(fds[0]));
            ::close(fds[1]);
            CHECK(poll_fd_pipe_eof(fds[0]));
            ::close(fds[0]);
        }

        // Named FIFO opened O_RDWR holds a self-writer reference (cannot reach EOF) and must be rejected
        // with exit 3 and 0 activations; on Linux, O_PATH FIFO descriptors report O_ACCMODE == O_RDONLY
        // yet cannot poll POLLHUP (reporting POLLNVAL) and must likewise be rejected with exit 3 when
        // --stop-on-stdin-eof is enabled while remaining ignored when --stop-on-stdin-eof is omitted;
        // normal O_RDONLY | O_NONBLOCK FIFOs (both pre-closed and live) are accepted and recover cleanly.
        {
            const auto fifoPath =
                std::filesystem::temp_directory_path() /
                ("vehicle_sil_diag_xl_fifo_" + std::to_string(static_cast<long>(::getpid())) + ".fifo");
            std::error_code ec;
            std::filesystem::remove(fifoPath, ec);
            CHECK_EQ(::mkfifo(fifoPath.c_str(), 0600), 0);
            struct RemoveFifo
            {
                std::filesystem::path path;
                ~RemoveFifo()
                {
                    std::error_code rmEc;
                    std::filesystem::remove(path, rmEc);
                }
            } removeFifo{fifoPath};

            const int rdwrFd = ::open(fifoPath.c_str(), O_RDWR | O_NONBLOCK);
            CHECK(rdwrFd >= 0);
            if (rdwrFd >= 0)
            {
                CHECK(!fd_is_dedicated_pipe(rdwrFd));
                CHECK(!poll_fd_pipe_eof(rdwrFd));

                fake_xl::reset();
                const int savedStdin = ::fcntl(STDIN_FILENO, F_DUPFD_CLOEXEC, 3);
                CHECK(savedStdin >= 0);
                if (savedStdin >= 0)
                {
                    struct RestoreStdin
                    {
                        int saved;
                        ~RestoreStdin()
                        {
                            (void)::dup2(saved, STDIN_FILENO);
                            ::close(saved);
                        }
                    } restoreStdin{savedStdin};

                    CHECK_EQ(::dup2(rdwrFd, STDIN_FILENO), STDIN_FILENO);
                    DirectXlOptions opts = virtual1_options();
                    opts.stop_on_stdin_eof = true;
                    CapturedIo io;
                    const int exitCode = run_direct_xl(opts, io.make_config());
                    CHECK_EQ(exitCode, kExitSetupFailed);
                    CHECK_EQ(fake_xl::activations(kVirtual1Idx), 0u);
                    CHECK_EQ(io.ready_count, 0u);
                    CHECK(io.all_stdout().empty());
                    CHECK(io.all_stderr().find("dedicated pipe") != std::string::npos);
                    CHECK(!fake_xl::port_state(kVirtual1Idx).open);
                }
                ::close(rdwrFd);
            }

#ifdef O_PATH
            {
                const int preRdFd = ::open(fifoPath.c_str(), O_RDONLY | O_NONBLOCK);
                const int preWrFd = ::open(fifoPath.c_str(), O_WRONLY | O_NONBLOCK);
                const int pathFd = ::open(fifoPath.c_str(), O_PATH);
                CHECK(preRdFd >= 0);
                CHECK(preWrFd >= 0);
                CHECK(pathFd >= 0);
                if (preWrFd >= 0)
                {
                    ::close(preWrFd);
                }

                if (pathFd >= 0)
                {
                    CHECK(!fd_is_dedicated_pipe(pathFd));
                    CHECK(!poll_fd_pipe_eof(pathFd));

                    const int savedStdin = ::fcntl(STDIN_FILENO, F_DUPFD_CLOEXEC, 3);
                    CHECK(savedStdin >= 0);
                    if (savedStdin >= 0)
                    {
                        struct RestoreStdin
                        {
                            int saved;
                            ~RestoreStdin()
                            {
                                (void)::dup2(saved, STDIN_FILENO);
                                ::close(saved);
                            }
                        } restoreStdin{savedStdin};

                        CHECK_EQ(::dup2(pathFd, STDIN_FILENO), STDIN_FILENO);

                        // With --stop-on-stdin-eof: rejected immediately with exit 3, 0 activations, 0 TX frames.
                        {
                            fake_xl::reset();
                            fake_xl::TestNode observer(kVirtual1Idx);
                            DirectXlOptions opts = virtual1_options();
                            opts.stop_on_stdin_eof = true;
                            CapturedIo io;
                            const int exitCode = run_direct_xl(opts, io.make_config());
                            CHECK_EQ(exitCode, kExitSetupFailed);
                            CHECK_EQ(fake_xl::activations(kVirtual1Idx), 0u);
                            CHECK(!observer.receive(0ms).has_value());
                            CHECK_EQ(io.ready_count, 0u);
                            CHECK(io.all_stdout().empty());
                            CHECK(io.all_stderr().find("dedicated pipe") != std::string::npos);
                            CHECK(!fake_xl::port_state(kVirtual1Idx).open);
                        }

                        // Without --stop-on-stdin-eof: stdin is ignored, session runs and stops cleanly on request.
                        {
                            fake_xl::reset();
                            fake_xl::TestNode responder(kVirtual1Idx);
                            CapturedIo io;
                            std::atomic<bool> stop{false};
                            int exitCode = -1;
                            std::thread runner(
                                [&] { exitCode = run_direct_xl(virtual1_options(), io.make_config(20ms, &stop)); });
                            CHECK(io.wait_ready());
                            const auto req = responder.receive(scaled_timeout(3000ms));
                            CHECK(req.has_value());
                            if (req)
                            {
                                responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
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
                            CHECK_EQ(fake_xl::activations(kVirtual1Idx), 1u);
                            CHECK_EQ(io.ready_count, 1u);
                            CHECK(io.all_stderr().empty());
                            CHECK(!fake_xl::port_state(kVirtual1Idx).open);
                        }
                    }
                    ::close(pathFd);
                }

                if (preRdFd >= 0)
                {
                    CHECK(fd_is_dedicated_pipe(preRdFd));
                    CHECK(poll_fd_pipe_eof(preRdFd));

                    fake_xl::reset();
                    fake_xl::TestNode observer(kVirtual1Idx);
                    const int savedStdin = ::fcntl(STDIN_FILENO, F_DUPFD_CLOEXEC, 3);
                    CHECK(savedStdin >= 0);
                    if (savedStdin >= 0)
                    {
                        struct RestoreStdin
                        {
                            int saved;
                            ~RestoreStdin()
                            {
                                (void)::dup2(saved, STDIN_FILENO);
                                ::close(saved);
                            }
                        } restoreStdin{savedStdin};

                        CHECK_EQ(::dup2(preRdFd, STDIN_FILENO), STDIN_FILENO);
                        DirectXlOptions opts = virtual1_options();
                        opts.stop_on_stdin_eof = true;
                        CapturedIo io;
                        const int exitCode = run_direct_xl(opts, io.make_config());
                        CHECK_EQ(exitCode, kExitOk);
                        CHECK_EQ(fake_xl::activations(kVirtual1Idx), 0u);
                        CHECK(!observer.receive(0ms).has_value());
                        CHECK_EQ(io.ready_count, 0u);
                        CHECK(io.all_stdout().empty());
                        CHECK(io.all_stderr().empty());
                        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
                    }
                    ::close(preRdFd);
                }
            }
#endif

            const int rdonlyFd = ::open(fifoPath.c_str(), O_RDONLY | O_NONBLOCK);
            CHECK(rdonlyFd >= 0);
            if (rdonlyFd >= 0)
            {
                CHECK(fd_is_dedicated_pipe(rdonlyFd));
                const int wrFd = ::open(fifoPath.c_str(), O_WRONLY | O_NONBLOCK);
                CHECK(wrFd >= 0);
                if (wrFd >= 0)
                {
                    CHECK(!poll_fd_pipe_eof(rdonlyFd));

                    // Clean next-run recovery on the same channel with a live O_RDONLY FIFO:
                    // starts, exchanges 0x701 -> 0x709, and stops with exit 0 when wrFd closes.
                    fake_xl::reset();
                    fake_xl::TestNode responder(kVirtual1Idx);
                    const int savedStdin = ::fcntl(STDIN_FILENO, F_DUPFD_CLOEXEC, 3);
                    CHECK(savedStdin >= 0);
                    if (savedStdin >= 0)
                    {
                        struct RestoreStdin
                        {
                            int saved;
                            ~RestoreStdin()
                            {
                                (void)::dup2(saved, STDIN_FILENO);
                                ::close(saved);
                            }
                        } restoreStdin{savedStdin};

                        CHECK_EQ(::dup2(rdonlyFd, STDIN_FILENO), STDIN_FILENO);
                        DirectXlOptions opts = virtual1_options();
                        opts.stop_on_stdin_eof = true;
                        CapturedIo io;
                        int exitCode = -1;
                        std::thread runner([&] { exitCode = run_direct_xl(opts, io.make_config(20ms)); });
                        CHECK(io.wait_ready());
                        const auto req = responder.receive(scaled_timeout(3000ms));
                        CHECK(req.has_value());
                        if (req)
                        {
                            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
                        }
                        const auto diagLine = io.wait_result_line();
                        CHECK(diagLine.has_value());
                        if (diagLine)
                        {
                            CHECK(*diagLine == "[diagnostic] result=succeeded correlation=0x01\n");
                        }
                        CHECK(fake_xl::port_state(kVirtual1Idx).open);

                        ::close(wrFd);
                        runner.join();
                        CHECK_EQ(exitCode, kExitOk);
                        CHECK(poll_fd_pipe_eof(rdonlyFd));
                        CHECK_EQ(io.ready_count, 1u);
                        CHECK(io.all_stderr().empty());
                        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
                    }
                    else
                    {
                        ::close(wrFd);
                        CHECK(poll_fd_pipe_eof(rdonlyFd));
                    }
                }
                ::close(rdonlyFd);
            }
        }
    }
#endif

    // 3. Default CLI (stop_on_stdin_eof == false): never inspects stdin or stops on stdin EOF.
    {
        fake_xl::reset();
        CapturedIo io;
        std::atomic<bool> stop{false};
        std::atomic<std::size_t> isPipeCalls{0};
        std::atomic<std::size_t> pollCalls{0};
        auto cfg = io.make_config(20ms, &stop);
        cfg.stdin_is_pipe = [&] {
            isPipeCalls.fetch_add(1, std::memory_order_relaxed);
            return false;
        };
        cfg.poll_stdin_eof = [&] {
            pollCalls.fetch_add(1, std::memory_order_relaxed);
            return true;
        };

        int exitCode = -1;
        std::thread runner([&] { exitCode = run_direct_xl(virtual1_options(), cfg); });
        CHECK(io.wait_ready());
        const auto diagLine = io.wait_result_line();
        CHECK(diagLine.has_value());
        CHECK(fake_xl::port_state(kVirtual1Idx).open);
        stop.store(true, std::memory_order_release);
        runner.join();

        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(isPipeCalls.load(), 0u);
        CHECK_EQ(pollCalls.load(), 0u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 4. --stop-on-stdin-eof with non-pipe stdin -> exit 3 before opening driver/port, no ready.
    {
        fake_xl::reset();
        DirectXlOptions opts = virtual1_options();
        opts.stop_on_stdin_eof = true;
        CapturedIo io;
        std::atomic<std::size_t> pollCalls{0};
        auto cfg = io.make_config();
        cfg.stdin_is_pipe = [] { return false; };
        cfg.poll_stdin_eof = [&] {
            pollCalls.fetch_add(1, std::memory_order_relaxed);
            return false;
        };

        const int exitCode = run_direct_xl(opts, cfg);
        CHECK_EQ(exitCode, kExitSetupFailed);
        CHECK_EQ(pollCalls.load(), 0u);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(io.all_stdout().empty());
        CHECK(io.all_stderr().find("--stop-on-stdin-eof") != std::string::npos);
        CHECK_EQ(fake_xl::activations(kVirtual1Idx), 0u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 5. --stop-on-stdin-eof with dedicated pipe already closed before open -> clean exit 0, 0 opens, no ready.
    {
        fake_xl::reset();
        DirectXlOptions opts = virtual1_options();
        opts.stop_on_stdin_eof = true;
        CapturedIo io;
        auto cfg = io.make_config();
        cfg.stdin_is_pipe = [] { return true; };
        cfg.poll_stdin_eof = [] { return true; };

        const int exitCode = run_direct_xl(opts, cfg);
        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(io.ready_count, 0u);
        CHECK(io.all_stdout().empty());
        CHECK(io.all_stderr().empty());
        CHECK_EQ(fake_xl::activations(kVirtual1Idx), 0u);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }

    // 6. --stop-on-stdin-eof live cooperative stop: polls exclusively on owner thread, closes port cleanly,
    //    and allows immediate re-open on the same channel.
    {
        fake_xl::reset();
        DirectXlOptions opts = virtual1_options();
        opts.stop_on_stdin_eof = true;
        fake_xl::TestNode responder(kVirtual1Idx);
        CapturedIo io;
        std::atomic<bool> pipeClosed{false};
        std::atomic<std::size_t> pollCalls{0};
        std::atomic<std::size_t> foreignThreadCalls{0};
        std::thread::id ownerThreadId{};

        auto cfg = io.make_config(20ms);
        cfg.stdin_is_pipe = [&] {
            if (std::this_thread::get_id() != ownerThreadId)
            {
                foreignThreadCalls.fetch_add(1, std::memory_order_relaxed);
            }
            return true;
        };
        cfg.poll_stdin_eof = [&] {
            if (std::this_thread::get_id() != ownerThreadId)
            {
                foreignThreadCalls.fetch_add(1, std::memory_order_relaxed);
            }
            pollCalls.fetch_add(1, std::memory_order_relaxed);
            return pipeClosed.load(std::memory_order_acquire);
        };

        int exitCode = -1;
        std::thread runner([&] {
            ownerThreadId = std::this_thread::get_id();
            exitCode = run_direct_xl(opts, cfg);
        });

        CHECK(io.wait_ready());
        if (const auto req = responder.receive(scaled_timeout(3000ms)))
        {
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
        }
        const auto diagLine = io.wait_result_line();
        CHECK(diagLine.has_value());
        if (diagLine)
        {
            CHECK(*diagLine == "[diagnostic] result=succeeded correlation=0x01\n");
        }
        CHECK(fake_xl::port_state(kVirtual1Idx).open);

        // Close dedicated pipe write-end without any signal or external stop flag.
        pipeClosed.store(true, std::memory_order_release);
        runner.join();

        CHECK_EQ(exitCode, kExitOk);
        CHECK_EQ(foreignThreadCalls.load(), 0u);
        CHECK(pollCalls.load() >= 2u);
        CHECK(io.all_stderr().empty());
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);

        // Immediate re-open on the same channel succeeds cleanly.
        CapturedIo ioReopen;
        std::atomic<bool> pipeClosed2{false};
        auto cfg2 = ioReopen.make_config(20ms);
        cfg2.stdin_is_pipe = [] { return true; };
        cfg2.poll_stdin_eof = [&] { return pipeClosed2.load(std::memory_order_acquire); };
        int exitCode2 = -1;
        std::thread runner2([&] { exitCode2 = run_direct_xl(opts, cfg2); });
        CHECK(ioReopen.wait_ready());
        CHECK(fake_xl::port_state(kVirtual1Idx).open);
        pipeClosed2.store(true, std::memory_order_release);
        runner2.join();
        CHECK_EQ(exitCode2, kExitOk);
        CHECK(!fake_xl::port_state(kVirtual1Idx).open);
    }
}

TEST_CASE(diagnostic_xl_deterministic_device_loss_after_chip_state_accepts)
{
    struct ScopedEnvVar
    {
        std::string name;
        ScopedEnvVar(std::string key, const char* value) : name(std::move(key))
        {
#ifdef _WIN32
            (void)_putenv_s(name.c_str(), value);
#else
            (void)setenv(name.c_str(), value, 1);
#endif
        }
        ~ScopedEnvVar()
        {
#ifdef _WIN32
            (void)_putenv_s(name.c_str(), "");
#else
            (void)unsetenv(name.c_str());
#endif
        }
        ScopedEnvVar(const ScopedEnvVar&) = delete;
        ScopedEnvVar& operator=(const ScopedEnvVar&) = delete;
    };

    // 1. Env-driven VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_CHIP_STATE_ACCEPTS=1 accepts the initial
    //    chip-state query (so monitoring is established and vector-xl-monitor-unavailable is NOT emitted),
    //    then transitions deterministically to device-lost Fault (exit 1), followed by clean next-run recovery.
    {
        fake_xl::reset();
        {
            const ScopedEnvVar loseAfterAccepts("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_CHIP_STATE_ACCEPTS", "1");
            CapturedIo io;
            const int exitCode = run_direct_xl(physical1_options(), io.make_config(20ms));
            CHECK_EQ(exitCode, kExitFailed);
            CHECK_EQ(io.monitor_unavailable_count(), 0u);
            CHECK(io.all_stderr().find(kMonitorUnavailablePrefix) == std::string::npos);
            CHECK(io.all_stderr().find("device removed") != std::string::npos);
            CHECK(fake_xl::chip_state_requests() >= 4u);
            CHECK(!fake_xl::port_state(kPhysical1Idx).open);
        }

        // Next valid operation after reset & env unset: starts cleanly, completes 0x701 -> 0x709, exits 0.
        fake_xl::reset();
        fake_xl::TestNode responder(kPhysical1Idx);
        CapturedIo ioNext;
        std::atomic<bool> stopNext{false};
        int exitNext = -1;
        std::thread runnerNext([&] { exitNext = run_direct_xl(physical1_options(), ioNext.make_config(20ms, &stopNext)); });
        CHECK(ioNext.wait_ready());
        const auto req = responder.receive(scaled_timeout(3000ms));
        CHECK(req.has_value());
        if (req)
        {
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
        }
        const auto diagLine = ioNext.wait_result_line();
        CHECK(diagLine.has_value());
        if (diagLine)
        {
            CHECK(*diagLine == "[diagnostic] result=succeeded correlation=0x01\n");
        }
        stopNext.store(true, std::memory_order_release);
        runnerNext.join();
        CHECK_EQ(exitNext, kExitOk);
        CHECK_EQ(ioNext.monitor_unavailable_count(), 0u);
        CHECK(ioNext.all_stderr().empty());
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }

    // 2. Direct control API set_lose_device_after_chip_state_accepts(2): accepts 2 chip-state queries
    //    before transitioning to device-lost Fault (exit 1) without monitor-unavailable, and reset() clears it.
    {
        fake_xl::reset();
        fake_xl::set_lose_device_after_chip_state_accepts(2);
        CapturedIo io;
        const int exitCode = run_direct_xl(physical1_options(), io.make_config(20ms));
        CHECK_EQ(exitCode, kExitFailed);
        CHECK_EQ(io.monitor_unavailable_count(), 0u);
        CHECK(io.all_stderr().find("device removed") != std::string::npos);
        CHECK(fake_xl::chip_state_requests() >= 5u);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);

        fake_xl::reset();
        CapturedIo ioRecovery;
        std::atomic<bool> stopRecovery{false};
        int exitRecovery = -1;
        std::thread runnerRecovery(
            [&] { exitRecovery = run_direct_xl(physical1_options(), ioRecovery.make_config(20ms, &stopRecovery)); });
        CHECK(ioRecovery.wait_ready());
        CHECK(vehicle_sil::unit::eventually([] { return fake_xl::chip_state_requests() >= 3u; }, 5s));
        stopRecovery.store(true, std::memory_order_release);
        runnerRecovery.join();
        CHECK_EQ(exitRecovery, kExitOk);
        CHECK_EQ(ioRecovery.monitor_unavailable_count(), 0u);
        CHECK(ioRecovery.all_stderr().empty());
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }
}

TEST_CASE(diagnostic_xl_fault_precedence_over_concurrent_stop_and_recovery)
{
    using detail::backend::ChipLevel;
    using detail::backend::ChipState;

    // 1. Deterministic Fault-over-Stop precedence with --stop-on-stdin-eof (poll_stdin_eof() == true)
    //    and a produced diagnostic result:
    //    While the owner thread is flushing "[diagnostic] result=timed_out correlation=0x01\n"
    //    (state.mutex unlocked), inject a non-recoverable bus-off restart failure
    //    (set_activate_fails(true) + BusOff) and wait until !fake_xl::port_state(kPhysical1Idx).active
    //    confirms XlCanPort::Impl::restart_channel() has deactivated the port and is committed to
    //    delivering ExternalEventKind::Fault before receive_thread can exit (and therefore before
    //    teardown() can finish joining it). Arm poll_stdin_eof() to return true on the immediately
    //    following loop iteration so both state.failure_reason and stopRequested() (via stdinEofStop)
    //    are guaranteed active at the post-teardown exit-code decision. Fault must win (exit 1).
    {
        fake_xl::reset();
        DirectXlOptions opts = physical1_options();
        opts.stop_on_stdin_eof = true;
        CapturedIo io;
        std::atomic<bool> eofActive{false};
        std::atomic<bool> eofReturned{false};
        bool resultObserved = false;

        auto cfg = io.make_config(10ms);
        cfg.port_options.bitrate = std::uint32_t{500000u};
        cfg.port_options.bus_off_restart = 10ms;
        cfg.stdin_is_pipe = [] { return true; };
        cfg.poll_stdin_eof = [&] {
            if (eofActive.load(std::memory_order_acquire))
            {
                eofReturned.store(true, std::memory_order_release);
                return true;
            }
            return false;
        };
        const auto baseWriteStdout = std::move(cfg.write_stdout);
        cfg.write_stdout = [&](std::string_view text) {
            const bool ok = baseWriteStdout(text);
            if (text.find("[diagnostic] result=") == 0)
            {
                resultObserved = true;
                CHECK(fake_xl::port_state(kPhysical1Idx).open);
                CHECK(fake_xl::port_state(kPhysical1Idx).active);
                CHECK(fake_xl::port_state(kPhysical1Idx).init_access);
                fake_xl::set_bus_off_persists(kPhysical1Idx, true);
                fake_xl::set_activate_fails(true);
                fake_xl::set_chip_state(kPhysical1Idx, ChipState{ChipLevel::BusOff, 255, 0});
                CHECK(vehicle_sil::unit::eventually(
                    [] { return !fake_xl::port_state(kPhysical1Idx).active; }, 5s));
                eofActive.store(true, std::memory_order_release);
            }
            return ok;
        };

        const int exitCode = run_direct_xl(opts, cfg);
        CHECK(resultObserved);
        CHECK(eofReturned.load(std::memory_order_acquire));
        CHECK_EQ(exitCode, kExitFailed);
        CHECK_EQ(io.ready_count, 1u);
        CHECK_EQ(io.result_count(), 1u);
        CHECK_EQ(io.monitor_unavailable_count(), 0u);
        CHECK(io.all_stdout() == "vector-xl-ready\n[diagnostic] result=timed_out correlation=0x01\n");
        CHECK(io.all_stderr().find("error: ") == 0u);
        CHECK(io.all_stderr().find("could not be restarted") != std::string::npos);
        CHECK(io.all_stderr().find(kMonitorUnavailablePrefix) == std::string::npos);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);

        // Clean recovery on the same channel once the bus and controller recover.
        fake_xl::set_activate_fails(false);
        fake_xl::set_bus_off_persists(kPhysical1Idx, false);
        fake_xl::set_chip_state(kPhysical1Idx, ChipState{ChipLevel::ErrorActive, 0, 0});

        fake_xl::TestNode responder(kPhysical1Idx);
        CapturedIo ioRecovery;
        std::atomic<bool> pipeClosed{false};
        auto cfgRecovery = ioRecovery.make_config(20ms);
        cfgRecovery.stdin_is_pipe = [] { return true; };
        cfgRecovery.poll_stdin_eof = [&] { return pipeClosed.load(std::memory_order_acquire); };
        int exitRecovery = -1;
        std::thread runnerRecovery([&] { exitRecovery = run_direct_xl(opts, cfgRecovery); });

        CHECK(ioRecovery.wait_ready());
        const auto req = responder.receive(scaled_timeout(3000ms));
        CHECK(req.has_value());
        if (req)
        {
            responder.send(fake_xl::Frame{kResponseId, false, false, 1, {req->data[0]}});
        }
        const auto diagLine = ioRecovery.wait_result_line();
        CHECK(diagLine.has_value());
        if (diagLine)
        {
            CHECK(*diagLine == "[diagnostic] result=succeeded correlation=0x01\n");
        }
        pipeClosed.store(true, std::memory_order_release);
        runnerRecovery.join();
        CHECK_EQ(exitRecovery, kExitOk);
        CHECK_EQ(ioRecovery.ready_count, 1u);
        CHECK_EQ(ioRecovery.result_count(), 1u);
        CHECK_EQ(ioRecovery.monitor_unavailable_count(), 0u);
        CHECK(ioRecovery.all_stderr().empty());
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
    }

    // 2. Deterministic Fault-over-Stop precedence via external stop_requested flag
    //    (without --stop-on-stdin-eof), verifying Fault still wins over stopRequested().
    {
        fake_xl::reset();
        CapturedIo io;
        std::atomic<bool> stop{false};
        bool resultObserved = false;

        auto cfg = io.make_config(10ms, &stop);
        cfg.port_options.bitrate = std::uint32_t{500000u};
        cfg.port_options.bus_off_restart = 10ms;
        const auto baseWriteStdout = std::move(cfg.write_stdout);
        cfg.write_stdout = [&](std::string_view text) {
            const bool ok = baseWriteStdout(text);
            if (text.find("[diagnostic] result=") == 0)
            {
                resultObserved = true;
                CHECK(fake_xl::port_state(kPhysical1Idx).active);
                fake_xl::set_bus_off_persists(kPhysical1Idx, true);
                fake_xl::set_activate_fails(true);
                fake_xl::set_chip_state(kPhysical1Idx, ChipState{ChipLevel::BusOff, 255, 0});
                CHECK(vehicle_sil::unit::eventually(
                    [] { return !fake_xl::port_state(kPhysical1Idx).active; }, 5s));
                stop.store(true, std::memory_order_release);
            }
            return ok;
        };

        const int exitCode = run_direct_xl(physical1_options(), cfg);
        CHECK(resultObserved);
        CHECK(stop.load(std::memory_order_acquire));
        CHECK_EQ(exitCode, kExitFailed);
        CHECK_EQ(io.ready_count, 1u);
        CHECK_EQ(io.result_count(), 1u);
        CHECK_EQ(io.monitor_unavailable_count(), 0u);
        CHECK(io.all_stdout() == "vector-xl-ready\n[diagnostic] result=timed_out correlation=0x01\n");
        CHECK(io.all_stderr().find("error: ") == 0u);
        CHECK(io.all_stderr().find("could not be restarted") != std::string::npos);
        CHECK(io.all_stderr().find(kMonitorUnavailablePrefix) == std::string::npos);
        CHECK(!fake_xl::port_state(kPhysical1Idx).open);
        fake_xl::reset();
    }
}
