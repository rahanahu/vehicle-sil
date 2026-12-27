// SPDX-License-Identifier: MIT
//
// Fast-clock wiring tests for RunWatch and RunOutput: verifies that RunWatch::watch()
// routes RunOutput::outside_lost(), StandStill::look()/stopping() -> RunOutput::say(),
// and that RunOutput::outside_shared() clears its foreign-bridge timer when sharing
// ends within the grace period.
#include "run_support.hpp"
#include "launch_test_util.hpp"
#include "silkit_test_util.hpp"

#include "participant_runtime_probe.hpp"
#include "time_commands_internal.hpp"
#include "run_can_recorder.hpp"
#include "run_control.hpp"
#include "run_faults.hpp"
#include "run_notes.hpp"
#include "run_output.hpp"
#include "run_participants.hpp"
#include "run_recorder.hpp"
#include "run_scenario.hpp"
#include "run_start.hpp"
#include "run_watch.hpp"
#include "runner_impl.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/runner/run_plan.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <stdexcept>
#include <string>
#include <thread>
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
#include "process_test_hooks.hpp"
#include <cerrno>
#include <csignal>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::config;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::runner::detail;

CheckReport single_member_check(bool with_bridge)
{
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    ParticipantConfig member;
    member.name = "Member";
    member.manual = true;
    member.describe = false;
    check.config->participants.push_back(member);
    check.participants.emplace_back();
    if (with_bridge)
    {
        NetworkConfig net;
        net.name = "CAN";
        net.kind = NetworkKind::Can;
        check.config->networks.push_back(net);
        check.outside = {NetworkOutside{
            "CAN", "vehicle_sil_vector_xl_bridge", "/t/xl", "virtual:1", "bridge.CAN", std::nullopt}};
    }
    return check;
}

} // namespace

TEST_CASE(run_watch_orders_accepted_stop_against_final_sync_before_shutdown)
{
    using vehicle_sil::detail::StartProbePoint;
    using vehicle_sil::test::scaled_timeout;
    enum class Path { Manual, Natural, ThrowOnDetach, ThrowOnName };
    for (const Path path : {Path::Manual, Path::Natural, Path::ThrowOnDetach, Path::ThrowOnName})
    {
        const bool stop_first = path != Path::Natural;
        // Hold the controller's I/O thread after F in the natural-first case. RunWatch must
        // see the Stop while Shutdown is still pending, not just after wait returns Shutdown.
        std::promise<void> synced;
        std::promise<void> observed;
        auto observation = observed.get_future();
        const vehicle_sil::detail::StartProbe probe = [&](StartProbePoint point) {
            if (point == StartProbePoint::AfterStopSync)
            {
                synced.set_value();
                if (!stop_first)
                {
                    observation.wait_for(scaled_timeout(30s));
                }
            }
        };
        vehicle_sil::detail::set_start_probe(&probe);
        struct ResetProbe
        {
            ~ResetProbe() { vehicle_sil::detail::set_start_probe(nullptr); }
        } const reset;

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms};
        options.stop_at = 50ms;
        options.autonomous_participants = true;
        SimulationController controller(options);
        auto p = vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
        p.lifecycle_mode = LifecycleMode::Autonomous;
        p.wait_for_controller_ready = options.participant_name;
        std::atomic<bool> held{false};
        ParticipantRuntime peer(p);
        peer.set_step_handler([](SimTime, SimDuration) {});
        peer.set_step_hold([&](SimTime now, SimDuration) {
            held = now == SimTime{} + 50ms;
            return held.load();
        });

        const CheckReport check = single_member_check(false);
        RunPlan plan = plan_run(check, nullptr, ".", RunChoices{});
        plan.autonomous_batch_start = true;
        plan.stop_at_ms = 50;
        plan.timeout = scaled_timeout(10s);
        RunObservers observers;
        StopRequests stops;
        RunControls::Observers events;
        auto release_final_step = [&] {
            peer.release_step();
            CHECK(synced.get_future().wait_for(scaled_timeout(30s)) == std::future_status::ready);
        };
        events.on_command = [&](const Command& cmd, std::string_view) {
            // As soon as the client sees acceptance it can release the ECU, even before
            // the command handler returns and the watcher runs.
            if (stop_first && cmd.accepted)
            {
                release_final_step();
            }
        };
        RunControls controls(stops, false, std::move(events), false);
        controls.set_time_lock({});
        attach_controller(controls.time(), controller, 10, std::nullopt);
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({}, {});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
        bool first_poll = true;
        RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim,
                       outcome, [&] {
                           if (first_poll)
                           {
                               first_poll = false;
                               observed.set_value();
                           }
                           return std::chrono::steady_clock::now();
                       });
        vehicle_sil::unit::start_together(controller, {&peer}, scaled_timeout(30s));
        CHECK(vehicle_sil::unit::eventually([&] {
            return held && controller.runtime().now() == SimTime{} + 50ms;
        }, 30s));
        if (!stop_first)
        {
            release_final_step();
        }
        CHECK(controls.time().apply(Command::make("stop"), "stdin", [&] {
            stops.request(stop_source::kStopCommand);
        }).accepted);
        // If F did claim the stop despite acceptance, let Shutdown overtake the first poll.
        if (stop_first && controller.runtime().stop_requested())
        {
            CHECK(controller.wait_until_finished(scaled_timeout(10s)).has_value());
        }
        if (path == Path::ThrowOnName || path == Path::ThrowOnDetach)
        {
            if (path == Path::ThrowOnName)
            {
                observers.interrupt_name = []() -> std::string { throw std::runtime_error("stop name"); };
            }
            controls.time().set_on_detach([](const auto&) { throw std::runtime_error("last snapshot"); });
            bool caught = false;
            try
            {
                static_cast<void>(watch.watch(controller));
            }
            catch (const std::runtime_error& e)
            {
                caught = std::string_view(e.what()) == (path == Path::ThrowOnName ? "stop name" : "last snapshot");
            }
            CHECK(caught);
            CHECK(controller.runtime().stop_requested());
            CHECK(controller.wait_until_finished(scaled_timeout(10s)) == SilKit::Services::Orchestration::ParticipantState::Shutdown);
            peer.stop("done");
            continue;
        }
        const auto watched = watch.watch(controller);
        static_cast<void>(watch.settle(controller, watched));
        peer.stop("done");
        CHECK(!first_poll);
        CHECK(watched.result.end == (stop_first ? WatchEnd::Interrupted : WatchEnd::Ended));
        CHECK(controller.wall_time_to_stop_at().has_value() == !stop_first);
        CHECK(outcome.end.simulation == (stop_first ? SimulationEnd::Interrupted : SimulationEnd::ReachedStopAt));
        CHECK(end_reason(outcome) == (stop_first ? EndReason::Stopped : EndReason::Completed));
    }
}

TEST_CASE(run_output_transfers_reader_exceptions_to_the_watch_or_final_drain)
{
    const CheckReport check = single_member_check(false);
    const RunPlan plan = plan_run(check, nullptr, ".", RunChoices{});
    StopRequests stops;
    RunControls controls(stops, false);
    RunObservers observers;
    observers.write_line = [](std::string_view line) { throw std::runtime_error(std::string(line)); };
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);

    // Process::on_line must return normally, even if more than one line fails.
    std::async(std::launch::async, [&] {
        output.on_line(0, "first");
        output.on_line(0, "second");
    }).get();
    bool caught = false;
    try
    {
        output.poll_output(std::chrono::steady_clock::now());
    }
    catch (const std::runtime_error& e)
    {
        caught = std::string_view(e.what()) == "[Member] first";
    }
    CHECK(caught);
    output.poll_output(std::chrono::steady_clock::now());
    output.on_line(0, "last");
    std::exception_ptr error;
    participants.end_children(false, 0, error);
    CHECK(error);
    try
    {
        std::rethrow_exception(error);
    }
    catch (const std::runtime_error& e)
    {
        CHECK(std::string_view(e.what()) == "[Member] last");
    }
}

TEST_CASE(run_watch_aborts_when_bridge_bus_off_reaches_outside_lost_after)
{
    const CheckReport check = single_member_check(/*with_bridge=*/true);
    RunChoices choices;
    RunLimits limits;
    limits.poll = 5ms;
    limits.outside_lost_after = 20ms;
    const RunPlan plan = plan_run(check, nullptr, ".", choices, limits);
    CHECK_EQ(plan.config().participants.size(), std::size_t{2});
    CHECK(plan.members[1].outside.has_value());

    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/false);
    controls.set_time_lock({});
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);

    // Feed a bridge bus_off link line right before watch() begins. RunOutput::on_line stamps
    // steady_clock::now(), so advancing RunWatch's clock by +1s past steady_clock::now() makes
    // out_.outside_lost(now) trip immediately on the first poll without any wall-clock wait.
    output.on_line(1, "[bridge] link bus=bus-off");
    auto fast_now = [] { return std::chrono::steady_clock::now() + 1s; };
    RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim,
                   outcome, fast_now);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = false};
    SimulationController controller(options);
    auto peer = std::make_unique<ParticipantRuntime>(
        vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer->set_step_handler([](SimTime, SimDuration) {});
    vehicle_sil::unit::start_together(controller, {peer.get()}, 30s);

    // Safety guard: if RunWatch fails to abort via out_.outside_lost(), stop the run so the test
    // fails cleanly instead of hanging.
    std::atomic<bool> done{false};
    std::mutex guard_mu;
    std::condition_variable guard_cv;
    std::thread safety([&] {
        std::unique_lock lock(guard_mu);
        if (!guard_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(5s), [&] { return done.load(); }))
        {
            stops.request(stop_source::kEndOfInput);
            controls.publish();
        }
    });

    const RunWatch::Watched watched = watch.watch(controller);
    {
        const std::lock_guard lock(guard_mu);
        done.store(true);
    }
    guard_cv.notify_all();
    safety.join();
    peer->stop("test done");

    CHECK(watched.result.end == WatchEnd::Failed);
    CHECK(!watched.for_scenario);
    CHECK(outcome.end.failed_participant == "bridge.CAN");
    CHECK_EQ(outcome.outside.size(), std::size_t{1});
    CHECK(outcome.outside[0].link.lost.rfind("bus off for ", 0) == 0);
}

TEST_CASE(run_watch_emits_stand_still_and_recovery_lines_via_run_output)
{
    const CheckReport check = single_member_check(/*with_bridge=*/false);
    RunChoices choices;
    RunLimits limits;
    limits.poll = 5ms;
    const RunPlan plan = plan_run(check, nullptr, ".", choices, limits);

    std::mutex line_mu;
    std::condition_variable line_cv;
    std::vector<std::string> lines;
    bool saw_stand_still = false;
    bool saw_recovery = false;

    RunObservers observers;
    observers.write_line = [&](std::string_view line) {
        {
            const std::lock_guard lock(line_mu);
            lines.emplace_back(line);
            if (line.find("virtual time has not advanced for 10 s") != std::string_view::npos)
            {
                saw_stand_still = true;
            }
            if (line.find("virtual time advances again") != std::string_view::npos)
            {
                saw_recovery = true;
            }
        }
        line_cv.notify_all();
    };

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/false);
    controls.set_time_lock({});
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);

    const auto base = std::chrono::steady_clock::now();
    std::atomic<int> poll_count{0};
    std::atomic<std::int64_t> offset_sec{0};
    auto clean_now = [&]() {
        // After the initial look records last_ms_ at base, jump +10s so StandStill::look() emits
        // its 10 s notice through RunOutput::say() without waiting 10 real seconds.
        if (poll_count.fetch_add(1) >= 1)
        {
            std::int64_t expected = 0;
            offset_sec.compare_exchange_strong(expected, 10);
        }
        return base + std::chrono::seconds(offset_sec.load());
    };

    RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim,
                   outcome, clean_now);

    // Start paused with blocking disarmed so start_together() never deadlocks in step 0; arm
    // blocking once started, then resume so Member blocks at its next step (virtual time stands
    // still while not paused) until StandStill's line is observed, then release so time advances
    // and StandStill emits the "virtual time advances again" line.
    std::mutex step_mu;
    std::condition_variable step_cv;
    bool in_step = false;
    std::atomic<bool> arm_block{false};
    std::atomic<bool> release_step{false};

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    options.stop_at = 30ms;
    SimulationController controller(options);
    auto peer = std::make_unique<ParticipantRuntime>(
        vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer->set_step_handler([&](SimTime, SimDuration) {
        if (!arm_block.load(std::memory_order_acquire) || release_step.load(std::memory_order_acquire))
        {
            return;
        }
        std::unique_lock lock(step_mu);
        if (!release_step.load(std::memory_order_relaxed))
        {
            in_step = true;
            step_cv.notify_all();
            step_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(5s),
                             [&] { return release_step.load(std::memory_order_relaxed); });
        }
    });
    vehicle_sil::unit::start_together(controller, {peer.get()}, vehicle_sil::test::scaled_timeout(30s));
    arm_block.store(true, std::memory_order_release);
    controller.resume();

    {
        std::unique_lock lock(step_mu);
        CHECK(step_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(5s), [&] { return in_step; }));
    }

    RunWatch::Watched watched;
    std::thread watcher([&] { watched = watch.watch(controller); });

    bool got_stand_still = false;
    {
        std::unique_lock lock(line_mu);
        got_stand_still = line_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(3s), [&] { return saw_stand_still; });
    }
    {
        const std::lock_guard lock(step_mu);
        release_step.store(true, std::memory_order_release);
    }
    step_cv.notify_all();

    bool got_recovery = false;
    if (got_stand_still)
    {
        std::unique_lock lock(line_mu);
        got_recovery = line_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(3s), [&] { return saw_recovery; });
    }
    else
    {
        stops.request(stop_source::kEndOfInput);
        controls.publish();
    }

    watcher.join();
    peer->stop("test done");

    CHECK(got_stand_still);
    CHECK(got_recovery);
    CHECK(watched.result.end == WatchEnd::Ended);
}

TEST_CASE(run_output_outside_shared_clears_foreign_timer_when_sharing_ends_within_grace)
{
    const CheckReport check = single_member_check(/*with_bridge=*/true);
    RunChoices choices;
    choices.strict = true;
    const RunPlan plan = plan_run(check, nullptr, ".", choices);

    std::vector<std::string> lines;
    RunObservers observers;
    observers.write_line = [&](std::string_view line) { lines.emplace_back(line); };
    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/false);
    controls.set_time_lock({});
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutput output(ctx);

    const std::vector<OutsideOwn> own = {
        OutsideOwn{false, 0},
        OutsideOwn{true, 1001},
    };
    const auto t0 = std::chrono::steady_clock::now();

    // 1. Foreign bridge (PID 9999) shares virtual:1 at t0: warning emitted, not stopped yet (< 3s).
    output.on_line(1, "[bridge] link device=virtual:1 marked=1 shared=1 peers=9999");
    CHECK(!output.outside_shared(t0, own, 3000ms).has_value());
    CHECK(!output.outside_shared(t0 + 2000ms, own, 3000ms).has_value());
    bool saw_warning = false;
    for (const std::string& line : lines)
    {
        if (line.find("also used by") != std::string::npos)
        {
            saw_warning = true;
        }
    }
    CHECK(saw_warning);

    // 2. Foreign bridge leaves within the 3 s grace window: outside_shared() MUST clear the timer,
    //    so subsequent polls long after t0 + 3 s do NOT stop the run.
    output.on_line(1, "[bridge] link device=virtual:1 marked=1 shared=0");
    CHECK(!output.outside_shared(t0 + 2500ms, own, 3000ms).has_value());
    CHECK(!output.outside_shared(t0 + 10000ms, own, 3000ms).has_value());
    CHECK(output.take_link(1, t0 + 10000ms).shared_stop == OutsideLink::SharedStop::None);

    // 3. Re-sharing starts a fresh 3 s timer: 2 s later still allowed, 3 s later stops with AfterDelay.
    output.on_line(1, "[bridge] link device=virtual:1 marked=1 shared=1 peers=9999");
    CHECK(!output.outside_shared(t0 + 11000ms, own, 3000ms).has_value());
    CHECK(!output.outside_shared(t0 + 13000ms, own, 3000ms).has_value());
    CHECK(output.outside_shared(t0 + 14000ms, own, 3000ms) == std::optional<std::size_t>{1});
    CHECK(output.take_link(1, t0 + 14000ms).shared_stop == OutsideLink::SharedStop::AfterDelay);
}

TEST_CASE(run_output_outside_shared_handles_unreported_bridge_by_resolved_device_at_start_and_runtime)
{
    const auto make_two_bridge_check = [](std::string resolved_a, std::string resolved_b) {
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        ParticipantConfig member;
        member.name = "Talker";
        member.manual = false;
        member.describe = false;
        check.config->participants.push_back(member);
        check.participants.emplace_back();
        for (const char* name : {"CAN_A", "CAN_B"})
        {
            NetworkConfig net;
            net.name = name;
            net.kind = NetworkKind::Can;
            check.config->networks.push_back(net);
        }
        NetworkOutside out_a{"CAN_A", "vehicle_sil_vector_xl_bridge", "/t/xl", "virtual:1", "bridge.CAN_A",
                             std::nullopt, std::move(resolved_a)};
        NetworkOutside out_b{"CAN_B", "vehicle_sil_vector_xl_bridge", "/t/xl", "virtual:3", "bridge.CAN_B",
                             std::nullopt, std::move(resolved_b)};
        check.outside = {std::move(out_a), std::move(out_b)};
        return check;
    };

    const std::vector<OutsideOwn> own = {
        OutsideOwn{false, 0},
        OutsideOwn{true, 1001},
        OutsideOwn{true, 1002},
    };
    const auto t0 = std::chrono::steady_clock::now();

    // 1. A shared (PID-less Windows report) + distinct-device B unreported:
    //    startup strict gate (0ms) rejects BEFORE ECU starts with outside-device-shared error.
    {
        const CheckReport check = make_two_bridge_check("xl-virtual-1-0", "xl-virtual-1-1");
        RunChoices choices;
        choices.strict = true;
        const RunPlan plan = plan_run(check, nullptr, ".", choices);
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutput output(ctx);
        RunOutcome outcome = planned_outcome(plan);

        output.on_line(1, "[bridge] link bus=active device=fc73be5dedc49053 marked=1 shared=1");
        // Bridge 2 (CAN_B) is alive in `own`, has not emitted its link line yet.
        CHECK(output.outside_shared(t0, own, 0ms) == std::optional<std::size_t>{1});
        const OutsideLink link_a = output.take_link(1, t0);
        CHECK(link_a.shared_stop == OutsideLink::SharedStop::AtStart);

        outcome.end.simulation = SimulationEnd::NotStarted;
        outcome.participants[0].ending = Ending::NotStarted; // ECU never started
        outcome.outside[0].link = link_a;
        const std::vector<Finding> findings = assess_run(outcome);
        CHECK(findings.size() == 1u);
        if (!findings.empty())
        {
            CHECK(findings[0].severity == Severity::Error);
            CHECK(findings[0].code == "outside-device-shared");
            CHECK(findings[0].network == "CAN_A");
        }
        CHECK(outcome.participants[0].ending == Ending::NotStarted);
    }

    // 2. Same condition with A NOT shared (shared=0) -> normal startup allowed.
    {
        const CheckReport check = make_two_bridge_check("xl-virtual-1-0", "xl-virtual-1-1");
        RunChoices choices;
        choices.strict = true;
        const RunPlan plan = plan_run(check, nullptr, ".", choices);
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutput output(ctx);

        output.on_line(1, "[bridge] link bus=active device=fc73be5dedc49053 marked=1 shared=0");
        CHECK(!output.outside_shared(t0, own, 0ms).has_value());
        CHECK(output.take_link(1, t0).shared_stop == OutsideLink::SharedStop::None);
    }

    // 3. Adjacent runtime path (3 s grace window): A becomes shared while distinct-device B is
    //    unreported; timer starts at t0, stays continuous when B later reports a distinct device,
    //    and trips at t0 + 3000ms with SharedStop::AfterDelay.
    {
        const CheckReport check = make_two_bridge_check("xl-virtual-1-0", "xl-virtual-1-1");
        RunChoices choices;
        choices.strict = true;
        const RunPlan plan = plan_run(check, nullptr, ".", choices);
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutput output(ctx);

        output.on_line(1, "[bridge] link bus=active device=fc73be5dedc49053 marked=1 shared=1");
        CHECK(!output.outside_shared(t0, own, 3000ms).has_value());
        // Follow one step beyond the transition: B delivers its distinct-device link line at t0 + 1s.
        output.on_line(2, "[bridge] link bus=active device=fc73bd5dedc48ea0 marked=1 shared=0");
        CHECK(!output.outside_shared(t0 + 2999ms, own, 3000ms).has_value());
        CHECK(output.outside_shared(t0 + 3000ms, own, 3000ms) == std::optional<std::size_t>{1});
        CHECK(output.take_link(1, t0 + 3000ms).shared_stop == OutsideLink::SharedStop::AfterDelay);
    }

    // 4. Same-device own-run unreported bridge AND unresolved bridge -> NOT falsely rejected!
    for (const auto& [dev_a, dev_b] : std::vector<std::pair<std::string, std::string>>{
             {"xl-virtual-1-0", "xl-virtual-1-0"},
             {"xl-virtual-1-0", ""},
             {"xl-virtual-1-0", "xl-virtual-unknown"},
             {"", "xl-virtual-1-1"},
             {"", ""},
         })
    {
        const CheckReport check = make_two_bridge_check(dev_a, dev_b);
        RunChoices choices;
        choices.strict = true;
        const RunPlan plan = plan_run(check, nullptr, ".", choices);
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutput output(ctx);

        output.on_line(1, "[bridge] link bus=active device=fc73be5dedc49053 marked=1 shared=1");
        CHECK(!output.outside_shared(t0, own, 0ms).has_value());
        CHECK(!output.outside_shared(t0 + 5000ms, own, 3000ms).has_value());
        CHECK(output.take_link(1, t0 + 5000ms).shared_stop == OutsideLink::SharedStop::None);
    }
}

TEST_CASE(find_unconfirmed_shutdown_exit_prefers_error_and_respects_interrupt_and_deadline)
{
    namespace orch = SilKit::Services::Orchestration;

    const auto exited_zero = [](std::string name) {
        ParticipantRun p;
        p.name = std::move(name);
        p.enabled = true;
        p.required = true;
        p.manual = false;
        p.ending = Ending::Exited;
        p.exit = process::ExitStatus{.code = 0, .signal = std::nullopt};
        return p;
    };
    const auto status_of = [](std::optional<orch::ParticipantState> state) { return PeerStatus{state}; };
    const auto t0 = std::chrono::steady_clock::now();

    // Helper: run find_unconfirmed_shutdown_exit() with cut_short = true (extra interrupt already
    // arrived during end_children: 0 wait_for_peer calls allowed, refresh still runs for non-terminal).
    const auto run_cut_short = [&](const std::vector<ParticipantRun>& participants,
                                   const std::map<std::string, PeerStatus>& states, int& refreshes, int& waits) {
        refreshes = 0;
        waits = 0;
        UnconfirmedShutdownCheck ops;
        ops.peer_status = [&](const std::string& name) {
            const auto it = states.find(name);
            return it == states.end() ? PeerStatus{} : it->second;
        };
        ops.refresh_peer_statuses = [&] { ++refreshes; };
        ops.wait_for_peer = [&](const std::string&, const std::function<bool(const PeerStatus&)>&,
                                std::chrono::milliseconds) {
            ++waits;
            return false;
        };
        ops.cut_short = [] { return true; };
        ops.now = [t0] { return t0; };
        return find_unconfirmed_shutdown_exit(participants, t0 + 5s, ops);
    };

    const std::vector<ParticipantRun> ab = {exited_zero("A"), exited_zero("B")};
    int refreshes = 0;
    int waits = 0;

    // 1. A=Shutdown, B=Error -> B (Error), 0 refreshes, 0 waits.
    {
        const auto res = run_cut_short(
            ab, {{"A", status_of(orch::ParticipantState::Shutdown)}, {"B", status_of(orch::ParticipantState::Error)}},
            refreshes, waits);
        CHECK(res.has_value());
        CHECK(res->name == "B");
        CHECK(res->status.state == std::optional(orch::ParticipantState::Error));
        CHECK_EQ(refreshes, 0);
        CHECK_EQ(waits, 0);
    }

    // 2. A=unknown, B=Error -> B (Error wins over earlier unconfirmed A); 0 waits under extra interrupt.
    {
        const auto res = run_cut_short(
            ab, {{"A", status_of(std::nullopt)}, {"B", status_of(orch::ParticipantState::Error)}}, refreshes, waits);
        CHECK(res.has_value());
        CHECK(res->name == "B");
        CHECK(res->status.state == std::optional(orch::ParticipantState::Error));
        CHECK_EQ(refreshes, 1);
        CHECK_EQ(waits, 0);
    }

    // 3. A=Running, B=Error -> B (Error wins over earlier Running A).
    {
        const auto res = run_cut_short(
            ab, {{"A", status_of(orch::ParticipantState::Running)}, {"B", status_of(orch::ParticipantState::Error)}},
            refreshes, waits);
        CHECK(res.has_value());
        CHECK(res->name == "B");
        CHECK(res->status.state == std::optional(orch::ParticipantState::Error));
        CHECK_EQ(refreshes, 1);
        CHECK_EQ(waits, 0);
    }

    // 4. A=Shutdown, B=unknown -> B (unknown); A=Shutdown, B=Running -> B (Running).
    {
        const auto res = run_cut_short(
            ab, {{"A", status_of(orch::ParticipantState::Shutdown)}, {"B", status_of(std::nullopt)}}, refreshes, waits);
        CHECK(res.has_value());
        CHECK(res->name == "B");
        CHECK(!res->status.state.has_value());
        CHECK_EQ(refreshes, 1);
        CHECK_EQ(waits, 0);
    }
    {
        const auto res = run_cut_short(
            ab, {{"A", status_of(orch::ParticipantState::Shutdown)}, {"B", status_of(orch::ParticipantState::Running)}},
            refreshes, waits);
        CHECK(res.has_value());
        CHECK(res->name == "B");
        CHECK(res->status.state == std::optional(orch::ParticipantState::Running));
        CHECK_EQ(refreshes, 1);
        CHECK_EQ(waits, 0);
    }

    // 5. A=unknown, B=unknown -> A (first unconfirmed candidate preserved with its state);
    //    A=Running, B=unknown -> A (Running).
    {
        const auto res =
            run_cut_short(ab, {{"A", status_of(std::nullopt)}, {"B", status_of(std::nullopt)}}, refreshes, waits);
        CHECK(res.has_value());
        CHECK(res->name == "A");
        CHECK(!res->status.state.has_value());
        CHECK_EQ(refreshes, 2);
        CHECK_EQ(waits, 0);
    }
    {
        const auto res = run_cut_short(
            ab, {{"A", status_of(orch::ParticipantState::Running)}, {"B", status_of(std::nullopt)}}, refreshes, waits);
        CHECK(res.has_value());
        CHECK(res->name == "A");
        CHECK(res->status.state == std::optional(orch::ParticipantState::Running));
        CHECK_EQ(refreshes, 2);
        CHECK_EQ(waits, 0);
    }

    // 6. A=Shutdown, B=Shutdown -> none.
    {
        const auto res = run_cut_short(
            ab, {{"A", status_of(orch::ParticipantState::Shutdown)}, {"B", status_of(orch::ParticipantState::Shutdown)}},
            refreshes, waits);
        CHECK(!res.has_value());
        CHECK_EQ(refreshes, 0);
        CHECK_EQ(waits, 0);
    }

    // 7. Live deadline (no extra interrupt): waits in <= 50 ms slices only while !cut_short && now < stop_deadline.
    {
        auto fake_now = t0;
        const auto deadline = t0 + 120ms;
        std::vector<std::chrono::milliseconds> wait_slices;
        UnconfirmedShutdownCheck ops;
        ops.peer_status = [&](const std::string&) { return status_of(orch::ParticipantState::Running); };
        ops.refresh_peer_statuses = [] {};
        ops.wait_for_peer = [&](const std::string&, const std::function<bool(const PeerStatus&)>&,
                                std::chrono::milliseconds timeout) {
            wait_slices.push_back(timeout);
            fake_now += timeout;
            return false;
        };
        ops.cut_short = [] { return false; };
        ops.now = [&] { return fake_now; };

        const auto res = find_unconfirmed_shutdown_exit({exited_zero("A")}, deadline, ops);
        CHECK(res.has_value());
        CHECK(res->name == "A");
        CHECK(res->status.state == std::optional(orch::ParticipantState::Running));
        CHECK(wait_slices == std::vector<std::chrono::milliseconds>({50ms, 50ms, 20ms}));
    }

    // 8. Live deadline cut short mid-wait, and live wait succeeding into Shutdown (A) before Error (B).
    {
        auto fake_now = t0;
        const auto deadline = t0 + 500ms;
        bool interrupt_arrived = false;
        int wait_calls = 0;
        UnconfirmedShutdownCheck ops;
        ops.peer_status = [&](const std::string&) { return status_of(orch::ParticipantState::Running); };
        ops.refresh_peer_statuses = [] {};
        ops.wait_for_peer = [&](const std::string&, const std::function<bool(const PeerStatus&)>&,
                                std::chrono::milliseconds timeout) {
            ++wait_calls;
            fake_now += timeout;
            interrupt_arrived = true;
            return false;
        };
        ops.cut_short = [&] { return interrupt_arrived; };
        ops.now = [&] { return fake_now; };

        const auto res = find_unconfirmed_shutdown_exit(ab, deadline, ops);
        CHECK(res.has_value());
        CHECK(res->name == "A");
        CHECK_EQ(wait_calls, 1); // stopped waiting once cut_short flipped true, still judged B without waiting
    }
    {
        auto fake_now = t0;
        const auto deadline = t0 + 500ms;
        std::map<std::string, PeerStatus> states = {
            {"A", status_of(orch::ParticipantState::Running)},
            {"B", status_of(orch::ParticipantState::Running)},
        };
        int wait_calls = 0;
        UnconfirmedShutdownCheck ops;
        ops.peer_status = [&](const std::string& name) { return states[name]; };
        ops.refresh_peer_statuses = [] {};
        ops.wait_for_peer = [&](const std::string& name, const std::function<bool(const PeerStatus&)>& pred,
                                std::chrono::milliseconds) {
            ++wait_calls;
            states[name] = status_of(name == "A" ? orch::ParticipantState::Shutdown : orch::ParticipantState::Error);
            return pred(states[name]);
        };
        ops.cut_short = [] { return false; };
        ops.now = [&] { return fake_now; };

        const auto res = find_unconfirmed_shutdown_exit(ab, deadline, ops);
        CHECK(res.has_value());
        CHECK(res->name == "B");
        CHECK(res->status.state == std::optional(orch::ParticipantState::Error));
        CHECK_EQ(wait_calls, 2);
    }

    // 9. Existing participant filters: disabled, optional, manual, stops_run bridge, non-Exited,
    //    non-zero exit code, and signal exit are all skipped.
    {
        std::vector<ParticipantRun> filtered;
        auto add = [&](std::string name, auto tweak) {
            ParticipantRun p = exited_zero(std::move(name));
            tweak(p);
            filtered.push_back(std::move(p));
        };
        add("Disabled", [](ParticipantRun& p) { p.enabled = false; });
        add("Optional", [](ParticipantRun& p) { p.required = false; });
        add("Manual", [](ParticipantRun& p) { p.manual = true; });
        add("Bridge", [](ParticipantRun& p) { p.for_network = "CAN"; });
        add("Killed", [](ParticipantRun& p) { p.ending = Ending::Killed; });
        add("NonZero", [](ParticipantRun& p) { p.exit = process::ExitStatus{.code = 42, .signal = std::nullopt}; });
        add("Signaled", [](ParticipantRun& p) { p.exit = process::ExitStatus{.code = 0, .signal = 9}; });

        const auto res = run_cut_short(filtered, {}, refreshes, waits);
        CHECK(!res.has_value());
        CHECK_EQ(refreshes, 0);
        CHECK_EQ(waits, 0);
    }
}

namespace {

enum class ExitCase { LastPoll, NormalScan, EarlierError, NaturalEnd, UnknownTarget, LateShutdown };

void check_stop_rejection(ExitCase path)
{
    const bool before_scan = path != ExitCase::LastPoll;
    const bool earlier_error = path == ExitCase::EarlierError;
    const bool late_shutdown = path == ExitCase::LateShutdown;
    const bool unknown_target = path == ExitCase::UnknownTarget || late_shutdown;
    const bool natural_end = path == ExitCase::NaturalEnd || unknown_target;
    using vehicle_sil::test::scaled_timeout;
    struct LogBoom : std::runtime_error
    {
        using std::runtime_error::runtime_error;
    };
    const auto kill_and_wait_os_exit = [](long pid, [[maybe_unused]] unsigned code = 7) {
        CHECK(pid > 0);
#ifdef _WIN32
        HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
        CHECK(h != nullptr);
        CHECK(TerminateProcess(h, code) != 0);
        CHECK(WaitForSingleObject(h, static_cast<DWORD>(scaled_timeout(30s).count())) == WAIT_OBJECT_0);
        CloseHandle(h);
#else
        CHECK(::kill(static_cast<pid_t>(pid), SIGTERM) == 0);
#ifdef __linux__
        CHECK(vehicle_sil::unit::eventually(
            [pid] {
                std::ifstream stat("/proc/" + std::to_string(pid) + "/stat");
                std::string content;
                std::getline(stat, content);
                const std::size_t rparen = content.rfind(')');
                return rparen != std::string::npos && rparen + 2 < content.size() && content[rparen + 2] == 'Z';
            },
            30s));
#else
        CHECK(vehicle_sil::unit::eventually([pid] { return ::kill(static_cast<pid_t>(pid), 0) != 0; }, 30s));
#endif
#endif
    };

    // An exit before the scan and one just before acceptance must have the same effect.
    // Keep the in-process peer alive to isolate OS exit detection from SIL Kit departure.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"B"};
    options.time_control = TimeControlOptions{.step = 10ms};
    options.autonomous_participants = true;
    if (natural_end)
    {
        options.time_control->start_paused = true;
        options.stop_at = 50ms;
    }
    SimulationController controller(options);

    auto pB = vehicle_sil::unit::coordinated_options("B", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pB.lifecycle_mode = LifecycleMode::Autonomous;
    pB.wait_for_controller_ready = options.participant_name;
    ParticipantRuntime peerB(pB);
    peerB.set_step_handler([](SimTime, SimDuration) {});

    struct TempDir
    {
        std::filesystem::path path;
        TempDir()
        {
            do
            {
                path = std::filesystem::temp_directory_path() /
                       ("vehicle-sil-watch-early-" + std::to_string(std::random_device{}()));
            } while (!std::filesystem::create_directory(path));
        }
        ~TempDir()
        {
            std::error_code ignored;
            std::filesystem::remove_all(path, ignored);
        }
    } const temp_dir;
    const std::filesystem::path pid_b_file = temp_dir.path / "B.pid";
    const std::filesystem::path pid_c_file = temp_dir.path / "C.pid";
    const auto read_pid = [](const std::filesystem::path& file) {
        long pid = 0;
        std::ifstream in(file);
        in >> pid;
        CHECK(pid > 0);
        return pid;
    };

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    {
        ParticipantConfig b;
        b.name = "B";
        b.required = true;
        b.describe = true;
        b.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", pid_b_file.string(), "--on-stop",
                     unknown_target ? "0" : "7", "--out", "b_ready\n", "--sleep-ms", "600000", "--uri", "{registry_uri}"};
        check.config->participants.push_back(b);
        ParticipantResult cb;
        cb.status = ParticipantStatus::NotChecked;
        cb.executable = VEHICLE_SIL_PROCESS_HELPER;
        check.participants.push_back(cb);
    }
    {
        ParticipantConfig c;
        c.name = "C";
        c.required = false;
        c.describe = false;
        c.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", pid_c_file.string(), "--out", "c_ready\n",
                     "--sleep-ms", "600000", "--uri", "{registry_uri}"};
        check.config->participants.push_back(c);
        ParticipantResult cc;
        cc.status = ParticipantStatus::NotChecked;
        cc.executable = VEHICLE_SIL_PROCESS_HELPER;
        check.participants.push_back(cc);
    }

    // In the normal scan an optional exit can precede the required failure.
    if (earlier_error)
    {
        std::swap(check.config->participants[0], check.config->participants[1]);
        std::swap(check.participants[0], check.participants[1]);
    }
    RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{});
    plan.autonomous_batch_start = true;
    if (natural_end)
    {
        plan.stop_at_ms = 50;
    }
    // A zero budget puts the deadline before the paused controller resumes.
    plan.timeout = late_shutdown ? 0ms : scaled_timeout(30s);

    std::mutex ready_mu;
    std::condition_variable ready_cv;
    bool b_ready = false;
    bool c_ready = false;
    std::atomic<long> pidB{0};
    std::atomic<long> pidC{0};

    std::atomic<int> decisions{0};
    std::atomic<int> completions{0};
    std::atomic<bool> expected_rejection{false};
    std::atomic<bool> got_rejected{false};
    std::atomic<bool> probe_not_busy{false};
    std::atomic<bool> probe_rejected_not_running{false};
    std::atomic<bool> watch_armed{false};
    std::atomic<bool> request_sent{false};
    std::atomic<bool> threw_b_log{false};

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/natural_end, {}, false);
    controls.set_time_lock({});
    attach_controller(controls.time(), controller, 10, std::nullopt);
    RunOutcome outcome = planned_outcome(plan);

    const auto request_stop = [&] {
        if (!unknown_target)
        {
            kill_and_wait_os_exit(pidB.load(std::memory_order_acquire));
        }
        PeerStopRequest req;
        req.participant = unknown_target ? "Missing" : "B";
        req.connection_id = 42;
        req.on_decision = [&](const PeerStopDecision& d) {
            if (natural_end)
            {
                // The real stop_at completes during the rejection notification.
                controller.resume();
                CHECK(controller.wait_until_finished(scaled_timeout(10s)) ==
                      SilKit::Services::Orchestration::ParticipantState::Shutdown);
            }
            decisions.fetch_add(1, std::memory_order_acq_rel);
            const auto expected = unknown_target ? PeerStopRejection::UnknownParticipant
                                                 : PeerStopRejection::PrecedingFault;
            expected_rejection.store(!d.accepted && d.rejection == expected, std::memory_order_release);
        };
        req.on_complete = [&](const PeerStopOutcome& o) {
            completions.fetch_add(1, std::memory_order_acq_rel);
            got_rejected.store(o.completion == PeerStopCompletion::Rejected, std::memory_order_release);
            if (natural_end)
            {
                return;
            }
            // Intake is still open here: a probe succeeds iff peer_stop_busy_ was cleared!
            PeerStopRequest probe;
            probe.participant = "__busy_probe__";
            probe.connection_id = 1;
            probe.on_decision = [&](const PeerStopDecision& pd) {
                probe_rejected_not_running.store(
                    !pd.accepted && pd.rejection == PeerStopRejection::NotRunning, std::memory_order_release);
            };
            const auto intake = controls.request_peer_stop(std::move(probe));
            probe_not_busy.store(intake.accepted_for_watch, std::memory_order_release);
        };
        CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);
    };

    RunObservers observers;
    observers.write_line = [&](std::string_view line) {
        if (line.find("[B] b_ready") != std::string_view::npos)
        {
            {
                const std::lock_guard lock(ready_mu);
                b_ready = true;
            }
            ready_cv.notify_all();
        }
        if (line.find("[C] c_ready") != std::string_view::npos)
        {
            {
                const std::lock_guard lock(ready_mu);
                c_ready = true;
            }
            ready_cv.notify_all();
        }
        if (earlier_error && watch_armed.load() &&
            (line.find("[vehicle_sil_launch] C ") != std::string_view::npos || line == "[C] late output"))
        {
            throw LogBoom(std::string(line));
        }
        // In the last-poll case C follows B. Its exit log is a barrier after the first poll of B.
        if (watch_armed.load(std::memory_order_acquire) &&
            line.find("[vehicle_sil_launch] C ") != std::string_view::npos &&
            !request_sent.exchange(true, std::memory_order_acq_rel))
        {
            request_stop();
        }
        else if (!natural_end && line.find("[vehicle_sil_launch] B ") != std::string_view::npos &&
                 request_sent.load(std::memory_order_acquire) &&
                 !threw_b_log.exchange(true, std::memory_order_acq_rel))
        {
            throw LogBoom("early exit log boom");
        }
    };

    control::Hub hub;
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
    RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome,
                   [&] {
                       // Simulate a slow observer returning after the deadline without sleeping.
                       const auto now = std::chrono::steady_clock::now();
                       return natural_end && decisions.load() ? now + scaled_timeout(60s) : now;
                   }, &hub);

    CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
    {
        std::unique_lock lock(ready_mu);
        CHECK(ready_cv.wait_for(lock, scaled_timeout(30s), [&] { return b_ready && c_ready; }));
    }
    pidB.store(read_pid(pid_b_file), std::memory_order_release);
    pidC.store(read_pid(pid_c_file), std::memory_order_release);
    vehicle_sil::unit::start_together(controller, {&peerB}, scaled_timeout(30s));
    if (natural_end)
    {
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == std::optional(SimTime{}));
    }
    controls.set_phase(Phase::Running);
    RunControlsAccess::open_peer_stop_intake(controls);

    kill_and_wait_os_exit(pidC.load(std::memory_order_acquire));
    if (before_scan)
    {
        request_sent = true;
        request_stop();
    }
    watch_armed.store(true, std::memory_order_release);
    if (earlier_error)
    {
        output.on_line(0, "late output");
    }

    bool caught = false;
    try
    {
        const auto watched = watch.watch(controller);
        static_cast<void>(watch.settle(controller, watched));
    }
    catch (const LogBoom& e)
    {
        caught = std::string_view(e.what()) == (earlier_error ? "[C] late output" : "early exit log boom");
    }
    if (natural_end)
    {
        peerB.stop("done");
        if (unknown_target)
        {
            // B stayed healthy through shutdown. Model a clean exit only now.
            kill_and_wait_os_exit(pidB.load(std::memory_order_acquire), 0);
        }
    }
    else
    {
        controller.abort();
    }
    std::exception_ptr cleanup_error;
    participants.end_children(true, 0, cleanup_error);
    CHECK(!cleanup_error);

    CHECK(caught == !natural_end);
    CHECK(request_sent.load(std::memory_order_acquire));
    CHECK(threw_b_log.load(std::memory_order_acquire) == !natural_end);
    CHECK(outcome.end.failed_participant == (unknown_target ? "" : "B"));
    const auto& exit = outcome.participants[earlier_error ? 1 : 0].exit;
    CHECK(exit.has_value());
    CHECK_EQ(exit->code, (unknown_target ? 0 : 7));
    CHECK(!exit->signal);
    CHECK_EQ(decisions.load(std::memory_order_acquire), 1);
    CHECK(expected_rejection.load(std::memory_order_acquire));
    CHECK_EQ(completions.load(std::memory_order_acquire), 1);
    CHECK(got_rejected.load(std::memory_order_acquire));
    if (natural_end)
    {
        CHECK(outcome.end.simulation == (late_shutdown ? SimulationEnd::Aborted : SimulationEnd::ReachedStopAt));
        CHECK(outcome.end.timed_out == late_shutdown);
    }
    else
    {
        CHECK(probe_not_busy.load(std::memory_order_acquire));
        CHECK(probe_rejected_not_running.load(std::memory_order_acquire));
    }
}

} // namespace

TEST_CASE(run_watch_preserves_failed_participant_and_rejects_peer_stop_when_early_exit_log_throws)
{
    check_stop_rejection(ExitCase::LastPoll);
}

TEST_CASE(run_watch_records_required_exit_before_reporting_it_during_the_normal_scan)
{
    check_stop_rejection(ExitCase::NormalScan);
    check_stop_rejection(ExitCase::EarlierError);
}

TEST_CASE(run_watch_keeps_both_the_required_fault_and_the_natural_end_during_rejection)
{
    check_stop_rejection(ExitCase::NaturalEnd);
}

TEST_CASE(run_watch_checks_shutdown_time_when_rejection_outlasts_the_deadline)
{
    check_stop_rejection(ExitCase::UnknownTarget);
    check_stop_rejection(ExitCase::LateShutdown);
}

namespace {

enum class NaturalStopReapCase
{
    UnresponsiveForceReapPastForceDeadline,
    OperatorStopAfterFinalSync,
    CooperativeSelfExitPastConfirmDeadline,
#ifndef _WIN32
    PosixForceStopError,
#endif
};

void check_active_stop_across_natural_end(NaturalStopReapCase mode)
{
    using vehicle_sil::detail::MonitorConnectedProbe;
    using vehicle_sil::detail::StartProbe;
    using vehicle_sil::detail::StartProbePoint;
    using vehicle_sil::test::scaled_timeout;

    const bool cooperative_exit = mode == NaturalStopReapCase::CooperativeSelfExitPastConfirmDeadline;
    const bool operator_stop_after_sync = mode == NaturalStopReapCase::OperatorStopAfterFinalSync;
#ifndef _WIN32
    const bool inject_eperm = mode == NaturalStopReapCase::PosixForceStopError;
#else
    const bool inject_eperm = false;
#endif

    const auto wait_os_process_exited_or_zombie = [](long pid) {
        CHECK(pid > 0);
#ifdef _WIN32
        HANDLE h = OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
        if (h == nullptr)
        {
            return;
        }
        const DWORD waited = WaitForSingleObject(h, static_cast<DWORD>(scaled_timeout(30s).count()));
        CloseHandle(h);
        CHECK(waited == WAIT_OBJECT_0);
#elif defined(__linux__)
        CHECK(vehicle_sil::unit::eventually(
            [pid] {
                if (::kill(static_cast<pid_t>(pid), 0) != 0)
                {
                    return true;
                }
                std::ifstream stat("/proc/" + std::to_string(pid) + "/stat");
                std::string content;
                std::getline(stat, content);
                const std::size_t rparen = content.rfind(')');
                return rparen != std::string::npos && rparen + 2 < content.size() && content[rparen + 2] == 'Z';
            },
            30s));
#else
        CHECK(vehicle_sil::unit::eventually([pid] { return ::kill(static_cast<pid_t>(pid), 0) != 0; }, 30s));
#endif
    };

    struct DummyLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    std::atomic<bool> in_stop_sync{false};
    std::promise<void> stop_sync_entered;
    auto stop_sync_fut = stop_sync_entered.get_future();
    std::mutex sync_gate_mu;
    std::condition_variable sync_gate_cv;
    bool allow_shutdown = false;
    const auto release_stop_sync = [&] {
        {
            const std::lock_guard lock(sync_gate_mu);
            allow_shutdown = true;
        }
        sync_gate_cv.notify_all();
    };

    const StartProbe start_probe = [&](StartProbePoint point) {
        if (point == StartProbePoint::AfterStopSync && !in_stop_sync.exchange(true, std::memory_order_acq_rel))
        {
            stop_sync_entered.set_value();
            std::unique_lock lock(sync_gate_mu);
            sync_gate_cv.wait_for(lock, scaled_timeout(30s), [&] { return allow_shutdown; });
        }
    };
    const MonitorConnectedProbe monitor_probe = [](const std::string& who, bool real_connected) {
        // Keep SIL Kit monitor disconnect unconfirmed while Controller is held before Shutdown so
        // post-reap polls past force_deadline prove no spurious reap_unconfirmed failure.
        return who == "B" || real_connected;
    };
    vehicle_sil::detail::set_start_probe(&start_probe);
    vehicle_sil::detail::set_monitor_connected_probe(&monitor_probe);
    struct ResetProbes
    {
        ~ResetProbes()
        {
            vehicle_sil::detail::set_monitor_connected_probe(nullptr);
            vehicle_sil::detail::set_start_probe(nullptr);
        }
    } const reset_probes;

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"A", "B"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    options.stop_at = 30ms;
    options.autonomous_participants = true;
    SimulationController controller(options);
    struct ReleaseSyncBeforeControllerDestruction
    {
        std::function<void()> release;
        ~ReleaseSyncBeforeControllerDestruction() { release(); }
    } const release_guard{release_stop_sync};

    auto pA = vehicle_sil::unit::coordinated_options("A", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pA.lifecycle_mode = LifecycleMode::Autonomous;
    pA.wait_for_controller_ready = options.participant_name;
    ParticipantRuntime peerA(pA);
    peerA.set_step_handler([](SimTime, SimDuration) {});

    auto pB = vehicle_sil::unit::coordinated_options("B", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pB.lifecycle_mode = LifecycleMode::Autonomous;
    pB.wait_for_controller_ready = options.participant_name;
    ParticipantRuntime peerB(pB);
    peerB.set_step_handler([](SimTime, SimDuration) {});

    struct TempDir
    {
        std::filesystem::path path;
        TempDir()
        {
            do
            {
                path = std::filesystem::temp_directory_path() /
                       ("vehicle-sil-watch-reap-" + std::to_string(std::random_device{}()));
            } while (!std::filesystem::create_directory(path));
        }
        ~TempDir()
        {
            std::error_code ignored;
            std::filesystem::remove_all(path, ignored);
        }
    } const temp_dir;
    const std::filesystem::path pid_b_file = temp_dir.path / "B.pid";

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    {
        ParticipantConfig a;
        a.name = "A";
        a.required = true;
        a.manual = true;
        a.describe = false;
        check.config->participants.push_back(a);
        check.participants.emplace_back();
    }
    {
        ParticipantConfig b;
        b.name = "B";
        b.required = true;
        b.describe = true;
        if (cooperative_exit)
        {
            b.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", pid_b_file.string(), "--out", "b_ready\n",
                         "--read-stdin", "--exit", "0", "--uri", "{registry_uri}"};
        }
        else
        {
            b.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", pid_b_file.string(), "--out", "b_ready\n",
                         "--sleep-ms", "600000", "--uri", "{registry_uri}"};
        }
        check.config->participants.push_back(b);
        ParticipantResult cb;
        cb.status = ParticipantStatus::NotChecked;
        cb.executable = VEHICLE_SIL_PROCESS_HELPER;
        check.participants.push_back(cb);
    }

    RunLimits limits;
    limits.poll = 50ms;
    RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{}, limits);
    plan.autonomous_batch_start = true;
    plan.stop_at_ms = 30;
    plan.stop_timeout_ms = 400;

    std::mutex out_mu;
    std::condition_variable out_cv;
    bool b_ready = false;
    bool saw_force_stop_log = false;
    RunObservers observers;
    observers.write_line = [&](std::string_view line) {
        bool notify = false;
        {
            const std::lock_guard lock(out_mu);
            if (line.find("[B] b_ready") != std::string_view::npos)
            {
                b_ready = true;
                notify = true;
            }
            if (line.find("ending B by force (it did not respond to individual stop)") != std::string_view::npos)
            {
                saw_force_stop_log = true;
                notify = true;
            }
        }
        if (notify)
        {
            out_cv.notify_all();
        }
    };

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/true, {}, false);
    controls.set_time_lock({});
    attach_controller(controls.time(), controller, 10, std::nullopt);
    RunOutcome outcome = planned_outcome(plan);
    outcome.end.stop_timeout_ms = plan.stop_timeout_ms;

    control::Hub hub;
    hub.retain_incarnation_history("B");
    control::PeerHello helloB;
    helloB.participant = "B";
    helloB.incarnation = "inc-b-1";
    helloB.max_pending = 16;
    const control::ConnectionId connB = hub.agent_connected(std::move(helloB), std::make_shared<DummyLink>());

    const auto clock_origin = std::chrono::steady_clock::now();
    std::atomic<std::int64_t> clock_advance_ms{0};
    std::atomic<int> post_sync_polls{0};
    std::atomic<bool> b_output_closed{false};
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
    RunWatch watch(
        ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome,
        [&] {
            if (in_stop_sync.load(std::memory_order_acquire))
            {
                post_sync_polls.fetch_add(1, std::memory_order_acq_rel);
            }
            if (participants.active_peer_stop_output_closed())
            {
                b_output_closed.store(true, std::memory_order_release);
            }
            return clock_origin +
                   std::chrono::milliseconds(clock_advance_ms.load(std::memory_order_acquire));
        },
        &hub);

    CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
    {
        std::unique_lock lock(out_mu);
        CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return b_ready; }));
    }
    long pidB = 0;
    {
        std::ifstream in(pid_b_file);
        in >> pidB;
    }
    CHECK(pidB > 0);

#ifndef _WIN32
    static std::atomic<pid_t> g_eperm_pid{0};
    g_eperm_pid.store(inject_eperm ? static_cast<pid_t>(pidB) : 0, std::memory_order_release);
    const process::detail::ScopedPosixKillHook eperm_hook([](pid_t p, int sig) noexcept -> int {
        const pid_t target = g_eperm_pid.load(std::memory_order_acquire);
        if (target > 0 && (p == target || p == -target) && (sig == SIGKILL || sig == 0))
        {
            errno = EPERM;
            return -1;
        }
        return ::kill(p, sig);
    });
    struct ResetEpermPid
    {
        long pid = 0;
        ~ResetEpermPid()
        {
            g_eperm_pid.store(0, std::memory_order_release);
            if (pid > 0 && ::kill(static_cast<pid_t>(pid), 0) == 0)
            {
                static_cast<void>(::kill(static_cast<pid_t>(pid), SIGKILL));
                int st = 0;
                while (::waitpid(static_cast<pid_t>(pid), &st, WNOHANG) < 0 && errno == EINTR)
                {
                }
            }
        }
    } reset_eperm{inject_eperm ? pidB : 0};
#endif

    vehicle_sil::unit::start_together(controller, {&peerA, &peerB}, scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(10s)) == std::optional(SimTime{}));
    controls.set_phase(Phase::Running);
    RunControlsAccess::open_peer_stop_intake(controls);

    RunWatch::Watched watched;
    std::thread watcher([&] { watched = watch.watch(controller); });

    std::atomic<int> decisions{0};
    std::atomic<int> completions{0};
    std::promise<PeerStopDecision> decision_p;
    auto decision_f = decision_p.get_future();
    std::promise<PeerStopOutcome> complete_p;
    auto complete_f = complete_p.get_future();

    PeerStopRequest req;
    req.participant = "B";
    req.connection_id = connB;
    req.incarnation = "inc-b-1";
    req.on_decision = [&](const PeerStopDecision& d) {
        if (decisions.fetch_add(1, std::memory_order_acq_rel) == 0)
        {
            decision_p.set_value(d);
        }
    };
    req.on_complete = [&](const PeerStopOutcome& o) {
        if (completions.fetch_add(1, std::memory_order_acq_rel) == 0)
        {
            complete_p.set_value(o);
        }
    };
    CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);
    CHECK(decision_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
    CHECK(decision_f.get().accepted);

    if (cooperative_exit)
    {
        wait_os_process_exited_or_zombie(pidB);
    }

    // Resume into natural stop_at; AfterStopSync holds Controller with !controller_running() and
    // !wait_until_finished(0ms).has_value() before Shutdown completes.
    controller.resume();
    CHECK(stop_sync_fut.wait_for(scaled_timeout(30s)) == std::future_status::ready);

    if (operator_stop_after_sync)
    {
        CHECK(controls.time()
                  .apply(Command::make("stop"), "stdin", [&] { stops.request(stop_source::kStopCommand); })
                  .accepted);
        controls.publish();
    }

    // Wait until B's stdout/stderr pipes have reached clean EOF before advancing synthetic time
    // past op.force_deadline (for cooperative self-exit this happens before clock_advance_ms moves;
    // for forced stop, op.force_deadline = clock_origin + 1500ms + 400ms has not expired yet).
    if (!cooperative_exit)
    {
        // Advance synthetic clock past op.deadline while Controller is stopped awaiting Shutdown.
        clock_advance_ms.store(1500, std::memory_order_release);
        controller.runtime().wake_waiters();
    }

    if (inject_eperm)
    {
        CHECK(complete_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        const PeerStopOutcome outB = complete_f.get();
        watcher.join();
        release_stop_sync();
        static_cast<void>(watch.settle(controller, watched));
        peerA.stop("done");
        peerB.stop("done");
#ifndef _WIN32
        g_eperm_pid.store(0, std::memory_order_release);
        reset_eperm.pid = 0;
#endif
        std::exception_ptr cleanup_error;
        participants.end_children(true, 0, cleanup_error);
        CHECK(!cleanup_error);

        CHECK_EQ(decisions.load(std::memory_order_acquire), 1);
        CHECK_EQ(completions.load(std::memory_order_acquire), 1);
        CHECK(outB.completion == PeerStopCompletion::Failed);
        CHECK(outB.reap_unconfirmed);
        CHECK(watched.result.end == WatchEnd::Failed);
        CHECK(outcome.end.failed_participant == "B");
        CHECK(outcome.participants[1].reap_unconfirmed);
        return;
    }

    if (!cooperative_exit)
    {
        {
            std::unique_lock lock(out_mu);
            CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return saw_force_stop_log; }));
        }
        wait_os_process_exited_or_zombie(pidB);
    }
    CHECK(vehicle_sil::unit::eventually([&] { return b_output_closed.load(std::memory_order_acquire); }, 30s));

    // Advance past op.force_deadline while Hub and MonitorConnectedProbe still report B connected
    // and Controller is still finishing Shutdown: RunWatch must not spuriously fail or busy-spin
    // (with limits.poll = 50ms, confirming waits use the 25ms slice, so 8 post-sync now_() calls
    // span at least 3 waits instead of spinning at 0ms).
    const int polls_before = post_sync_polls.load(std::memory_order_acquire);
    const auto spin_start = std::chrono::steady_clock::now();
    clock_advance_ms.store(5000, std::memory_order_release);
    controller.runtime().wake_waiters();
    CHECK(vehicle_sil::unit::eventually(
        [&] { return post_sync_polls.load(std::memory_order_acquire) >= polls_before + 8; }, 30s));
    CHECK(std::chrono::steady_clock::now() - spin_start >= 30ms);
    CHECK_EQ(completions.load(std::memory_order_acquire), 0);

    release_stop_sync();
    watcher.join();
    CHECK(complete_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
    const PeerStopOutcome outB = complete_f.get();
    static_cast<void>(watch.settle(controller, watched));
    peerA.stop("done");
    peerB.stop("done");

    std::exception_ptr cleanup_error;
    participants.end_children(true, 0, cleanup_error);
    CHECK(!cleanup_error);

    CHECK_EQ(decisions.load(std::memory_order_acquire), 1);
    CHECK_EQ(completions.load(std::memory_order_acquire), 1);
    CHECK(watched.result.end == WatchEnd::Ended);
    CHECK(outcome.end.simulation == SimulationEnd::ReachedStopAt);
    CHECK(outcome.end.failed_participant.empty());
    CHECK(outB.completion == PeerStopCompletion::HandedOver);
    CHECK(outB.forced == !cooperative_exit);
    CHECK(!outB.reap_unconfirmed);
    CHECK(!outcome.participants[1].reap_unconfirmed);

    if (cooperative_exit)
    {
        CHECK(!outcome.participants[1].forced_individual_stop);
        CHECK(outcome.participants[1].ending == Ending::Exited);
        CHECK(outcome.participants[1].exit.has_value());
        CHECK_EQ(outcome.participants[1].exit->code, 0);
    }
    else
    {
        CHECK(outcome.participants[1].forced_individual_stop);
        CHECK(outcome.participants[1].ending == Ending::Killed);
        const std::vector<Finding> findings = assess_run(outcome);
        std::size_t errors = 0;
        std::size_t forced_warnings = 0;
        for (const Finding& f : findings)
        {
            if (f.severity == Severity::Error)
            {
                ++errors;
            }
            if (f.severity == Severity::Warning && f.code == "participant-forced-stop" && f.participant == "B")
            {
                ++forced_warnings;
            }
        }
        CHECK_EQ(errors, std::size_t{0});
        CHECK_EQ(forced_warnings, std::size_t{1});
    }
}

} // namespace

TEST_CASE(run_watch_reaps_active_individual_stop_across_natural_stop_without_spurious_post_reap_failure)
{
    check_active_stop_across_natural_end(NaturalStopReapCase::UnresponsiveForceReapPastForceDeadline);
    check_active_stop_across_natural_end(NaturalStopReapCase::OperatorStopAfterFinalSync);
    check_active_stop_across_natural_end(NaturalStopReapCase::CooperativeSelfExitPastConfirmDeadline);
#ifndef _WIN32
    check_active_stop_across_natural_end(NaturalStopReapCase::PosixForceStopError);
#endif
}

namespace {

void check_individual_stop_target_binding(bool explicit_incarnation)
{
    using vehicle_sil::test::scaled_timeout;

    struct DummyLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"A", "B"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    options.stop_at = 30ms;
    options.autonomous_participants = true;
    SimulationController controller(options);

    auto pA = vehicle_sil::unit::coordinated_options("A", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pA.lifecycle_mode = LifecycleMode::Autonomous;
    pA.wait_for_controller_ready = options.participant_name;
    ParticipantRuntime peerA(pA);
    peerA.set_step_handler([](SimTime, SimDuration) {});

    auto pB = vehicle_sil::unit::coordinated_options("B", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pB.lifecycle_mode = LifecycleMode::Autonomous;
    pB.wait_for_controller_ready = options.participant_name;
    auto peerB = std::make_unique<ParticipantRuntime>(pB);
    peerB->set_step_handler([](SimTime, SimDuration) {});

    struct TempDir
    {
        std::filesystem::path path;
        TempDir()
        {
            do
            {
                path = std::filesystem::temp_directory_path() /
                       ("vehicle-sil-watch-bind-" + std::to_string(std::random_device{}()));
            } while (!std::filesystem::create_directory(path));
        }
        ~TempDir()
        {
            std::error_code ignored;
            std::filesystem::remove_all(path, ignored);
        }
    } const temp_dir;

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    {
        ParticipantConfig a;
        a.name = "A";
        a.required = true;
        a.manual = true;
        a.describe = false;
        check.config->participants.push_back(a);
        check.participants.emplace_back();
    }
    {
        ParticipantConfig b;
        b.name = "B";
        b.required = true;
        b.describe = true;
        b.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "b_ready\n", "--read-stdin", "--exit", "0", "--uri",
                     "{registry_uri}"};
        check.config->participants.push_back(b);
        ParticipantResult cb;
        cb.status = ParticipantStatus::NotChecked;
        cb.executable = VEHICLE_SIL_PROCESS_HELPER;
        check.participants.push_back(cb);
    }

    RunLimits limits;
    limits.poll = 20ms;
    RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{}, limits);
    plan.autonomous_batch_start = true;
    plan.stop_at_ms = 30;
    plan.stop_timeout_ms = static_cast<int>(scaled_timeout(10s).count());

    std::mutex out_mu;
    std::condition_variable out_cv;
    bool b_ready = false;
    RunObservers observers;
    observers.write_line = [&](std::string_view line) {
        if (line.find("[B] b_ready") != std::string_view::npos)
        {
            {
                const std::lock_guard lock(out_mu);
                b_ready = true;
            }
            out_cv.notify_all();
        }
    };

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/true, {}, false);
    controls.set_time_lock({});
    attach_controller(controls.time(), controller, 10, std::nullopt);
    RunOutcome outcome = planned_outcome(plan);
    outcome.end.stop_timeout_ms = plan.stop_timeout_ms;

    control::Hub hub;
    hub.retain_incarnation_history("B");
    control::Agent schema_agent;
    schema_agent.output("x", [] { return 1.0; });
    schema_agent.complete_schema();
    const auto make_hello = [&](std::string inc) {
        control::PeerHello h;
        h.participant = "B";
        h.incarnation = std::move(inc);
        h.schema = schema_agent.schema();
        h.max_pending = 16;
        return h;
    };
    // Connect B with NO live sample delivered (first_step == std::nullopt, !has_live_sample).
    const control::ConnectionId c1 = hub.agent_connected(make_hello("inc-1"), std::make_shared<DummyLink>());
    CHECK(c1 != 0);

    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
    RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome,
                   {}, &hub);

    CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
    {
        std::unique_lock lock(out_mu);
        CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return b_ready; }));
    }
    participants.record_startup_incarnation(1, "inc-1");
    CHECK(participants.active_incarnation(1) == "inc-1");

    vehicle_sil::unit::start_together(controller, {&peerA, peerB.get()}, scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
    controls.set_phase(Phase::Running);
    RunControlsAccess::open_peer_stop_intake(controls);

    RunWatch::Watched watched;
    std::thread watcher([&] { watched = watch.watch(controller); });

    const auto submit_stop = [&](control::ConnectionId conn_id, std::string inc,
                                 std::promise<PeerStopDecision>& dec_p,
                                 std::promise<PeerStopOutcome>& comp_p) {
        PeerStopRequest req;
        req.participant = "B";
        req.connection_id = conn_id;
        req.incarnation = std::move(inc);
        req.on_decision = [&](const PeerStopDecision& d) { dec_p.set_value(d); };
        req.on_complete = [&](const PeerStopOutcome& o) { comp_p.set_value(o); };
        const auto intake = controls.request_peer_stop(std::move(req));
        CHECK(intake.accepted_for_watch);
        controller.runtime().wake_waiters();
    };
    const auto expect_rejected = [&](control::ConnectionId conn_id, std::string inc, PeerStopRejection expected) {
        std::promise<PeerStopDecision> dec_p;
        std::promise<PeerStopOutcome> comp_p;
        auto dec_f = dec_p.get_future();
        auto comp_f = comp_p.get_future();
        // Inspect single-threaded RunParticipants state inside on_complete (watcher thread) so
        // TSan never observes unsynchronized cross-thread reads against RunWatch::watch().
        bool can_stop_after = false;
        std::string active_inc_after;
        PeerStopRequest req;
        req.participant = "B";
        req.connection_id = conn_id;
        req.incarnation = std::move(inc);
        req.on_decision = [&](const PeerStopDecision& d) { dec_p.set_value(d); };
        req.on_complete = [&](const PeerStopOutcome& o) {
            can_stop_after = participants.can_individually_stop(1);
            active_inc_after = std::string(participants.active_incarnation(1));
            comp_p.set_value(o);
        };
        const auto intake = controls.request_peer_stop(std::move(req));
        CHECK(intake.accepted_for_watch);
        controller.runtime().wake_waiters();
        CHECK(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        CHECK(comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        const PeerStopDecision d = dec_f.get();
        const PeerStopOutcome o = comp_f.get();
        CHECK(!d.accepted);
        CHECK(d.rejection == expected);
        CHECK(o.completion == PeerStopCompletion::Rejected);
        // Must neither clear Core's obligation nor close B's stdin pipe.
        CHECK(controller.is_peer_required_running("B"));
        CHECK(can_stop_after);
        CHECK(active_inc_after == "inc-1");
    };

    // 1. Before first sample: stale connection_id and mismatched incarnation reject cleanly.
    expect_rejected(c1 + 99, "", PeerStopRejection::ConnectionMismatch);
    expect_rejected(c1, "inc-wrong", PeerStopRejection::ConnectionMismatch);

    // 2. Different-generation replacement in Hub while managed child is still inc-1:
    //    stale old connection, child-generation mismatch (both connection_id-only and explicit
    //    inc-2), and mismatched inc-1 against c2 all reject cleanly without touching inc-1 child.
    const control::ConnectionId c2 = hub.agent_connected(make_hello("inc-2"), std::make_shared<DummyLink>());
    CHECK(c2 != 0 && c2 != c1);
    expect_rejected(c1, "", PeerStopRejection::ConnectionMismatch);
    expect_rejected(c1, "inc-1", PeerStopRejection::ConnectionMismatch);
    expect_rejected(c2, "", PeerStopRejection::ConnectionMismatch);
    expect_rejected(c2, "inc-2", PeerStopRejection::ConnectionMismatch);
    expect_rejected(c2, "inc-1", PeerStopRejection::ConnectionMismatch);

    // 3. Same-generation reconnect (c3, "inc-1") with NO live sample delivered yet:
    //    old c2 rejects cleanly, while valid stop on c3 (either connection_id-only or explicit
    //    inc-1) is accepted and completes cleanly.
    const control::ConnectionId c3 = hub.agent_connected(make_hello("inc-1"), std::make_shared<DummyLink>());
    CHECK(c3 != 0 && c3 != c2);
    expect_rejected(c2, "", PeerStopRejection::ConnectionMismatch);

    std::promise<PeerStopDecision> ok_dec_p;
    std::promise<PeerStopOutcome> ok_comp_p;
    auto ok_dec_f = ok_dec_p.get_future();
    auto ok_comp_f = ok_comp_p.get_future();
    std::string active_inc_after_stop("sentinel");
    {
        PeerStopRequest req;
        req.participant = "B";
        req.connection_id = c3;
        req.incarnation = explicit_incarnation ? "inc-1" : "";
        req.on_decision = [&](const PeerStopDecision& d) { ok_dec_p.set_value(d); };
        req.on_complete = [&](const PeerStopOutcome& o) {
            active_inc_after_stop = std::string(participants.active_incarnation(1));
            ok_comp_p.set_value(o);
        };
        const auto intake = controls.request_peer_stop(std::move(req));
        CHECK(intake.accepted_for_watch);
        controller.runtime().wake_waiters();
    }
    CHECK(ok_dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
    const PeerStopDecision ok_dec = ok_dec_f.get();
    CHECK(ok_dec.accepted);
    CHECK(ok_dec.rejection == PeerStopRejection::None);
    CHECK_EQ(ok_dec.connection_id, c3);
    CHECK(ok_dec.incarnation == "inc-1");
    CHECK(!controller.is_peer_required_running("B"));

    // Complete B's cooperative departure (Hub disconnect + SIL Kit peer Shutdown).
    hub.agent_disconnected(c3);
    peerB->stop("cooperative individual stop");
    peerB.reset();
    controller.runtime().wake_waiters();

    CHECK(ok_comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
    const PeerStopOutcome ok_out = ok_comp_f.get();
    CHECK(ok_out.completion == PeerStopCompletion::Stopped);
    CHECK(ok_out.exit.has_value() && !ok_out.exit->signal && ok_out.exit->code == 0);
    CHECK(active_inc_after_stop.empty());

    // 4. Next valid operation after stop commit: re-stopping stopped B rejects with
    //    UnknownParticipant, and resuming the simulation reaches stop_at cleanly.
    {
        std::promise<PeerStopDecision> again_dec_p;
        std::promise<PeerStopOutcome> again_comp_p;
        auto again_dec_f = again_dec_p.get_future();
        auto again_comp_f = again_comp_p.get_future();
        submit_stop(c3, "", again_dec_p, again_comp_p);
        CHECK(again_dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        CHECK(again_comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        const PeerStopDecision again_dec = again_dec_f.get();
        CHECK(!again_dec.accepted);
        CHECK(again_dec.rejection == PeerStopRejection::UnknownParticipant);
        CHECK(again_comp_f.get().completion == PeerStopCompletion::Rejected);
    }

    controller.resume();
    watcher.join();
    CHECK(participants.active_incarnation(1).empty());
    static_cast<void>(watch.settle(controller, watched));
    peerA.stop("done");

    std::exception_ptr cleanup_error;
    participants.end_children(false, 0, cleanup_error);
    CHECK(!cleanup_error);
    CHECK(watched.result.end == WatchEnd::Ended);
    CHECK(outcome.end.simulation == SimulationEnd::ReachedStopAt);
    CHECK(outcome.end.failed_participant.empty());
}

} // namespace

TEST_CASE(run_watch_individual_stop_target_binding_and_generation_guards)
{
    check_individual_stop_target_binding(/*explicit_incarnation=*/false);
    check_individual_stop_target_binding(/*explicit_incarnation=*/true);
}

TEST_CASE(run_start_note_control_preserves_frozen_link_incarnation_across_reconnect)
{
    using vehicle_sil::test::scaled_timeout;

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"A"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    options.autonomous_participants = true;
    SimulationController controller(options);

    auto pA = vehicle_sil::unit::coordinated_options("A", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pA.lifecycle_mode = LifecycleMode::Autonomous;
    pA.wait_for_controller_ready = options.participant_name;
    ParticipantRuntime peerA(pA);
    peerA.set_step_handler([](SimTime, SimDuration) {});

    const auto make_peer_b = [&] {
        ParticipantRuntimeOptions pB{"B", registry.uri};
        pB.lifecycle_mode = LifecycleMode::Autonomous;
        return std::make_unique<ParticipantRuntime>(pB);
    };

    control::Agent agentB1;
    agentB1.output("x", [] { return 1.0; });
    agentB1.complete_schema();
    auto peerB1 = make_peer_b();
    control_silkit::AgentTransportOptions agent_opts;
    agent_opts.step = 10ms;
    auto agent_tx1 = std::make_unique<control_silkit::AgentTransport>(agentB1, *peerB1, agent_opts);

    control::Agent agentB2;
    agentB2.output("x", [] { return 2.0; });
    agentB2.complete_schema();
    std::unique_ptr<ParticipantRuntime> peerB2;
    std::unique_ptr<control_silkit::AgentTransport> agent_tx2;

    struct TempDir
    {
        std::filesystem::path path;
        TempDir()
        {
            do
            {
                path = std::filesystem::temp_directory_path() /
                       ("vehicle-sil-note-ctrl-" + std::to_string(std::random_device{}()));
            } while (!std::filesystem::create_directory(path));
        }
        ~TempDir()
        {
            std::error_code ignored;
            std::filesystem::remove_all(path, ignored);
        }
    } const temp_dir;

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    {
        ParticipantConfig a;
        a.name = "A";
        a.required = true;
        a.manual = true;
        a.describe = false;
        check.config->participants.push_back(a);
        check.participants.emplace_back();
    }
    {
        ParticipantConfig b;
        b.name = "B";
        b.required = true;
        b.describe = true;
        b.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "b_ready\n", "--read-stdin", "--exit", "0", "--uri",
                     "{registry_uri}"};
        check.config->participants.push_back(b);
        ParticipantResult cb;
        cb.status = ParticipantStatus::NotChecked;
        cb.executable = VEHICLE_SIL_PROCESS_HELPER;
        cb.ecu.emplace();
        cb.ecu->description.name = "B";
        cb.ecu->description.control.emplace();
        cb.ecu->description.control->transport = "silkit";
        cb.ecu->description.control->wire_version = control::wire::kVersion;
        check.participants.push_back(cb);
    }

    RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{});
    plan.autonomous_batch_start = true;
    plan.start_timeout_ms = static_cast<int>(scaled_timeout(30s).count());

    std::mutex out_mu;
    std::condition_variable out_cv;
    bool b_ready = false;
    std::string frozen_inc;
    std::string replaced_inc;
    control::ConnectionId frozen_conn = 0;
    control::ConnectionId replaced_conn = 0;

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/true, {}, false);
    controls.set_time_lock({});
    RunOutcome outcome = planned_outcome(plan);
    RunObservers observers;
    observers.write_line = [&](std::string_view line) {
        if (line.find("[B] b_ready") != std::string_view::npos)
        {
            {
                const std::lock_guard lock(out_mu);
                b_ready = true;
            }
            out_cv.notify_all();
        }
    };

    control::Hub* hub_ptr = nullptr;
    control_silkit::HubTransport* transport_ptr = nullptr;
    // RunStartWindow calls before_start right after wait_for_hellos freezes ControlStart::links
    // and BEFORE RunStart::wait_for_start calls note_control(). Replace B through HubTransport
    // (a second AgentTransport hello) so BOTH HubTransport::links() (now_links) AND Hub::peers()
    // advance to replaced_conn/replaced_inc, leaving ControlStart::links as the sole source of
    // frozen_conn/frozen_inc.
    observers.before_start = [&](const std::shared_ptr<control::Hub>& hub) {
        CHECK(hub != nullptr);
        const auto link = transport_ptr->link("B");
        CHECK(link.has_value());
        CHECK(link->state == control_silkit::LinkState::Connected);
        CHECK(link->ready);
        CHECK(link->connection_id != 0);
        CHECK(!link->incarnation.empty());
        frozen_conn = link->connection_id;
        frozen_inc = link->incarnation;

        agent_tx1.reset();
        peerB1->stop("replace before note_control");
        peerB1.reset();
        CHECK(vehicle_sil::unit::eventually(
            [&] {
                const auto l = transport_ptr->link("B");
                return l && l->state == control_silkit::LinkState::Ended;
            },
            30s));

        peerB2 = make_peer_b();
        agent_tx2 = std::make_unique<control_silkit::AgentTransport>(agentB2, *peerB2, agent_opts);
        peerB2->start(scaled_timeout(30s));
        CHECK(vehicle_sil::unit::eventually(
            [&] {
                const auto l = transport_ptr->link("B");
                return l && l->state == control_silkit::LinkState::Connected && l->ready && l->connection_id != 0 &&
                       l->connection_id != frozen_conn && !l->incarnation.empty() && l->incarnation != frozen_inc;
            },
            30s));
        const auto replaced = transport_ptr->link("B");
        CHECK(replaced.has_value());
        replaced_conn = replaced->connection_id;
        replaced_inc = replaced->incarnation;
        hub_ptr = hub.get();
    };

    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutput output(ctx);
    RunControl control(ctx, output);
    CHECK(control.expected_agents() == std::vector<std::string>{"B"});
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    transport_ptr = &transport;
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);

    CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
    {
        std::unique_lock lock(out_mu);
        CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return b_ready; }));
    }

    peerB1->start(scaled_timeout(30s));
    controller.set_start_window([&](const StartWindow& window) { start.window(transport, controller, window); });
    std::thread start_peer([&] { peerA.start(scaled_timeout(30s)); });
    CHECK(start.wait_for_start(controller, transport));
    start_peer.join();

    // Even though BOTH HubTransport::links() and Hub::peers() now hold replaced_conn/replaced_inc,
    // RunStart::note_control() deterministically recovered frozen_inc from ControlStart::links.
    CHECK(hub_ptr != nullptr);
    const auto live_link = transport.link("B");
    CHECK(live_link.has_value());
    CHECK_EQ(live_link->connection_id, replaced_conn);
    CHECK(live_link->incarnation == replaced_inc);
    CHECK_EQ(outcome.participants[1].startup_connection_id, frozen_conn);
    CHECK(participants.active_incarnation(1) == frozen_inc);

    agent_tx2.reset();
    if (peerB2)
    {
        peerB2->stop("done");
        peerB2.reset();
    }
    peerA.stop("done");
    controller.stop("done");
    std::exception_ptr cleanup_error;
    participants.end_children(false, 0, cleanup_error);
    CHECK(!cleanup_error);
}

namespace {

enum class OptionalLateStopMode
{
    ReplacementAndAbaRejected,
    SameGenerationReconnectAccepted,
    ForgetPeerReplacementAndAbaRejected,
    ForgetPeerSameGenerationReconnectAccepted,
    FirstConnectIdOnlyAccepted,
    FirstConnectExplicitIncarnationAccepted,
    UnregisteredPeerRejected,
};

void check_optional_late_connect_stop(OptionalLateStopMode mode)
{
    using vehicle_sil::test::scaled_timeout;

    struct DummyLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"A"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    options.stop_at = 30ms;
    options.autonomous_participants = true;
    SimulationController controller(options);

    auto pA = vehicle_sil::unit::coordinated_options("A", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pA.lifecycle_mode = LifecycleMode::Autonomous;
    pA.wait_for_controller_ready = options.participant_name;
    ParticipantRuntime peerA(pA);
    peerA.set_step_handler([](SimTime, SimDuration) {});

    auto pB = vehicle_sil::unit::coordinated_options("B", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pB.lifecycle_mode = LifecycleMode::Autonomous;
    pB.wait_for_controller_ready = options.participant_name;
    auto peerB = std::make_unique<ParticipantRuntime>(pB);
    peerB->set_step_handler([](SimTime, SimDuration) {});

    struct TempDir
    {
        std::filesystem::path path;
        TempDir()
        {
            do
            {
                path = std::filesystem::temp_directory_path() /
                       ("vehicle-sil-watch-opt-late-" + std::to_string(std::random_device{}()));
            } while (!std::filesystem::create_directory(path));
        }
        ~TempDir()
        {
            std::error_code ignored;
            std::filesystem::remove_all(path, ignored);
        }
    } const temp_dir;

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    {
        ParticipantConfig a;
        a.name = "A";
        a.required = true;
        a.manual = true;
        a.describe = false;
        check.config->participants.push_back(a);
        check.participants.emplace_back();
    }
    {
        ParticipantConfig b;
        b.name = "B";
        b.required = false;
        b.describe = true;
        b.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "b_ready\n", "--read-stdin", "--exit", "0", "--uri",
                     "{registry_uri}"};
        check.config->participants.push_back(b);
        ParticipantResult cb;
        cb.status = ParticipantStatus::NotChecked;
        cb.executable = VEHICLE_SIL_PROCESS_HELPER;
        cb.ecu.emplace();
        cb.ecu->description.name = "B";
        cb.ecu->description.control.emplace();
        cb.ecu->description.control->transport = "silkit";
        cb.ecu->description.control->wire_version = control::wire::kVersion;
        check.participants.push_back(cb);
    }

    RunLimits limits;
    limits.poll = 20ms;
    RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{}, limits);
    plan.autonomous_batch_start = true;
    plan.stop_at_ms = 30;
    plan.stop_timeout_ms = static_cast<int>(scaled_timeout(10s).count());

    std::mutex out_mu;
    std::condition_variable out_cv;
    bool b_ready = false;
    RunObservers observers;
    observers.write_line = [&](std::string_view line) {
        if (line.find("[B] b_ready") != std::string_view::npos)
        {
            {
                const std::lock_guard lock(out_mu);
                b_ready = true;
            }
            out_cv.notify_all();
        }
    };

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/true, {}, false);
    controls.set_time_lock({});
    attach_controller(controls.time(), controller, 10, std::nullopt);
    RunOutcome outcome = planned_outcome(plan);
    outcome.end.stop_timeout_ms = plan.stop_timeout_ms;

    control::Hub hub;
    if (mode != OptionalLateStopMode::UnregisteredPeerRejected)
    {
        hub.retain_incarnation_history("B");
    }
    control::Agent schema_agent;
    schema_agent.output("x", [] { return 1.0; });
    schema_agent.complete_schema();
    const auto make_hello = [&](std::string inc) {
        control::PeerHello h;
        h.participant = "B";
        h.incarnation = std::move(inc);
        h.schema = schema_agent.schema();
        h.max_pending = 16;
        return h;
    };

    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
    RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome,
                   {}, &hub);

    CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
    {
        std::unique_lock lock(out_mu);
        CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return b_ready; }));
    }
    // Simulate late-connecting optional B: startup_connection_id == 0 and active_incarnation == "".
    CHECK_EQ(outcome.participants[1].startup_connection_id, control::ConnectionId{0});
    CHECK(participants.active_incarnation(1).empty());

    vehicle_sil::unit::start_together(controller, {&peerA, peerB.get()}, scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
    controls.set_phase(Phase::Running);
    RunControlsAccess::open_peer_stop_intake(controls);

    RunWatch::Watched watched;
    std::thread watcher([&] { watched = watch.watch(controller); });

    const auto expect_rejected = [&](control::ConnectionId conn_id, std::string inc, PeerStopRejection expected) {
        std::promise<PeerStopDecision> dec_p;
        std::promise<PeerStopOutcome> comp_p;
        auto dec_f = dec_p.get_future();
        auto comp_f = comp_p.get_future();
        bool can_stop_after = false;
        PeerStopRequest req;
        req.participant = "B";
        req.connection_id = conn_id;
        req.incarnation = std::move(inc);
        req.on_decision = [&](const PeerStopDecision& d) { dec_p.set_value(d); };
        req.on_complete = [&](const PeerStopOutcome& o) {
            can_stop_after = participants.can_individually_stop(1);
            comp_p.set_value(o);
        };
        const auto intake = controls.request_peer_stop(std::move(req));
        CHECK(intake.accepted_for_watch);
        controller.runtime().wake_waiters();
        CHECK(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        CHECK(comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        const PeerStopDecision d = dec_f.get();
        const PeerStopOutcome o = comp_f.get();
        CHECK(!d.accepted);
        CHECK(d.rejection == expected);
        CHECK(o.completion == PeerStopCompletion::Rejected);
        CHECK(can_stop_after);
    };

    const auto expect_accepted_stop = [&](control::ConnectionId conn_id, std::string req_inc,
                                          std::string_view expected_inc) {
        std::promise<PeerStopDecision> dec_p;
        std::promise<PeerStopOutcome> comp_p;
        auto dec_f = dec_p.get_future();
        auto comp_f = comp_p.get_future();
        PeerStopRequest req;
        req.participant = "B";
        req.connection_id = conn_id;
        req.incarnation = std::move(req_inc);
        req.on_decision = [&](const PeerStopDecision& d) { dec_p.set_value(d); };
        req.on_complete = [&](const PeerStopOutcome& o) { comp_p.set_value(o); };
        const auto intake = controls.request_peer_stop(std::move(req));
        CHECK(intake.accepted_for_watch);
        controller.runtime().wake_waiters();
        CHECK(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        const PeerStopDecision d = dec_f.get();
        CHECK(d.accepted);
        CHECK(d.rejection == PeerStopRejection::None);
        CHECK_EQ(d.connection_id, conn_id);
        CHECK(d.incarnation == expected_inc);

        hub.agent_disconnected(conn_id);
        peerB->stop("cooperative individual stop");
        peerB.reset();
        controller.runtime().wake_waiters();

        CHECK(comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        const PeerStopOutcome o = comp_f.get();
        CHECK(o.completion == PeerStopCompletion::Stopped);
        CHECK(o.exit.has_value() && !o.exit->signal && o.exit->code == 0);

        // Next valid operation after stop commit: re-stopping B rejects with UnknownParticipant.
        std::promise<PeerStopDecision> again_dec_p;
        std::promise<PeerStopOutcome> again_comp_p;
        auto again_dec_f = again_dec_p.get_future();
        auto again_comp_f = again_comp_p.get_future();
        PeerStopRequest again;
        again.participant = "B";
        again.connection_id = conn_id;
        again.on_decision = [&](const PeerStopDecision& ad) { again_dec_p.set_value(ad); };
        again.on_complete = [&](const PeerStopOutcome& ao) { again_comp_p.set_value(ao); };
        CHECK(controls.request_peer_stop(std::move(again)).accepted_for_watch);
        controller.runtime().wake_waiters();
        CHECK(again_dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        CHECK(again_comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        CHECK(!again_dec_f.get().accepted);
        CHECK(again_comp_f.get().decision.rejection == PeerStopRejection::UnknownParticipant);
    };

    const control::ConnectionId c1 = hub.agent_connected(make_hello("inc-opt-1"), std::make_shared<DummyLink>());
    CHECK(c1 != 0);

    if (mode == OptionalLateStopMode::ReplacementAndAbaRejected)
    {
        // Different-generation replacement even before any RunWatch tick advances Hub
        // incarnation_generation to 2, rejecting both connection_id-only and explicit stops without
        // closing the still-running inc-opt-1 managed child's stdin.
        const control::ConnectionId c2 = hub.agent_connected(make_hello("inc-opt-2"), std::make_shared<DummyLink>());
        CHECK(c2 != 0 && c2 != c1);
        expect_rejected(c2, "", PeerStopRejection::ConnectionMismatch);
        expect_rejected(c2, "inc-opt-2", PeerStopRejection::ConnectionMismatch);

        // ABA back to "inc-opt-1" has generation == 3 != 1 and is also rejected.
        const control::ConnectionId c3 = hub.agent_connected(make_hello("inc-opt-1"), std::make_shared<DummyLink>());
        CHECK(c3 != 0 && c3 != c2);
        expect_rejected(c3, "", PeerStopRejection::ConnectionMismatch);
        expect_rejected(c3, "inc-opt-1", PeerStopRejection::ConnectionMismatch);
        CHECK(!outcome.participants[1].exit.has_value());
    }
    else if (mode == OptionalLateStopMode::SameGenerationReconnectAccepted)
    {
        hub.agent_disconnected(c1);
        const control::ConnectionId c2 = hub.agent_connected(make_hello("inc-opt-1"), std::make_shared<DummyLink>());
        CHECK(c2 != 0 && c2 != c1);
        expect_rejected(c1, "", PeerStopRejection::ConnectionMismatch);
        expect_accepted_stop(c2, "", "inc-opt-1");
    }
    else if (mode == OptionalLateStopMode::ForgetPeerReplacementAndAbaRejected)
    {
        // Disconnect + forget_peer("B") (as triggered by operator ForgetPeer) must NOT reset
        // incarnation_generation to 1: replacement "inc-opt-2", a subsequent forget_peer + "inc-opt-3",
        // and ABA back to "inc-opt-1" all reject with ConnectionMismatch without closing the still-running
        // inc-opt-1 child's stdin.
        hub.agent_disconnected(c1);
        CHECK(hub.forget_peer("B"));
        CHECK(hub.peers().empty());

        const control::ConnectionId c2 = hub.agent_connected(make_hello("inc-opt-2"), std::make_shared<DummyLink>());
        CHECK(c2 != 0 && c2 != c1);
        expect_rejected(c2, "", PeerStopRejection::ConnectionMismatch);
        expect_rejected(c2, "inc-opt-2", PeerStopRejection::ConnectionMismatch);

        hub.agent_disconnected(c2);
        CHECK(hub.forget_peer("B"));
        const control::ConnectionId c3 = hub.agent_connected(make_hello("inc-opt-3"), std::make_shared<DummyLink>());
        CHECK(c3 != 0 && c3 != c2);
        expect_rejected(c3, "", PeerStopRejection::ConnectionMismatch);
        expect_rejected(c3, "inc-opt-3", PeerStopRejection::ConnectionMismatch);

        hub.agent_disconnected(c3);
        CHECK(hub.forget_peer("B"));
        const control::ConnectionId c4 = hub.agent_connected(make_hello("inc-opt-1"), std::make_shared<DummyLink>());
        CHECK(c4 != 0 && c4 != c3);
        expect_rejected(c4, "", PeerStopRejection::ConnectionMismatch);
        expect_rejected(c4, "inc-opt-1", PeerStopRejection::ConnectionMismatch);
        CHECK(!outcome.participants[1].exit.has_value());
    }
    else if (mode == OptionalLateStopMode::ForgetPeerSameGenerationReconnectAccepted)
    {
        hub.agent_values(c1, control::Snapshot{SimTime{} + 10ms, 1, {control::Value{1.0}}});
        CHECK(hub.peers().front().first_step == std::optional<SimTime>(SimTime{} + 10ms));
        hub.agent_disconnected(c1);
        CHECK(hub.forget_peer("B"));
        CHECK(hub.peers().empty());

        const control::ConnectionId c2 = hub.agent_connected(make_hello("inc-opt-1"), std::make_shared<DummyLink>());
        CHECK(c2 != 0 && c2 != c1);
        CHECK(!hub.peers().front().first_step.has_value());
        expect_rejected(c1, "", PeerStopRejection::ConnectionMismatch);
        expect_accepted_stop(c2, "", "inc-opt-1");
    }
    else if (mode == OptionalLateStopMode::UnregisteredPeerRejected)
    {
        // Peer B was NOT registered with retain_incarnation_history(): with_connected_peer reports
        // live_generation == 0 (unknown, never mistaken for generation 1), so active_inc.empty()
        // rejects Stop with ConnectionMismatch without closing B's child stdin.
        std::uint64_t seen_gen = 99;
        CHECK(hub.with_connected_peer("B", c1, "",
                                      [&](control::ConnectionId, std::string_view, std::uint64_t gen) { seen_gen = gen; }));
        CHECK_EQ(seen_gen, std::uint64_t{0});
        expect_rejected(c1, "", PeerStopRejection::ConnectionMismatch);
        expect_rejected(c1, "inc-opt-1", PeerStopRejection::ConnectionMismatch);
        CHECK(!outcome.participants[1].exit.has_value());

        hub.agent_disconnected(c1);
        CHECK(hub.forget_peer("B"));
        const control::ConnectionId c2 = hub.agent_connected(make_hello("inc-opt-1"), std::make_shared<DummyLink>());
        CHECK(c2 != 0 && c2 != c1);
        seen_gen = 99;
        CHECK(hub.with_connected_peer("B", c2, "",
                                      [&](control::ConnectionId, std::string_view, std::uint64_t gen) { seen_gen = gen; }));
        CHECK_EQ(seen_gen, std::uint64_t{0});
        expect_rejected(c2, "", PeerStopRejection::ConnectionMismatch);
        expect_rejected(c2, "inc-opt-1", PeerStopRejection::ConnectionMismatch);
        CHECK(!outcome.participants[1].exit.has_value());
    }
    else if (mode == OptionalLateStopMode::FirstConnectIdOnlyAccepted)
    {
        expect_accepted_stop(c1, "", "inc-opt-1");
    }
    else
    {
        expect_accepted_stop(c1, "inc-opt-1", "inc-opt-1");
    }

    controller.resume();
    watcher.join();
    static_cast<void>(watch.settle(controller, watched));
    if (peerB)
    {
        peerB->stop("done");
        peerB.reset();
    }
    peerA.stop("done");

    std::exception_ptr cleanup_error;
    participants.end_children(false, 0, cleanup_error);
    CHECK(!cleanup_error);
    CHECK(watched.result.end == WatchEnd::Ended);
    CHECK(outcome.end.simulation == SimulationEnd::ReachedStopAt);
    CHECK(outcome.end.failed_participant.empty());
}

enum class HubFaultCase
{
    TargetBError,
    TargetBErrorThrowingOnDecision,
    OtherRequiredAErrorWithStaleBConn,
};

struct FindingHookEvents final : RunEvents
{
    std::function<void(const config::Finding&)> on_finding;
    std::function<void(const std::string&, const std::string&)> on_log;
    void registry(const std::string&) override {}
    void control_server(const std::string&, bool, bool) override {}
    void participant(const std::string&, ParticipantState) override {}
    void participant_not_started(const std::string&, const std::string&) override {}
    void participant_failed(const std::string&, std::string_view, const std::string&) override {}
    void participant_started(const std::string&, long, const std::vector<std::string>&, const std::string&) override {}
    void participant_ended(const std::string&, const process::ExitStatus&) override {}
    void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&, const std::string&,
                            const std::vector<std::pair<std::string, std::string>>&) override
    {
    }
    void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
    void scenario_step(const scenario::ScenarioStepRun&) override {}
    void log(const std::string& source, const std::string& line) override
    {
        if (on_log)
        {
            on_log(source, line);
        }
    }
    void can_status(std::string_view, const std::vector<std::string>&) override {}
    void can_batch(const std::vector<std::string>&, std::span<const CapturedCanFrame>) override {}
    void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                     const std::vector<std::pair<std::string, std::uint64_t>>&) override
    {
    }
    void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
    void finding(const std::string&, const config::Finding& f) override
    {
        if (on_finding)
        {
            on_finding(f);
        }
    }
    void time(const TimeEvent&) override {}
    [[nodiscard]] std::size_t waiting_events() const override { return 0; }
};

void check_hub_disconnect_preceding_fault(HubFaultCase mode)
{
    using vehicle_sil::test::scaled_timeout;

    struct DecisionBoom final : std::runtime_error
    {
        DecisionBoom() : std::runtime_error("decision callback boom") {}
    };

    const bool target_b = mode != HubFaultCase::OtherRequiredAErrorWithStaleBConn;
    const bool throw_on_decision = mode == HubFaultCase::TargetBErrorThrowingOnDecision;

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"A", "B"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    options.autonomous_participants = true;
    SimulationController controller(options);

    auto pA = vehicle_sil::unit::coordinated_options("A", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pA.lifecycle_mode = LifecycleMode::Autonomous;
    pA.wait_for_controller_ready = options.participant_name;
    ParticipantRuntime peerA(pA);
    peerA.set_step_handler([](SimTime, SimDuration) {});

    auto pB = vehicle_sil::unit::coordinated_options("B", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pB.lifecycle_mode = LifecycleMode::Autonomous;
    pB.wait_for_controller_ready = options.participant_name;
    auto peerB = std::make_unique<ParticipantRuntime>(pB);
    peerB->set_step_handler([](SimTime, SimDuration) {});

    control::Agent agentB;
    agentB.output("x", [] { return 1.0; });
    agentB.complete_schema();
    control_silkit::AgentTransportOptions agent_opts;
    agent_opts.step = 10ms;
    auto agent_tx = std::make_unique<control_silkit::AgentTransport>(agentB, *peerB, agent_opts);

    struct TempDir
    {
        std::filesystem::path path;
        TempDir()
        {
            do
            {
                path = std::filesystem::temp_directory_path() /
                       ("vehicle-sil-watch-hub-fault-" + std::to_string(std::random_device{}()));
            } while (!std::filesystem::create_directory(path));
        }
        ~TempDir()
        {
            std::error_code ignored;
            std::filesystem::remove_all(path, ignored);
        }
    } const temp_dir;

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    {
        ParticipantConfig a;
        a.name = "A";
        a.required = true;
        a.manual = true;
        a.describe = false;
        check.config->participants.push_back(a);
        check.participants.emplace_back();
    }
    {
        ParticipantConfig b;
        b.name = "B";
        b.required = true;
        b.describe = true;
        b.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "b_ready\n", "--read-stdin", "--exit", "0", "--uri",
                     "{registry_uri}"};
        check.config->participants.push_back(b);
        ParticipantResult cb;
        cb.status = ParticipantStatus::NotChecked;
        cb.executable = VEHICLE_SIL_PROCESS_HELPER;
        check.participants.push_back(cb);
    }
    {
        ParticipantConfig opt;
        opt.name = "Opt";
        opt.required = false;
        opt.describe = false;
        opt.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "opt_ready\n", "--exit", "7", "--uri", "{registry_uri}"};
        check.config->participants.push_back(opt);
        ParticipantResult co;
        co.status = ParticipantStatus::NotChecked;
        co.executable = VEHICLE_SIL_PROCESS_HELPER;
        check.participants.push_back(co);
    }

    RunLimits limits;
    limits.poll = 20ms;
    RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{}, limits);
    plan.autonomous_batch_start = true;
    plan.stop_at_ms = 30;
    plan.stop_timeout_ms = static_cast<int>(scaled_timeout(10s).count());

    std::mutex out_mu;
    std::condition_variable out_cv;
    bool b_ready = false;
    RunObservers observers;

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/true, {}, false);
    controls.set_time_lock({});
    attach_controller(controls.time(), controller, 10, std::nullopt);
    RunOutcome outcome = planned_outcome(plan);
    outcome.end.stop_timeout_ms = plan.stop_timeout_ms;

    FindingHookEvents events;
    events.on_log = [&](const std::string& source, const std::string& line) {
        if (source == "B" && line.find("b_ready") != std::string::npos)
        {
            {
                const std::lock_guard lock(out_mu);
                b_ready = true;
            }
            out_cv.notify_all();
        }
    };
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutput output(ctx);
    RunControl control(ctx, output);
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
    RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome,
                   {}, &control.hub());

    CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
    {
        std::unique_lock lock(out_mu);
        CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return b_ready; }));
    }

    vehicle_sil::unit::start_together(controller, {&peerA, peerB.get()}, scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto l = transport.link("B");
            return l && l->state == control_silkit::LinkState::Connected && l->connection_id != 0 &&
                   !l->incarnation.empty();
        },
        30s));
    const auto b_link = transport.link("B");
    CHECK(b_link.has_value());
    const control::ConnectionId b_conn_id = b_link->connection_id;
    const std::string b_inc = b_link->incarnation;
    participants.record_startup_incarnation(1, b_inc);

    controls.set_phase(Phase::Running);
    RunControlsAccess::open_peer_stop_intake(controls);

    bool injected = false;
    bool decision_seen = false;
    bool complete_seen = false;
    PeerStopDecision observed_decision;
    PeerStopOutcome observed_outcome;
    std::string failed_at_decision;

    // Opt's abnormal post-start reap calls notes_.publish_findings() strictly AFTER observe_left()
    // and strictly BEFORE RunWatch processes pending peer stop requests on the same tick.
    events.on_finding = [&](const config::Finding&) {
        if (injected)
        {
            return;
        }
        injected = true;
        if (target_b)
        {
            peerB->report_failure("simulated SIL Kit error on B");
            CHECK(vehicle_sil::unit::eventually(
                [&] {
                    const auto latest = control.hub().latest_of({"B"});
                    return controller.failed_participant() == std::optional<std::string>("B") && !latest.empty() &&
                           !latest.front().connected;
                },
                30s));
        }
        else
        {
            peerA.report_failure("simulated SIL Kit error on A");
            CHECK(vehicle_sil::unit::eventually(
                [&] { return controller.failed_participant() == std::optional<std::string>("A"); }, 30s));
        }
        PeerStopRequest req;
        req.participant = "B";
        req.connection_id = target_b ? b_conn_id : (b_conn_id + 99);
        req.incarnation = target_b ? b_inc : std::string{};
        req.on_decision = [&](const PeerStopDecision& d) {
            decision_seen = true;
            observed_decision = d;
            failed_at_decision = outcome.end.failed_participant;
            if (throw_on_decision)
            {
                throw DecisionBoom();
            }
        };
        req.on_complete = [&](const PeerStopOutcome& o) {
            complete_seen = true;
            observed_outcome = o;
        };
        CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);
    };

    bool caught_boom = false;
    RunWatch::Watched watched;
    try
    {
        watched = watch.watch(controller);
    }
    catch (const DecisionBoom&)
    {
        caught_boom = true;
    }

    if (throw_on_decision)
    {
        controller.abort();
    }
    else
    {
        static_cast<void>(watch.settle(controller, watched));
    }

    agent_tx.reset();
    peerB->stop("done");
    peerB.reset();
    peerA.stop("done");

    std::exception_ptr cleanup_error;
    participants.end_children(false, 0, cleanup_error);
    CHECK(!cleanup_error);

    const std::string expected_failed = target_b ? "B" : "A";
    CHECK(injected);
    CHECK(decision_seen);
    CHECK(caught_boom == throw_on_decision);
    CHECK(!observed_decision.accepted);
    CHECK(observed_decision.rejection == PeerStopRejection::PrecedingFault);
    CHECK(observed_decision.detail.find("'" + expected_failed + "'") != std::string::npos);
    CHECK(failed_at_decision == expected_failed);
    CHECK(outcome.end.failed_participant == expected_failed);
    if (!throw_on_decision)
    {
        CHECK(complete_seen);
        CHECK(observed_outcome.completion == PeerStopCompletion::Rejected);
        CHECK(watched.result.end == WatchEnd::Failed);
    }
}

} // namespace

TEST_CASE(run_watch_optional_late_connect_individual_stop_generation_guard)
{
    check_optional_late_connect_stop(OptionalLateStopMode::ReplacementAndAbaRejected);
    check_optional_late_connect_stop(OptionalLateStopMode::SameGenerationReconnectAccepted);
    check_optional_late_connect_stop(OptionalLateStopMode::ForgetPeerReplacementAndAbaRejected);
    check_optional_late_connect_stop(OptionalLateStopMode::ForgetPeerSameGenerationReconnectAccepted);
    check_optional_late_connect_stop(OptionalLateStopMode::FirstConnectIdOnlyAccepted);
    check_optional_late_connect_stop(OptionalLateStopMode::FirstConnectExplicitIncarnationAccepted);
    check_optional_late_connect_stop(OptionalLateStopMode::UnregisteredPeerRejected);
}

TEST_CASE(run_watch_individual_stop_hub_disconnect_preserves_preceding_fault)
{
    check_hub_disconnect_preceding_fault(HubFaultCase::TargetBError);
    check_hub_disconnect_preceding_fault(HubFaultCase::TargetBErrorThrowingOnDecision);
    check_hub_disconnect_preceding_fault(HubFaultCase::OtherRequiredAErrorWithStaleBConn);
}

namespace {

enum class ExitFaultPrecedenceMode
{
    OptionalPreCheckWithRequiredFault,
    OptionalPostGateUnmatchedHubWithRequiredFault,
    OptionalInsideHubGateExitWithRequiredFault,
    RequiredMismatchWindowExit,
    UnwindBeforeScanWithRequiredFault,
    OptionalExitHealthyAtPreCheck,
    OptionalExitHealthyAtPostGateUnmatchedHub,
};

void check_child_exit_and_preceding_fault_order(ExitFaultPrecedenceMode mode, bool throw_on_decision)
{
    using vehicle_sil::detail::StartProbe;
    using vehicle_sil::detail::StartProbePoint;
    using vehicle_sil::test::scaled_timeout;

    struct DecisionBoom final : std::runtime_error
    {
        DecisionBoom() : std::runtime_error("decision callback boom") {}
    };
    struct DummyLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    const auto kill_and_wait_os_exit = [](long pid, [[maybe_unused]] unsigned code = 7) {
        CHECK(pid > 0);
#ifdef _WIN32
        HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
        CHECK(h != nullptr);
        CHECK(TerminateProcess(h, code) != 0);
        CHECK(WaitForSingleObject(h, static_cast<DWORD>(scaled_timeout(30s).count())) == WAIT_OBJECT_0);
        CloseHandle(h);
#else
        CHECK(::kill(static_cast<pid_t>(pid), SIGTERM) == 0);
#ifdef __linux__
        CHECK(vehicle_sil::unit::eventually(
            [pid] {
                std::ifstream stat("/proc/" + std::to_string(pid) + "/stat");
                std::string content;
                std::getline(stat, content);
                const std::size_t rparen = content.rfind(')');
                return rparen != std::string::npos && rparen + 2 < content.size() && content[rparen + 2] == 'Z';
            },
            30s));
#else
        CHECK(vehicle_sil::unit::eventually([pid] { return ::kill(static_cast<pid_t>(pid), 0) != 0; }, 30s));
#endif
#endif
    };
    const auto read_pid = [](const std::filesystem::path& file) {
        long pid = 0;
        std::ifstream in(file);
        in >> pid;
        CHECK(pid > 0);
        return pid;
    };

    const bool b_required = mode == ExitFaultPrecedenceMode::RequiredMismatchWindowExit;
    const bool healthy_optional = mode == ExitFaultPrecedenceMode::OptionalExitHealthyAtPreCheck ||
                                  mode == ExitFaultPrecedenceMode::OptionalExitHealthyAtPostGateUnmatchedHub;
    const bool unwind_before_scan = mode == ExitFaultPrecedenceMode::UnwindBeforeScanWithRequiredFault;
    const bool inject_in_gate = mode == ExitFaultPrecedenceMode::OptionalPostGateUnmatchedHubWithRequiredFault ||
                                mode == ExitFaultPrecedenceMode::OptionalInsideHubGateExitWithRequiredFault ||
                                mode == ExitFaultPrecedenceMode::RequiredMismatchWindowExit ||
                                mode == ExitFaultPrecedenceMode::OptionalExitHealthyAtPostGateUnmatchedHub;
    const bool use_stale_conn = mode == ExitFaultPrecedenceMode::OptionalPostGateUnmatchedHubWithRequiredFault ||
                                mode == ExitFaultPrecedenceMode::OptionalExitHealthyAtPostGateUnmatchedHub;

    std::atomic<bool> arm_gate_probe{false};
    std::function<void()> on_gate_probe;
    const StartProbe probe = [&](StartProbePoint point) {
        if (point == StartProbePoint::BeforeIndividualStopGate &&
            arm_gate_probe.exchange(false, std::memory_order_acq_rel) && on_gate_probe)
        {
            on_gate_probe();
        }
    };
    vehicle_sil::detail::set_start_probe(&probe);
    struct ResetProbe
    {
        ~ResetProbe() { vehicle_sil::detail::set_start_probe(nullptr); }
    } const reset_probe;

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = b_required ? std::vector<std::string>{"A", "B"} : std::vector<std::string>{"A"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    options.stop_at = 30ms;
    options.autonomous_participants = true;
    SimulationController controller(options);

    auto pA = vehicle_sil::unit::coordinated_options("A", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pA.lifecycle_mode = LifecycleMode::Autonomous;
    pA.wait_for_controller_ready = options.participant_name;
    ParticipantRuntime peerA(pA);
    peerA.set_step_handler([](SimTime, SimDuration) {});

    auto pB = vehicle_sil::unit::coordinated_options("B", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
    pB.lifecycle_mode = LifecycleMode::Autonomous;
    pB.wait_for_controller_ready = options.participant_name;
    auto peerB = std::make_unique<ParticipantRuntime>(pB);
    peerB->set_step_handler([](SimTime, SimDuration) {});

    std::unique_ptr<ParticipantRuntime> peerC;
    if (healthy_optional)
    {
        auto pC = vehicle_sil::unit::coordinated_options("C", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
        pC.lifecycle_mode = LifecycleMode::Autonomous;
        pC.wait_for_controller_ready = options.participant_name;
        peerC = std::make_unique<ParticipantRuntime>(pC);
        peerC->set_step_handler([](SimTime, SimDuration) {});
    }

    struct TempDir
    {
        std::filesystem::path path;
        TempDir()
        {
            do
            {
                path = std::filesystem::temp_directory_path() /
                       ("vehicle-sil-watch-exit-prec-" + std::to_string(std::random_device{}()));
            } while (!std::filesystem::create_directory(path));
        }
        ~TempDir()
        {
            std::error_code ignored;
            std::filesystem::remove_all(path, ignored);
        }
    } const temp_dir;
    const std::filesystem::path pid_b_file = temp_dir.path / "B.pid";

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    {
        ParticipantConfig a;
        a.name = "A";
        a.required = true;
        a.manual = true;
        a.describe = false;
        check.config->participants.push_back(a);
        check.participants.emplace_back();
    }
    {
        ParticipantConfig b;
        b.name = "B";
        b.required = b_required;
        b.describe = true;
        b.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", pid_b_file.string(), "--on-stop", "7", "--out",
                     "b_ready\n", "--read-stdin", "--exit", "0", "--uri", "{registry_uri}"};
        check.config->participants.push_back(b);
        ParticipantResult cb;
        cb.status = ParticipantStatus::NotChecked;
        cb.executable = VEHICLE_SIL_PROCESS_HELPER;
        cb.ecu.emplace();
        cb.ecu->description.name = "B";
        cb.ecu->description.control.emplace();
        cb.ecu->description.control->transport = "silkit";
        cb.ecu->description.control->wire_version = control::wire::kVersion;
        check.participants.push_back(cb);
    }
    if (!unwind_before_scan)
    {
        ParticipantConfig opt;
        opt.name = "Opt";
        opt.required = false;
        opt.describe = false;
        opt.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "opt_ready\n", "--exit", "7", "--uri", "{registry_uri}"};
        check.config->participants.push_back(opt);
        ParticipantResult co;
        co.status = ParticipantStatus::NotChecked;
        co.executable = VEHICLE_SIL_PROCESS_HELPER;
        check.participants.push_back(co);
    }
    if (healthy_optional)
    {
        ParticipantConfig c;
        c.name = "C";
        c.required = false;
        c.describe = true;
        c.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "c_ready\n", "--read-stdin", "--exit", "0", "--uri",
                     "{registry_uri}"};
        check.config->participants.push_back(c);
        ParticipantResult cc;
        cc.status = ParticipantStatus::NotChecked;
        cc.executable = VEHICLE_SIL_PROCESS_HELPER;
        cc.ecu.emplace();
        cc.ecu->description.name = "C";
        cc.ecu->description.control.emplace();
        cc.ecu->description.control->transport = "silkit";
        cc.ecu->description.control->wire_version = control::wire::kVersion;
        check.participants.push_back(cc);
    }

    RunLimits limits;
    limits.poll = 20ms;
    RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{}, limits);
    plan.autonomous_batch_start = true;
    plan.stop_at_ms = 30;
    plan.stop_timeout_ms = static_cast<int>(scaled_timeout(10s).count());

    std::mutex out_mu;
    std::condition_variable out_cv;
    bool b_ready = false;
    bool c_ready = !healthy_optional;
    RunObservers observers;

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/true, {}, false);
    controls.set_time_lock({});
    attach_controller(controls.time(), controller, 10, std::nullopt);
    RunOutcome outcome = planned_outcome(plan);
    outcome.end.stop_timeout_ms = plan.stop_timeout_ms;

    FindingHookEvents events;
    events.on_log = [&](const std::string& source, const std::string& line) {
        if (source == "B" && line.find("b_ready") != std::string::npos)
        {
            {
                const std::lock_guard lock(out_mu);
                b_ready = true;
            }
            out_cv.notify_all();
        }
        if (source == "C" && line.find("c_ready") != std::string::npos)
        {
            {
                const std::lock_guard lock(out_mu);
                c_ready = true;
            }
            out_cv.notify_all();
        }
        if (unwind_before_scan && source == "B" && line.find("early_reader_boom") != std::string::npos)
        {
            throw DecisionBoom();
        }
    };

    control::Hub hub;
    hub.retain_incarnation_history("B");
    if (healthy_optional)
    {
        hub.retain_incarnation_history("C");
    }
    const auto make_hello = [](std::string peer, std::string inc) {
        control::PeerHello h;
        h.participant = std::move(peer);
        h.incarnation = std::move(inc);
        h.max_pending = 16;
        return h;
    };

    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
    RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome,
                   {}, &hub);

    CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
    {
        std::unique_lock lock(out_mu);
        CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return b_ready && c_ready; }));
    }
    const long pidB = read_pid(pid_b_file);

    std::vector<ParticipantRuntime*> peers = {&peerA, peerB.get()};
    if (peerC)
    {
        peers.push_back(peerC.get());
    }
    vehicle_sil::unit::start_together(controller, peers, scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

    control::ConnectionId b_conn = hub.agent_connected(make_hello("B", "inc-b-1"), std::make_shared<DummyLink>());
    participants.record_startup_incarnation(1, "inc-b-1");
    if (mode == ExitFaultPrecedenceMode::RequiredMismatchWindowExit)
    {
        b_conn = hub.agent_connected(make_hello("B", "inc-b-2"), std::make_shared<DummyLink>());
    }
    control::ConnectionId c_conn = 0;
    if (healthy_optional)
    {
        c_conn = hub.agent_connected(make_hello("C", "inc-c-1"), std::make_shared<DummyLink>());
        participants.record_startup_incarnation(3, "inc-c-1");
    }

    controls.set_phase(Phase::Running);
    RunControlsAccess::open_peer_stop_intake(controls);

    std::atomic<bool> injected{false};
    std::atomic<bool> decision_seen{false};
    std::atomic<bool> complete_seen{false};
    PeerStopDecision observed_decision;
    PeerStopOutcome observed_outcome;
    std::string failed_at_decision;
    std::promise<void> first_rejection_done;
    auto first_rejection_fut = first_rejection_done.get_future();

    const auto trigger_exit_and_fault = [&] {
        if (!unwind_before_scan)
        {
            kill_and_wait_os_exit(pidB);
        }
        if (!healthy_optional && !b_required)
        {
            peerA.report_failure("simulated SIL Kit error on A");
            CHECK(vehicle_sil::unit::eventually(
                [&] { return controller.failed_participant() == std::optional<std::string>("A"); }, 30s));
        }
    };

    on_gate_probe = trigger_exit_and_fault;

    const auto queue_stop_b = [&] {
        PeerStopRequest req;
        req.participant = "B";
        req.connection_id = use_stale_conn ? (b_conn + 99) : b_conn;
        req.on_decision = [&](const PeerStopDecision& d) {
            observed_decision = d;
            failed_at_decision = outcome.end.failed_participant;
            decision_seen.store(true, std::memory_order_release);
            if (throw_on_decision)
            {
                throw DecisionBoom();
            }
        };
        req.on_complete = [&](const PeerStopOutcome& o) {
            observed_outcome = o;
            complete_seen.store(true, std::memory_order_release);
            if (healthy_optional)
            {
                first_rejection_done.set_value();
            }
        };
        CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);
    };

    if (unwind_before_scan)
    {
        injected.store(true, std::memory_order_release);
        trigger_exit_and_fault();
        queue_stop_b();
        output.on_line(1, "early_reader_boom");
    }
    else
    {
        events.on_finding = [&](const config::Finding&) {
            if (injected.exchange(true, std::memory_order_acq_rel))
            {
                return;
            }
            if (inject_in_gate)
            {
                arm_gate_probe.store(true, std::memory_order_release);
            }
            else
            {
                trigger_exit_and_fault();
            }
            queue_stop_b();
        };
    }

    if (healthy_optional)
    {
        RunWatch::Watched watched;
        std::thread watcher([&] { watched = watch.watch(controller); });

        CHECK(first_rejection_fut.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        CHECK(injected.load(std::memory_order_acquire));
        CHECK(decision_seen.load(std::memory_order_acquire));
        CHECK(complete_seen.load(std::memory_order_acquire));
        CHECK(!observed_decision.accepted);
        CHECK(observed_decision.rejection == PeerStopRejection::TargetNotRunning);
        CHECK(observed_decision.detail.find("'B'") != std::string::npos);
        CHECK(failed_at_decision.empty());
        CHECK(outcome.end.failed_participant.empty());

        // Complete B's optional reap cleanly and verify the next valid operations succeed:
        // individually stopping healthy managed ECU C and running the simulation to stop_at_ms.
        hub.agent_disconnected(b_conn);
        peerB->stop("optional B exited");
        peerB.reset();
        controller.runtime().wake_waiters();

        std::promise<PeerStopDecision> c_dec_p;
        std::promise<PeerStopOutcome> c_comp_p;
        auto c_dec_f = c_dec_p.get_future();
        auto c_comp_f = c_comp_p.get_future();
        PeerStopRequest stop_c;
        stop_c.participant = "C";
        stop_c.connection_id = c_conn;
        stop_c.incarnation = "inc-c-1";
        stop_c.on_decision = [&](const PeerStopDecision& d) { c_dec_p.set_value(d); };
        stop_c.on_complete = [&](const PeerStopOutcome& o) { c_comp_p.set_value(o); };
        CHECK(controls.request_peer_stop(std::move(stop_c)).accepted_for_watch);
        controller.runtime().wake_waiters();

        CHECK(c_dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        const PeerStopDecision cd = c_dec_f.get();
        CHECK(cd.accepted);
        CHECK(cd.rejection == PeerStopRejection::None);
        hub.agent_disconnected(c_conn);
        peerC->stop("cooperative individual stop");
        peerC.reset();
        controller.runtime().wake_waiters();
        CHECK(c_comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        CHECK(c_comp_f.get().completion == PeerStopCompletion::Stopped);

        controller.resume();
        watcher.join();
        static_cast<void>(watch.settle(controller, watched));
        peerA.stop("done");

        std::exception_ptr cleanup_error;
        participants.end_children(false, 0, cleanup_error);
        CHECK(!cleanup_error);
        CHECK(watched.result.end == WatchEnd::Ended);
        CHECK(outcome.end.simulation == SimulationEnd::ReachedStopAt);
        CHECK(outcome.end.failed_participant.empty());
        return;
    }

    bool caught_boom = false;
    RunWatch::Watched watched;
    try
    {
        watched = watch.watch(controller);
    }
    catch (const DecisionBoom&)
    {
        caught_boom = true;
    }

    const bool expects_throw = throw_on_decision || unwind_before_scan;
    if (expects_throw)
    {
        controller.abort();
    }
    else
    {
        static_cast<void>(watch.settle(controller, watched));
    }

    if (peerB)
    {
        peerB->stop("done");
        peerB.reset();
    }
    peerA.stop("done");

    std::exception_ptr cleanup_error;
    participants.end_children(true, 0, cleanup_error);
    CHECK(!cleanup_error);

    const std::string expected_failed = b_required ? "B" : "A";
    CHECK(injected.load(std::memory_order_acquire));
    CHECK(decision_seen.load(std::memory_order_acquire));
    CHECK(caught_boom == expects_throw);
    CHECK(!observed_decision.accepted);
    CHECK(observed_decision.rejection == PeerStopRejection::PrecedingFault);
    CHECK(observed_decision.detail.find("'" + expected_failed + "'") != std::string::npos);
    CHECK(failed_at_decision == expected_failed);
    CHECK(outcome.end.failed_participant == expected_failed);
    if (!expects_throw)
    {
        CHECK(complete_seen.load(std::memory_order_acquire));
        CHECK(observed_outcome.completion == PeerStopCompletion::Rejected);
        CHECK(watched.result.end == WatchEnd::Failed);
    }
}

} // namespace

TEST_CASE(run_watch_optional_exit_and_mismatch_exit_preserve_preceding_faults)
{
    for (const bool throw_on_decision : {false, true})
    {
        check_child_exit_and_preceding_fault_order(ExitFaultPrecedenceMode::OptionalPreCheckWithRequiredFault,
                                                   throw_on_decision);
        check_child_exit_and_preceding_fault_order(
            ExitFaultPrecedenceMode::OptionalPostGateUnmatchedHubWithRequiredFault, throw_on_decision);
        check_child_exit_and_preceding_fault_order(ExitFaultPrecedenceMode::OptionalInsideHubGateExitWithRequiredFault,
                                                   throw_on_decision);
        check_child_exit_and_preceding_fault_order(ExitFaultPrecedenceMode::RequiredMismatchWindowExit,
                                                   throw_on_decision);
    }
    check_child_exit_and_preceding_fault_order(ExitFaultPrecedenceMode::UnwindBeforeScanWithRequiredFault, false);
    check_child_exit_and_preceding_fault_order(ExitFaultPrecedenceMode::OptionalExitHealthyAtPreCheck, false);
    check_child_exit_and_preceding_fault_order(ExitFaultPrecedenceMode::OptionalExitHealthyAtPostGateUnmatchedHub,
                                               false);
}

TEST_CASE(run_watch_shared_hub_registers_enabled_participants_for_incarnation_history)
{
    using vehicle_sil::test::scaled_timeout;

    struct DummyLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    // 1. Exercise real RunControl::shared_hub() with:
    //    - A (enabled, required, manual, empty variables)
    //    - OptPlain (enabled, optional, empty variables)
    //    - OptMapped (enabled, optional, non-empty variables)
    //    - DisabledPeer (enabled=false, non-empty variables -> NOT registered!)
    {
        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"A"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        options.stop_at = 30ms;
        options.autonomous_participants = true;
        SimulationController controller(options);

        auto pA = vehicle_sil::unit::coordinated_options("A", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
        pA.lifecycle_mode = LifecycleMode::Autonomous;
        pA.wait_for_controller_ready = options.participant_name;
        ParticipantRuntime peerA(pA);
        peerA.set_step_handler([](SimTime, SimDuration) {});

        auto pPlain =
            vehicle_sil::unit::coordinated_options("OptPlain", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
        pPlain.lifecycle_mode = LifecycleMode::Autonomous;
        pPlain.wait_for_controller_ready = options.participant_name;
        auto peerPlain = std::make_unique<ParticipantRuntime>(pPlain);
        peerPlain->set_step_handler([](SimTime, SimDuration) {});

        auto pMapped =
            vehicle_sil::unit::coordinated_options("OptMapped", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
        pMapped.lifecycle_mode = LifecycleMode::Autonomous;
        pMapped.wait_for_controller_ready = options.participant_name;
        auto peerMapped = std::make_unique<ParticipantRuntime>(pMapped);
        peerMapped->set_step_handler([](SimTime, SimDuration) {});

        struct TempDir
        {
            std::filesystem::path path;
            TempDir()
            {
                do
                {
                    path = std::filesystem::temp_directory_path() /
                           ("vehicle-sil-watch-shared-hub-" + std::to_string(std::random_device{}()));
                } while (!std::filesystem::create_directory(path));
            }
            ~TempDir()
            {
                std::error_code ignored;
                std::filesystem::remove_all(path, ignored);
            }
        } const temp_dir;

        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        {
            ParticipantConfig a;
            a.name = "A";
            a.enabled = true;
            a.required = true;
            a.manual = true;
            a.describe = false;
            check.config->participants.push_back(a);
            check.participants.emplace_back();
        }
        {
            ParticipantConfig plain;
            plain.name = "OptPlain";
            plain.enabled = true;
            plain.required = false;
            plain.describe = true;
            plain.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "plain_ready\n", "--read-stdin", "--exit", "0",
                             "--uri", "{registry_uri}"};
            CHECK(plain.variables.empty());
            check.config->participants.push_back(plain);
            ParticipantResult cp;
            cp.status = ParticipantStatus::NotChecked;
            cp.executable = VEHICLE_SIL_PROCESS_HELPER;
            cp.ecu.emplace();
            cp.ecu->description.name = "OptPlain";
            cp.ecu->description.control.emplace();
            cp.ecu->description.control->transport = "silkit";
            cp.ecu->description.control->wire_version = control::wire::kVersion;
            check.participants.push_back(cp);
        }
        {
            ParticipantConfig mapped;
            mapped.name = "OptMapped";
            mapped.enabled = true;
            mapped.required = false;
            mapped.describe = true;
            mapped.variables = {control::VariableMapping{.name = "mapped_x", .from = "x"}};
            mapped.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "mapped_ready\n", "--read-stdin", "--exit", "0",
                              "--uri", "{registry_uri}"};
            check.config->participants.push_back(mapped);
            ParticipantResult cm;
            cm.status = ParticipantStatus::NotChecked;
            cm.executable = VEHICLE_SIL_PROCESS_HELPER;
            cm.ecu.emplace();
            cm.ecu->description.name = "OptMapped";
            cm.ecu->description.control.emplace();
            cm.ecu->description.control->transport = "silkit";
            cm.ecu->description.control->wire_version = control::wire::kVersion;
            check.participants.push_back(cm);
        }
        {
            ParticipantConfig disabled;
            disabled.name = "DisabledPeer";
            disabled.enabled = false;
            disabled.required = false;
            disabled.describe = false;
            disabled.variables = {control::VariableMapping{.name = "disabled_x", .from = "x"}};
            check.config->participants.push_back(disabled);
            check.participants.emplace_back();
        }

        RunLimits limits;
        limits.poll = 20ms;
        RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{}, limits);
        plan.autonomous_batch_start = true;
        plan.stop_at_ms = 30;
        plan.stop_timeout_ms = static_cast<int>(scaled_timeout(10s).count());

        std::mutex out_mu;
        std::condition_variable out_cv;
        bool plain_ready = false;
        bool mapped_ready = false;
        RunObservers observers;
        observers.write_line = [&](std::string_view line) {
            if (line.find("[OptPlain] plain_ready") != std::string_view::npos)
            {
                {
                    const std::lock_guard lock(out_mu);
                    plain_ready = true;
                }
                out_cv.notify_all();
            }
            if (line.find("[OptMapped] mapped_ready") != std::string_view::npos)
            {
                {
                    const std::lock_guard lock(out_mu);
                    mapped_ready = true;
                }
                out_cv.notify_all();
            }
        };

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, false);
        controls.set_time_lock({});
        attach_controller(controls.time(), controller, 10, std::nullopt);
        RunOutcome outcome = planned_outcome(plan);
        outcome.end.stop_timeout_ms = plan.stop_timeout_ms;

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutput output(ctx);
        RunControl control(ctx, output);
        const std::shared_ptr<control::Hub> hub = control.shared_hub();
        RunSamples samples({}, {});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
        RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim,
                       outcome, {}, hub.get());

        control::Agent schema_agent;
        schema_agent.output("x", [] { return 1.0; });
        schema_agent.complete_schema();
        const auto make_hello = [&](std::string peer, std::string inc) {
            control::PeerHello h;
            h.participant = std::move(peer);
            h.incarnation = std::move(inc);
            h.schema = schema_agent.schema();
            h.max_pending = 16;
            return h;
        };
        const auto read_gen = [&](std::string_view peer, control::ConnectionId conn) {
            std::uint64_t seen_gen = 99;
            CHECK(hub->with_connected_peer(
                peer, conn, "", [&](control::ConnectionId, std::string_view, std::uint64_t gen) { seen_gen = gen; }));
            return seen_gen;
        };
        const auto find_peer = [&](std::string_view name) {
            const auto peers = hub->peers();
            const auto it = std::find_if(peers.begin(), peers.end(),
                                         [&](const control::PeerInfo& p) { return p.participant == name; });
            CHECK(it != peers.end());
            return *it;
        };

        auto sub = hub->subscribe(control::SubscriptionOptions{.values = false, .events = false, .operations = false});

        // Disabled and transient peers must NOT be registered by RunControl::shared_hub().
        {
            const control::ConnectionId d1 =
                hub->agent_connected(make_hello("DisabledPeer", "inc-dis-1"), std::make_shared<DummyLink>());
            CHECK_EQ(read_gen("DisabledPeer", d1), std::uint64_t{0});
            const control::PeerInfo dinfo = find_peer("DisabledPeer");
            CHECK(!dinfo.schema.empty() && dinfo.schema.front().name == "x");
            hub->agent_disconnected(d1);
            CHECK(hub->forget_peer("DisabledPeer"));

            const control::ConnectionId t1 =
                hub->agent_connected(make_hello("TransientPeer", "inc-tr-1"), std::make_shared<DummyLink>());
            CHECK_EQ(read_gen("TransientPeer", t1), std::uint64_t{0});
            hub->agent_disconnected(t1);
            CHECK(hub->forget_peer("TransientPeer"));
            static_cast<void>(sub->poll(0, 0ms));
        }

        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        {
            std::unique_lock lock(out_mu);
            CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return plain_ready && mapped_ready; }));
        }
        CHECK(participants.active_incarnation(1).empty());
        CHECK(participants.active_incarnation(2).empty());

        vehicle_sil::unit::start_together(controller, {&peerA, peerPlain.get(), peerMapped.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        controls.set_phase(Phase::Running);
        RunControlsAccess::open_peer_stop_intake(controls);

        RunWatch::Watched watched;
        std::thread watcher([&] { watched = watch.watch(controller); });

        const auto expect_rejected = [&](std::string name, std::size_t slot, control::ConnectionId conn_id,
                                         std::string inc, PeerStopRejection expected) {
            std::promise<PeerStopDecision> dec_p;
            std::promise<PeerStopOutcome> comp_p;
            auto dec_f = dec_p.get_future();
            auto comp_f = comp_p.get_future();
            bool can_stop_after = false;
            PeerStopRequest req;
            req.participant = std::move(name);
            req.connection_id = conn_id;
            req.incarnation = std::move(inc);
            req.on_decision = [&](const PeerStopDecision& d) { dec_p.set_value(d); };
            req.on_complete = [&](const PeerStopOutcome& o) {
                can_stop_after = participants.can_individually_stop(slot);
                comp_p.set_value(o);
            };
            CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);
            controller.runtime().wake_waiters();
            CHECK(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
            CHECK(comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
            const PeerStopDecision d = dec_f.get();
            const PeerStopOutcome o = comp_f.get();
            CHECK(!d.accepted);
            CHECK(d.rejection == expected);
            CHECK(o.completion == PeerStopCompletion::Rejected);
            CHECK(can_stop_after);
        };

        // OptMapped (enabled, non-empty p.variables): variable map applied, gen=1 -> ForgetPeer
        // removal notification & first_step reset -> replacement gen=2 & ABA gen=3 rejected
        // without closing child stdin.
        {
            const control::ConnectionId m1 =
                hub->agent_connected(make_hello("OptMapped", "inc-m-1"), std::make_shared<DummyLink>());
            CHECK_EQ(read_gen("OptMapped", m1), std::uint64_t{1});
            const control::PeerInfo minfo = find_peer("OptMapped");
            CHECK(!minfo.schema.empty() && minfo.schema.front().name == "mapped_x");
            hub->agent_values(m1, control::Snapshot{SimTime{} + 10ms, 1, {control::Value{1.0}}});
            CHECK(find_peer("OptMapped").first_step == std::optional<SimTime>(SimTime{} + 10ms));
            static_cast<void>(sub->poll(0, 0ms));

            hub->agent_disconnected(m1);
            CHECK(hub->forget_peer("OptMapped"));
            {
                const auto updates = sub->poll(0, 0ms);
                CHECK_EQ(updates.size(), std::size_t{1});
                const auto& pu = std::get<control::PeerUpdate>(updates.front());
                CHECK(pu.removed);
                CHECK(pu.peer.participant == "OptMapped");
            }

            const control::ConnectionId m2 =
                hub->agent_connected(make_hello("OptMapped", "inc-m-2"), std::make_shared<DummyLink>());
            CHECK_EQ(read_gen("OptMapped", m2), std::uint64_t{2});
            CHECK(!find_peer("OptMapped").first_step.has_value());
            expect_rejected("OptMapped", 2, m2, "", PeerStopRejection::ConnectionMismatch);
            expect_rejected("OptMapped", 2, m2, "inc-m-2", PeerStopRejection::ConnectionMismatch);
            CHECK(!outcome.participants[2].exit.has_value());

            hub->agent_disconnected(m2);
            CHECK(hub->forget_peer("OptMapped"));
            const control::ConnectionId m3 =
                hub->agent_connected(make_hello("OptMapped", "inc-m-1"), std::make_shared<DummyLink>());
            CHECK_EQ(read_gen("OptMapped", m3), std::uint64_t{3});
            expect_rejected("OptMapped", 2, m3, "", PeerStopRejection::ConnectionMismatch);
            expect_rejected("OptMapped", 2, m3, "inc-m-1", PeerStopRejection::ConnectionMismatch);
            CHECK(!outcome.participants[2].exit.has_value());
            static_cast<void>(sub->poll(0, 0ms));
        }

        // OptPlain (enabled, EMPTY p.variables): gen=1 -> ForgetPeer removal notification &
        // first_step reset -> same-generation reconnect stays gen=1 -> Stop succeeds!
        {
            const control::ConnectionId p1 =
                hub->agent_connected(make_hello("OptPlain", "inc-p-1"), std::make_shared<DummyLink>());
            CHECK_EQ(read_gen("OptPlain", p1), std::uint64_t{1});
            hub->agent_values(p1, control::Snapshot{SimTime{} + 10ms, 1, {control::Value{1.0}}});
            CHECK(find_peer("OptPlain").first_step == std::optional<SimTime>(SimTime{} + 10ms));
            static_cast<void>(sub->poll(0, 0ms));

            hub->agent_disconnected(p1);
            CHECK(hub->forget_peer("OptPlain"));
            {
                const auto updates = sub->poll(0, 0ms);
                CHECK_EQ(updates.size(), std::size_t{1});
                const auto& pu = std::get<control::PeerUpdate>(updates.front());
                CHECK(pu.removed);
                CHECK(pu.peer.participant == "OptPlain");
            }

            const control::ConnectionId p2 =
                hub->agent_connected(make_hello("OptPlain", "inc-p-1"), std::make_shared<DummyLink>());
            CHECK(p2 != p1);
            CHECK_EQ(read_gen("OptPlain", p2), std::uint64_t{1});
            CHECK(!find_peer("OptPlain").first_step.has_value());
            expect_rejected("OptPlain", 1, p1, "", PeerStopRejection::ConnectionMismatch);

            std::promise<PeerStopDecision> dec_p;
            std::promise<PeerStopOutcome> comp_p;
            auto dec_f = dec_p.get_future();
            auto comp_f = comp_p.get_future();
            PeerStopRequest req;
            req.participant = "OptPlain";
            req.connection_id = p2;
            req.on_decision = [&](const PeerStopDecision& d) { dec_p.set_value(d); };
            req.on_complete = [&](const PeerStopOutcome& o) { comp_p.set_value(o); };
            CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);
            controller.runtime().wake_waiters();

            CHECK(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
            const PeerStopDecision d = dec_f.get();
            CHECK(d.accepted);
            CHECK(d.rejection == PeerStopRejection::None);
            CHECK_EQ(d.connection_id, p2);
            CHECK(d.incarnation == "inc-p-1");

            hub->agent_disconnected(p2);
            peerPlain->stop("cooperative individual stop");
            peerPlain.reset();
            controller.runtime().wake_waiters();

            CHECK(comp_f.wait_for(scaled_timeout(30s)) == std::future_status::ready);
            const PeerStopOutcome o = comp_f.get();
            CHECK(o.completion == PeerStopCompletion::Stopped);
            CHECK(o.exit.has_value() && !o.exit->signal && o.exit->code == 0);
        }

        controller.resume();
        watcher.join();
        static_cast<void>(watch.settle(controller, watched));
        peerMapped->stop("done");
        peerMapped.reset();
        peerA.stop("done");

        std::exception_ptr cleanup_error;
        participants.end_children(false, 0, cleanup_error);
        CHECK(!cleanup_error);
        CHECK(watched.result.end == WatchEnd::Ended);
        CHECK(outcome.end.simulation == SimulationEnd::ReachedStopAt);
        CHECK(outcome.end.failed_participant.empty());
    }

    // 2. Preceding-fault preservation via real RunControl::shared_hub() with empty p.variables:
    //    required participant A fails before RunWatch processes OptPlain's pending stop.
    {
        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"A"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        options.stop_at = 30ms;
        options.autonomous_participants = true;
        SimulationController controller(options);

        auto pA = vehicle_sil::unit::coordinated_options("A", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
        pA.lifecycle_mode = LifecycleMode::Autonomous;
        pA.wait_for_controller_ready = options.participant_name;
        ParticipantRuntime peerA(pA);
        peerA.set_step_handler([](SimTime, SimDuration) {});

        auto pPlain =
            vehicle_sil::unit::coordinated_options("OptPlain", registry.uri, VirtualTimeOptions{10ms, std::nullopt});
        pPlain.lifecycle_mode = LifecycleMode::Autonomous;
        pPlain.wait_for_controller_ready = options.participant_name;
        auto peerPlain = std::make_unique<ParticipantRuntime>(pPlain);
        peerPlain->set_step_handler([](SimTime, SimDuration) {});

        struct TempDir
        {
            std::filesystem::path path;
            TempDir()
            {
                do
                {
                    path = std::filesystem::temp_directory_path() /
                           ("vehicle-sil-watch-shared-fault-" + std::to_string(std::random_device{}()));
                } while (!std::filesystem::create_directory(path));
            }
            ~TempDir()
            {
                std::error_code ignored;
                std::filesystem::remove_all(path, ignored);
            }
        } const temp_dir;

        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        {
            ParticipantConfig a;
            a.name = "A";
            a.enabled = true;
            a.required = true;
            a.manual = true;
            a.describe = false;
            check.config->participants.push_back(a);
            check.participants.emplace_back();
        }
        {
            ParticipantConfig plain;
            plain.name = "OptPlain";
            plain.enabled = true;
            plain.required = false;
            plain.describe = true;
            plain.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "plain_ready\n", "--read-stdin", "--exit", "0",
                             "--uri", "{registry_uri}"};
            check.config->participants.push_back(plain);
            ParticipantResult cp;
            cp.status = ParticipantStatus::NotChecked;
            cp.executable = VEHICLE_SIL_PROCESS_HELPER;
            cp.ecu.emplace();
            cp.ecu->description.name = "OptPlain";
            cp.ecu->description.control.emplace();
            cp.ecu->description.control->transport = "silkit";
            cp.ecu->description.control->wire_version = control::wire::kVersion;
            check.participants.push_back(cp);
        }

        RunLimits limits;
        limits.poll = 20ms;
        RunPlan plan = plan_run(check, nullptr, temp_dir.path, RunChoices{}, limits);
        plan.autonomous_batch_start = true;
        plan.stop_at_ms = 30;
        plan.stop_timeout_ms = static_cast<int>(scaled_timeout(10s).count());

        std::mutex out_mu;
        std::condition_variable out_cv;
        bool plain_ready = false;
        RunObservers observers;
        observers.write_line = [&](std::string_view line) {
            if (line.find("[OptPlain] plain_ready") != std::string_view::npos)
            {
                {
                    const std::lock_guard lock(out_mu);
                    plain_ready = true;
                }
                out_cv.notify_all();
            }
        };

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, false);
        controls.set_time_lock({});
        attach_controller(controls.time(), controller, 10, std::nullopt);
        RunOutcome outcome = planned_outcome(plan);
        outcome.end.stop_timeout_ms = plan.stop_timeout_ms;

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutput output(ctx);
        RunControl control(ctx, output);
        const std::shared_ptr<control::Hub> hub = control.shared_hub();
        RunSamples samples({}, {});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
        RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim,
                       outcome, {}, hub.get());

        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        {
            std::unique_lock lock(out_mu);
            CHECK(out_cv.wait_for(lock, scaled_timeout(30s), [&] { return plain_ready; }));
        }
        vehicle_sil::unit::start_together(controller, {&peerA, peerPlain.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        control::PeerHello h;
        h.participant = "OptPlain";
        h.incarnation = "inc-p-1";
        h.max_pending = 16;
        const control::ConnectionId p1 = hub->agent_connected(h, std::make_shared<DummyLink>());
        CHECK(p1 != 0);

        controls.set_phase(Phase::Running);
        RunControlsAccess::open_peer_stop_intake(controls);

        peerA.report_failure("simulated SIL Kit error on A");
        CHECK(vehicle_sil::unit::eventually(
            [&] { return controller.failed_participant() == std::optional<std::string>("A"); }, 30s));

        bool decision_seen = false;
        bool complete_seen = false;
        PeerStopDecision observed_decision;
        PeerStopOutcome observed_outcome;
        std::string failed_at_decision;
        PeerStopRequest req;
        req.participant = "OptPlain";
        req.connection_id = p1 + 99; // even stale connection must report PrecedingFault over ConnectionMismatch
        req.on_decision = [&](const PeerStopDecision& d) {
            decision_seen = true;
            observed_decision = d;
            failed_at_decision = outcome.end.failed_participant;
        };
        req.on_complete = [&](const PeerStopOutcome& o) {
            complete_seen = true;
            observed_outcome = o;
        };
        CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);

        const RunWatch::Watched watched = watch.watch(controller);
        static_cast<void>(watch.settle(controller, watched));

        peerPlain->stop("done");
        peerPlain.reset();
        peerA.stop("done");

        std::exception_ptr cleanup_error;
        participants.end_children(true, 0, cleanup_error);
        CHECK(!cleanup_error);

        CHECK(decision_seen);
        CHECK(complete_seen);
        CHECK(!observed_decision.accepted);
        CHECK(observed_decision.rejection == PeerStopRejection::PrecedingFault);
        CHECK(observed_decision.detail.find("'A'") != std::string::npos);
        CHECK(failed_at_decision == "A");
        CHECK(outcome.end.failed_participant == "A");
        CHECK(observed_outcome.completion == PeerStopCompletion::Rejected);
        CHECK(watched.result.end == WatchEnd::Failed);
    }
}
