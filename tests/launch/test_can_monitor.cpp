// SPDX-License-Identifier: MIT
//
// In-process unit tests for standalone CAN monitor primitives:
// - RunCanRecorder accept_untimed = false (Run recording default) vs accept_untimed = true (monitor),
//   CanRingLog isolation from untimed frames, and ring eviction behavior when untimed frames are
//   overwritten.
// - MonitorStop coordination, stdin command handling, text line formatting, error_result JSON, and
//   clean output thread join hooks.

#include "launch_test_util.hpp"
#include "run_can_recorder.hpp"
#include "silkit_test_util.hpp"

#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/launch/command_input.hpp"
#include "vehicle_sil/launch/error_result.hpp"
#include "vehicle_sil/launch/monitor.hpp"
#include "vehicle_sil/runner/detail/can_monitor_session.hpp"

#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::runner;
using vehicle_sil::config::test::check_text;
using vehicle_sil::runner::detail::RunCanRecorder;
namespace sk = SilKit::Services::Can;

sk::CanFrameEvent make_silkit_frame(std::chrono::nanoseconds ts, std::uint32_t id, sk::CanFrameFlagMask flags,
                                    std::uint16_t dlc, const std::vector<std::uint8_t>& payload)
{
    sk::CanFrameEvent ev{};
    ev.timestamp = ts;
    ev.direction = SilKit::Services::TransmitDirection::RX;
    ev.frame.canId = id;
    ev.frame.flags = flags;
    ev.frame.dlc = dlc;
    ev.frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
    return ev;
}

} // namespace

TEST_CASE(can_monitor_checks_for_stop_between_name_retries_and_reports_its_own_budget)
{
    unit::InProcessRegistry registry;
    const ParticipantRuntime holder(ParticipantRuntimeOptions{"Taken", registry.uri});
    runner::detail::CanMonitorSessionOptions options;
    options.participant_name = "Taken";
    options.registry_uri = registry.uri;
    options.can_networks = {"CAN1"};
    runner::detail::CanMonitorSession session;
    int checks = 0;
    CHECK(unit::throws_with<std::runtime_error>([&] { session.start(options, [&] { return ++checks == 2; }); },
                                                "CAN monitor stop requested"));
    CHECK_EQ(checks, 2);
    CHECK(!session.connected());

    options.name_in_use_wait = 60ms;
    CHECK(unit::throws_with<NameInUseError>([&] { session.start(options); }, "name retry budget 60 ms"));
    CHECK(!session.connected());
}

TEST_CASE(can_recorder_accept_untimed_controls_capture_vs_rejection_and_ring_eviction)
{
    const std::vector<std::uint8_t> fd_payload{0xCAu, 0xFEu, 0xBAu, 0xBEu, 0x11u, 0x22u, 0x33u, 0x44u,
                                               0x55u, 0x66u, 0x77u, 0x88u};
    const auto fd_flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide) |
                          static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Fdf) |
                          static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Brs);

    // 1. Default Run recording (accept_untimed = false): negative timestamps are rejected and counted
    //    in untimed_dropped for both CanRingLog and live consumers.
    {
        auto ring_log = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A", "CAN_B"});
        RunCanRecorder rec;
        RunCanRecorder::TapOptions opts{};
        opts.live = true;
        opts.ring_log = ring_log;
        opts.accept_untimed = false;
        rec.initialize_for_test({"CAN_A", "CAN_B"}, opts);
        rec.ring_begins();
        rec.live_begins();

        rec.feed_for_test(0, make_silkit_frame(-1ns, 0x18FEF100u, fd_flags, 9, fd_payload));
        rec.feed_for_test(1, make_silkit_frame(20ms, 0x123u, 0, 2, {0x01u, 0x02u}));

        const auto live = rec.take_live_and_end();
        rec.ring_ends();
        CHECK_EQ(live.frames.size(), std::size_t{1});
        CHECK(!live.frames[0].untimed());
        CHECK(live.frames[0].at == SimTime{20ms});
        CHECK_EQ(live.frames[0].seq, std::uint64_t{1});
        CHECK_EQ(live.untimed_dropped[0], std::uint64_t{1});
        CHECK_EQ(live.untimed_dropped[1], std::uint64_t{0});

        const auto summary = ring_log->summary();
        CHECK_EQ(summary.retention.retained_frames, std::uint64_t{1});
        CHECK_EQ(summary.can_networks.at(0).untimed_dropped, std::uint64_t{1});
        CHECK_EQ(summary.can_networks.at(1).untimed_dropped, std::uint64_t{0});
    }

    // 2. Standalone monitor (accept_untimed = true): negative timestamps are captured in live with
    //    kFlagUntimed, at = SimTime{}, and untimed_dropped = 0.
    {
        RunCanRecorder rec;
        RunCanRecorder::TapOptions opts{};
        opts.live = true;
        opts.accept_untimed = true;
        rec.initialize_for_test({"CAN_A", "CAN_B"}, opts);
        rec.live_begins();

        rec.feed_for_test(0, make_silkit_frame(-1ns, 0x18FEF100u, fd_flags, 9, fd_payload));
        rec.feed_for_test(1, make_silkit_frame(15ms, 0x321u, static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Rtr), 4,
                                               {0xAAu, 0xBBu, 0xCCu, 0xDDu}));

        const auto live = rec.take_live();
        CHECK_EQ(live.frames.size(), std::size_t{2});
        CHECK_EQ(live.untimed_dropped[0], std::uint64_t{0});
        CHECK_EQ(live.untimed_dropped[1], std::uint64_t{0});

        const CapturedCanFrame& u = live.frames[0];
        CHECK(u.untimed());
        CHECK(u.extended());
        CHECK(u.fd());
        CHECK(!u.rtr());
        CHECK(u.at == SimTime{});
        CHECK_EQ(u.id, std::uint32_t{0x18FEF100u});
        CHECK_EQ(u.dlc, std::uint8_t{9});
        CHECK_EQ(u.data_len, std::uint8_t{12});
        CHECK_EQ(u.data[0], std::uint8_t{0xCAu});
        CHECK_EQ(u.data[11], std::uint8_t{0x88u});

        const CapturedCanFrame& t = live.frames[1];
        CHECK(!t.untimed());
        CHECK(t.rtr());
        CHECK(t.at == SimTime{15ms});
        CHECK_EQ(t.data_len, std::uint8_t{0});

        // 3. Ring overflow: evicting untimed frames increments queue_dropped without fabricating
        //    queue_dropped_from = 0ms; evicting a timed frame at 50ms sets queue_dropped_from = 50ms.
        rec.feed_for_test(0, make_silkit_frame(-1ns, 0x100u, 0, 1, {0x01u}));
        rec.feed_for_test(0, make_silkit_frame(50ms, 0x101u, 0, 1, {0x02u}));
        for (std::size_t i = 0; i < RunCanRecorder::kLiveRingCapacity - 1; ++i)
        {
            rec.feed_for_test(0, make_silkit_frame(-1ns, 0x102u, 0, 1, {0x03u}));
        }
        // Exactly 1 untimed frame evicted so far -> queue_dropped[0] == 1, queue_dropped_from[0] == nullopt.
        const auto after_untimed_evict = rec.take_live(0);
        CHECK_EQ(after_untimed_evict.queue_dropped[0], std::uint64_t{1});
        CHECK(!after_untimed_evict.queue_dropped_from[0].has_value());

        // Push 1 more frame to evict the timed 50ms frame -> queue_dropped_from[0] == 50ms (not 0ms!).
        rec.feed_for_test(0, make_silkit_frame(-1ns, 0x103u, 0, 1, {0x04u}));
        const auto after_timed_evict = rec.take_live_and_end();
        CHECK_EQ(after_timed_evict.queue_dropped[0], std::uint64_t{1});
        CHECK(after_timed_evict.queue_dropped_from[0] == std::optional<SimTime>(SimTime{50ms}));
    }

    // 4. Even if accept_untimed = true were combined with a CanRingLog, untimed frames never enter
    //    CanRingLog with a fabricated 0ms timestamp.
    {
        auto ring_log = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A"});
        RunCanRecorder rec;
        RunCanRecorder::TapOptions opts{};
        opts.live = true;
        opts.ring_log = ring_log;
        opts.accept_untimed = true;
        rec.initialize_for_test({"CAN_A"}, opts);
        rec.ring_begins();
        rec.live_begins();

        rec.feed_for_test(0, make_silkit_frame(-1ns, 0x100u, 0, 1, {0x01u}));
        const auto live = rec.take_live_and_end();
        rec.ring_ends();
        CHECK_EQ(live.frames.size(), std::size_t{1});
        CHECK(live.frames[0].untimed());
        const auto summary = ring_log->summary();
        CHECK_EQ(summary.retention.retained_frames, std::uint64_t{0});
        CHECK_EQ(summary.can_networks.at(0).untimed_dropped, std::uint64_t{1});
    }
}

TEST_CASE(monitor_stop_stdin_commands_formatting_and_error_json)
{
    // 1. MonitorStop + handle_monitor_stdin_command.
    {
        auto stop = std::make_shared<MonitorStop>();
        std::vector<std::string> warnings;
        CommandInput input([&](const runner::Command& cmd) {
            handle_monitor_stdin_command(cmd, *stop, [&](std::string_view w) { warnings.emplace_back(w); });
        });
        input.append("not-json\n");
        input.append("{\"command\":\"pause\"}\n");
        input.append("{\"command\":\"stop\",\"command\":\"pause\"}\n");
        input.append("{\"com\\u006dand\":\"stop\",\"command\":\"stop\"}\n");
        input.append("{\"command\":\"stop\",\"id\":1,\"id\":2}\n");
        CHECK(!stop->stop_requested());
        CHECK_EQ(warnings.size(), std::size_t{5});

        std::thread stopper([stop] {
            std::this_thread::sleep_for(5ms);
            stop->request_stop();
        });
        CHECK(stop->wait_for(vehicle_sil::test::scaled_timeout(5s)));
        CHECK(stop->stop_requested());
        CHECK(!stop->signal_interrupted());
        stopper.join();

        MonitorStop sig_stop;
        sig_stop.request_signal_stop();
        CHECK(sig_stop.stop_requested());
        CHECK(sig_stop.signal_interrupted());

        MonitorStop cmd_stop;
        const auto parsed = parse_command(R"({"command":"stop","id":9})");
        CHECK(parsed.has_value());
        handle_monitor_stdin_command(*parsed, cmd_stop);
        CHECK(cmd_stop.stop_requested());
        CHECK(!cmd_stop.signal_interrupted());
    }

    // 2. format_monitor_frame_line text format.
    {
        const std::vector<std::string> nets{"CAN1", "CAN2"};

        CapturedCanFrame untimed{};
        untimed.net_idx = 0;
        untimed.id = 0x003u;
        untimed.flags = CapturedCanFrame::kFlagFd | CapturedCanFrame::kFlagUntimed;
        untimed.dlc = 5;
        untimed.data_len = 5;
        const std::array<std::uint8_t, 5> payload{'C', 'A', 'N', ' ', '1'};
        std::copy(payload.begin(), payload.end(), untimed.data.begin());
        check_text(format_monitor_frame_line(nets, untimed), "-  CAN1  STD FD  0x003  [5]  43414E2031\n");

        CapturedCanFrame timed{};
        timed.at = SimTime{} + std::chrono::microseconds(12'500);
        timed.net_idx = 1;
        timed.id = 0x18FEF100u;
        timed.flags = CapturedCanFrame::kFlagExtended;
        timed.dlc = 2;
        timed.data_len = 2;
        timed.data[0] = 0x0Au;
        timed.data[1] = 0xBCu;
        check_text(format_monitor_frame_line(nets, timed), "12.500  CAN2  EXT  0x18FEF100  [2]  0ABC\n");

        CapturedCanFrame rtr{};
        rtr.at = SimTime{0ms};
        rtr.net_idx = 0;
        rtr.id = 0x321u;
        rtr.flags = CapturedCanFrame::kFlagRtr;
        rtr.dlc = 4;
        rtr.data_len = 4;
        check_text(format_monitor_frame_line(nets, rtr), "0.000  CAN1  STD RTR  0x321  [4]\n");
    }

    // 3. CommandKind::Monitor usage & internal error JSON.
    {
        const std::string usage = format_usage_json(
            CommandKind::Monitor, "", {config::Finding{config::Severity::Error, "usage", "bad --registry", 0, "", ""}});
        CHECK(usage.find("\"result\": \"usage\"") != std::string::npos);
        CHECK(usage.find("\"bad --registry\"") != std::string::npos);

        const std::string internal = format_internal_error_json(CommandKind::Monitor, "", "boom");
        CHECK(internal.find("\"result\": \"setup_failed\"") != std::string::npos);
        CHECK(internal.find("\"boom\"") != std::string::npos);
    }

    // 4. validate_monitor_request rejects blank network/name and accepts clean loopback inputs.
    {
        MonitorRequest ok;
        ok.registry_uri = "silkit://127.0.0.1:8500";
        ok.mutable_can_networks() = {"CAN1"};
        CHECK(!validate_monitor_request(ok).has_value());

        MonitorRequest blank_net = ok;
        blank_net.mutable_can_networks() = {"   "};
        CHECK(validate_monitor_request(blank_net).has_value());

        MonitorRequest blank_name = ok;
        blank_name.participant_name = " \t ";
        CHECK(validate_monitor_request(blank_name).has_value());

        bool joined = false;
        MonitorHostOptions host;
        host.output_joined = &joined;
        CHECK_EQ(run_monitor(blank_net, {}, std::move(host)), 4);
        CHECK(joined);

        // Loopback shorthand normalization (127.0.0.1:<port>, localhost:<port>, [::1]:<port>, :<port>)
        check_text(normalize_loopback_registry_uri("127.0.0.1:8500"), "silkit://127.0.0.1:8500");
        check_text(normalize_loopback_registry_uri("localhost:8500"), "silkit://localhost:8500");
        check_text(normalize_loopback_registry_uri("LOCALHOST.:18500"), "silkit://LOCALHOST.:18500");
        check_text(normalize_loopback_registry_uri("[::1]:8500"), "silkit://[::1]:8500");
        check_text(normalize_loopback_registry_uri(":8500"), "silkit://127.0.0.1:8500");
        check_text(normalize_loopback_registry_uri("silkit://127.0.0.1:8500"), "silkit://127.0.0.1:8500");

        for (const char* valid_shorthand : {"127.0.0.1:8500", "localhost:8500", "[::1]:8500", ":8500"})
        {
            MonitorRequest mreq = ok;
            mreq.registry_uri = valid_shorthand;
            CHECK(!validate_monitor_request(mreq).has_value());
        }

        // Strict SSRF, scheme, path, query, fragment, userinfo, port, and control-char rejections
        for (const char* rejected : {"0.0.0.0:8500",
                                     "silkit://0.0.0.0:8500",
                                     "[::]:8500",
                                     "silkit://[::]:8500",
                                     "192.168.1.10:8500",
                                     "10.0.0.1:8500",
                                     "example.com:8500",
                                     "http://127.0.0.1:8500",
                                     "tcp://localhost:8500",
                                     "127.0.0.1:8500/path",
                                     ":8500/path",
                                     "localhost:8500?x=1",
                                     "[::1]:8500#frag",
                                     "user@127.0.0.1:8500",
                                     "silkit://user@127.0.0.1:8500",
                                     "user:pass@localhost:8500",
                                     ":0",
                                     ":65536",
                                     ":08500",
                                     ":",
                                     "::1:8500",
                                     "[::1%lo]:8500",
                                     "127.1:8500",
                                     "0177.0.0.1:8500",
                                     "0x7f.0.0.1:8500",
                                     ":8500\n",
                                     " :8500",
                                     ""})
        {
            MonitorRequest bad = ok;
            bad.registry_uri = rejected;
            CHECK(validate_monitor_request(bad).has_value());
        }
    }
}

TEST_CASE(monitor_event_stream_stall_unblocks_writer_and_joins_cleanly)
{
    auto stop = std::make_shared<MonitorStop>();
    auto shutting_down = std::make_shared<std::atomic<bool>>(false);

    struct PipeBlocker
    {
        std::mutex mutex;
        std::condition_variable cv;
        bool cancelled = false;
        int cancel_calls = 0;
        bool write_started = false;
    };
    auto blocker = std::make_shared<PipeBlocker>();

    std::mutex err_mutex;
    std::vector<std::string> errors;

    MonitorHostOptions host;
    host.event_stream_options.stall_timeout = 80ms;
    host.out = [blocker](std::string_view) -> EventWrite {
        std::unique_lock lock(blocker->mutex);
        blocker->write_started = true;
        blocker->cv.notify_all();
        blocker->cv.wait(lock, [&] { return blocker->cancelled; });
        return EventWrite{0, true, "cancelled"};
    };
    host.cancel_write = [blocker]() {
        {
            const std::lock_guard lock(blocker->mutex);
            blocker->cancelled = true;
            ++blocker->cancel_calls;
        }
        blocker->cv.notify_all();
    };
    host.err = [&](std::string_view line) {
        const std::lock_guard lock(err_mutex);
        errors.emplace_back(line);
    };

    auto stream = launch::detail::make_monitor_event_stream(host, stop, shutting_down);
    stream->hello(1234, "", {"monitor", "--json"}, "inst-stall");
    stream->can_status("recording", {"CAN1"});

    CHECK(stop->wait_for(vehicle_sil::test::scaled_timeout(5s)));
    const auto shutdown_start = std::chrono::steady_clock::now();
    const bool joined = launch::detail::shutdown_monitor_event_stream(*stream, 100ms, shutting_down, host.cancel_write);
    const auto shutdown_elapsed =
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - shutdown_start);
    stream.reset();

    CHECK(joined);
    CHECK(shutdown_elapsed < vehicle_sil::test::scaled_timeout(2000ms));
    {
        const std::lock_guard lock(blocker->mutex);
        CHECK(blocker->write_started);
        CHECK(blocker->cancel_calls >= 1);
    }
    {
        const std::lock_guard lock(err_mutex);
        CHECK_EQ(errors.size(), std::size_t{1});
        CHECK(errors[0].find("cannot write the events") != std::string::npos);
    }
}

TEST_CASE(monitor_text_writer_blocking_stderr_on_epipe_and_main_err_isolation)
{
    // 1. EPIPE on stdout + blocking worker err_cb: finish() must bound its wait and return false
    //    (detaching the blocked worker) instead of deadlocking forever in worker_.join().
    {
        auto stop = std::make_shared<MonitorStop>();
        struct ErrLatch
        {
            std::mutex mutex;
            std::condition_variable cv;
            bool entered = false;
            bool release = false;
            bool exited = false;
        };
        auto latch = std::make_shared<ErrLatch>();

        launch::detail::MonitorTextWriter writer(
            [](std::string_view) -> EventWrite { return EventWrite{0, true, "broken pipe"}; },
            [latch](std::string_view) {
                std::unique_lock lock(latch->mutex);
                latch->entered = true;
                latch->cv.notify_all();
                latch->cv.wait(lock, [&] { return latch->release; });
                latch->exited = true;
                latch->cv.notify_all();
            },
            {}, stop);

        writer.enqueue("-  CAN1  STD  0x123  [1]  AA\n");
        CHECK(stop->wait_for(vehicle_sil::test::scaled_timeout(5s)));
        {
            std::unique_lock lock(latch->mutex);
            CHECK(latch->cv.wait_for(lock, vehicle_sil::test::scaled_timeout(5s), [&] { return latch->entered; }));
        }

        const auto finish_start = std::chrono::steady_clock::now();
        const bool joined = writer.finish(50ms, {});
        const auto finish_elapsed =
            std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - finish_start);
        CHECK(!joined);
        CHECK(finish_elapsed < vehicle_sil::test::scaled_timeout(2000ms));

        // Release the detached worker before returning so TSan sees zero lingering threads at exit.
        {
            const std::lock_guard lock(latch->mutex);
            latch->release = true;
        }
        latch->cv.notify_all();
        {
            std::unique_lock lock(latch->mutex);
            CHECK(latch->cv.wait_for(lock, vehicle_sil::test::scaled_timeout(5s), [&] { return latch->exited; }));
        }
    }

    // 2. Main-thread error reporting uses host.main_err (bounded) rather than worker host.err.
    {
        MonitorRequest bad;
        bad.registry_uri = "silkit://127.0.0.1:8500";
        bad.mutable_can_networks() = {"   "};

        std::vector<std::string> main_errors;
        bool worker_err_called = false;
        MonitorHostOptions host;
        host.err = [&](std::string_view) { worker_err_called = true; };
        host.main_err = [&](std::string_view line) { main_errors.emplace_back(line); };
        CHECK_EQ(run_monitor(bad, {}, std::move(host)), 4);
        CHECK(!worker_err_called);
        CHECK_EQ(main_errors.size(), std::size_t{1});
        CHECK(main_errors[0].find("--network must not be empty") != std::string::npos);
    }
}
