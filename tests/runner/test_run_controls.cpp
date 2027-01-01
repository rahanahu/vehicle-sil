// SPDX-License-Identifier: MIT
//
// The controls of a run (RunControls) without the launcher: the phase they keep and tell, the
// stop requests they lend, the state they put together and the pacing of the run. The controls
// with the launcher's event stream, and the controls that a run makes for itself, are in
// tests/launch/test_run_controls.cpp.

#include "run_controls_support.hpp"
#include "test_harness.hpp"
#include "silkit_test_util.hpp"

#include "run_pacing.hpp"
#include "run_participants.hpp"
#include "time_commands_internal.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"

#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/run_controls.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <atomic>
#include <chrono>
#include <cstddef>
#include <filesystem>
#include <fstream>
#include <future>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <string_view>
#include <type_traits>
#include <thread>
#include <vector>


using namespace std::chrono_literals;
using vehicle_sil::runner::Command;
using vehicle_sil::runner::Entry;
using vehicle_sil::runner::Operation;
using vehicle_sil::runner::Pacing;
using vehicle_sil::runner::Phase;
using vehicle_sil::runner::RunControls;
using vehicle_sil::runner::RunState;
using vehicle_sil::runner::StopRequests;
using vehicle_sil::runner::TimeCommands;
using namespace vehicle_sil::runner::test::run_controls_support;

TEST_CASE(run_controls_lend_the_stop_requests_they_were_made_with)
{
    StopRequests stops;
    RunControls controls(stops);
    CHECK(&controls.stops() == &stops);
    stops.request(2);
    CHECK_EQ(controls.stops().count(), 1);
    controls.stops().request(15);
    CHECK_EQ(stops.count(), 2);
    CHECK_EQ(stops.first(), 2);
}

TEST_CASE(run_controls_keep_the_phase_before_they_tell_it)
{
    StopRequests stops;
    std::vector<Phase> told;
    RunControls* made = nullptr;
    RunControls::Observers observers;
    observers.on_phase = [&](Phase phase) {
        told.push_back(phase);
        CHECK(made->phase() == phase); // phase() has it when the observer hears of it
    };
    RunControls controls(stops, false, std::move(observers), false);
    made = &controls;
    CHECK(controls.phase() == Phase::Checking);
    CHECK(told.empty());
    for (const Phase phase : {Phase::Checking, Phase::Starting, Phase::Waiting, Phase::Running, Phase::Stopping, Phase::Ended})
    {
        controls.set_phase(phase);
        CHECK(controls.phase() == phase);
    }
    CHECK((told == std::vector<Phase>{Phase::Checking, Phase::Starting, Phase::Waiting, Phase::Running, Phase::Stopping,
                                     Phase::Ended}));
}

namespace {

/// What the controls tell, in the order they tell it: "phase <name>", "command <name> <accepted or
/// reason>", "state <phase> <allowed.pause: ok or reason>".
struct Sequence
{
    std::vector<std::string> told;

    RunControls::Observers observers()
    {
        RunControls::Observers out;
        out.on_phase = [this](Phase phase) { told.push_back(std::string("phase ") + vehicle_sil::runner::phase_name(phase)); };
        out.on_command = [this](const Command& c, std::string_view) {
            told.push_back("command " + c.name.value_or("") + " " + (c.accepted ? std::string("accepted") : c.reason));
        };
        out.on_state = [this](const RunState& s) {
            told.push_back(std::string("state ") + vehicle_sil::runner::phase_name(s.phase) + " " +
                           (s.allowed.pause.ok ? std::string("ok") : s.allowed.pause.reason));
        };
        return out;
    }
};

Command named(const std::string& name)
{
    Command c;
    c.name = name;
    c.accepted = true;
    return c;
}

} // namespace

TEST_CASE(the_phase_ended_ends_the_time_commands_before_it_is_told_whatever_came_before)
{
    // The configuration could not be read: no time lock, and the commands still wait.
    Sequence unread;
    StopRequests stops;
    RunControls waiting(stops, false, unread.observers(), false);
    waiting.set_phase(Phase::Checking);
    CHECK(waiting.time().apply(named("pause"), "stdin").pending);
    CHECK(waiting.time().apply(named("resume"), "control_server").pending);
    waiting.set_phase(Phase::Ended);
    CHECK((unread.told == std::vector<std::string>{"phase checking", "state checking ok", "state checking not-running",
                                                   "command pause not-running", "command resume not-running",
                                                   "phase ended", "state ended not-running"}));
    // The check failed: the lock came and decided the commands; the end is the same.
    Sequence failed;
    RunControls decided(stops, false, failed.observers(), false);
    decided.set_phase(Phase::Checking);
    CHECK(decided.time().apply(named("pause"), "stdin").pending);
    decided.set_time_lock({});
    decided.set_phase(Phase::Ended);
    CHECK((failed.told == std::vector<std::string>{"phase checking", "state checking ok", "command pause accepted",
                                                   "state checking ok", // paused now
                                                   "state checking not-running", "phase ended", "state ended not-running"}));
    // After the end, every time command is refused; a second end tells only its phase.
    for (RunControls* controls : {&waiting, &decided})
    {
        const Command late = controls->time().apply(named("pause"), "stdin");
        CHECK(!late.accepted && late.reason == "not-running");
        CHECK(controls->allowed(Operation::Resume, Entry::ControlServer).reason == "not-running");
    }
    const std::size_t before = failed.told.size();
    decided.set_phase(Phase::Ended);
    CHECK((std::vector<std::string>(failed.told.begin() + static_cast<std::ptrdiff_t>(before), failed.told.end()) ==
           std::vector<std::string>{"phase ended"}));
}

TEST_CASE(a_command_that_races_the_end_comes_before_the_phase_or_after_its_state)
{
    // A command applied on another thread while the run enters the phase ended (here: started by
    // the phase's observer, which then takes its time) waits for the phase, its event and its
    // state: the last state still follows the phase event.
    Sequence seq;
    StopRequests stops;
    std::thread racer;
    RunControls::Observers observers = seq.observers();
    RunControls* made = nullptr;
    observers.on_phase = [&seq, &racer, &made](Phase phase) {
        seq.told.push_back(std::string("phase ") + vehicle_sil::runner::phase_name(phase));
        if (phase == Phase::Ended)
        {
            racer = std::thread([&made] { static_cast<void>(made->time().apply(named("pause"), "stdin")); });
            std::this_thread::sleep_for(50ms); // time enough for the racer, if nothing held it back
        }
    };
    RunControls controls(stops, false, std::move(observers), false);
    made = &controls;
    controls.set_time_lock({});
    controls.set_phase(Phase::Checking);
    controls.set_phase(Phase::Ended);
    racer.join();
    CHECK((seq.told == std::vector<std::string>{"phase checking", "state checking ok", "state checking not-running",
                                                "phase ended", "state ended not-running", "command pause not-running"}));
}

TEST_CASE(run_controls_keep_whether_the_run_has_a_control_server)
{
    StopRequests stops;
    RunControls controls(stops);
    CHECK(!controls.control_server());
    controls.set_control_server(true);
    CHECK(controls.control_server());
}

TEST_CASE(phase_names_are_those_of_the_phase_events)
{
    using vehicle_sil::runner::phase_name;
    CHECK(std::string(phase_name(Phase::Checking)) == "checking");
    CHECK(std::string(phase_name(Phase::Starting)) == "starting");
    CHECK(std::string(phase_name(Phase::Waiting)) == "waiting");
    CHECK(std::string(phase_name(Phase::Running)) == "running");
    CHECK(std::string(phase_name(Phase::Stopping)) == "stopping");
    CHECK(std::string(phase_name(Phase::Ended)) == "ended");
}

TEST_CASE(the_state_names_the_first_stop_request_as_it_is_told_to)
{
    Told t;
    t.controls.set_stop_name([] { return std::string("SIGTERM"); });
    t.controls.publish();
    CHECK(t.states.back().stopped_by.empty()); // nothing has asked
    CHECK_EQ(t.states.back().stop_requests, 0);
    t.stops.request(15);
    t.controls.publish();
    CHECK(t.states.back().stopped_by == "SIGTERM");
}

TEST_CASE(the_state_of_a_run_with_a_scenario_refuses_what_only_a_control_server_has)
{
    Told t(false, true);
    t.controls.publish();
    const RunState s = t.states.back();
    CHECK(s.scenario);
    // Standard input's commands are taken, the run_until among them; the write is a control server's.
    CHECK(s.allowed.pause.ok && s.allowed.resume.ok && s.allowed.speed.ok && s.allowed.stop.ok);
    CHECK(!s.allowed.write.ok && s.allowed.write.reason == "scenario-running");
    CHECK(s.allowed.run_until == t.controls.allowed(Operation::RunUntil, Entry::Stdin));
    // A control server's clients get the same answers to the time commands (a write is refused them).
    CHECK(s.allowed.run_until == t.controls.allowed(Operation::RunUntil, Entry::ControlServer));
    CHECK(s.allowed.pause == t.controls.allowed(Operation::Pause, Entry::ControlServer));
    // The same answers as the rules give those entries.
    CHECK(s.allowed.write == t.controls.allowed(Operation::Write, Entry::ControlServer));
    CHECK(s.allowed.pause == t.controls.allowed(Operation::Pause, Entry::Stdin));
}

TEST_CASE(the_state_of_a_run_without_a_control_server_refuses_what_only_a_control_server_has)
{
    // Whether a scenario plays or not, and wherever the run stands: nothing can send a write, and
    // the state says so with one reason. What standard input takes (the run_until too) is as with
    // a control server.
    for (const bool scenario : {false, true})
    {
        Told t(false, scenario, false);
        Told with(false, scenario, true);
        const auto check = [&t, &with] {
            t.controls.publish();
            with.controls.publish();
            const RunState s = t.states.back();
            CHECK(!s.allowed.write.ok);
            CHECK(s.allowed.write.reason == "no-control-server");
            CHECK(s.allowed.write.message.find("write a variable") != std::string::npos);
            CHECK(!s.allowed.write.range && !s.allowed.write.caution);
            CHECK(s.allowed.write.message.find("write a variable") != std::string::npos);
            const RunState& other = with.states.back();
            CHECK(s.allowed.pause == other.allowed.pause && s.allowed.resume == other.allowed.resume &&
                  s.allowed.step == other.allowed.step && s.allowed.run_until == other.allowed.run_until &&
                  s.allowed.speed == other.allowed.speed &&
                  s.allowed.stop == other.allowed.stop);
            // The rules themselves answer as before: the state alone knows that the entry is not there.
            CHECK(other.allowed.write == t.controls.allowed(Operation::Write, Entry::ControlServer));
        };
        check();
        vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = std::chrono::milliseconds(10)};
        vehicle_sil::SimulationController controller(options);
        vehicle_sil::unit::InProcessRegistry other_registry;
        options.registry_uri = other_registry.uri;
        vehicle_sil::SimulationController other(options);
        vehicle_sil::runner::detail::attach_controller(t.controls.time(), controller, 10, std::optional<double>(1.0));
        vehicle_sil::runner::detail::attach_controller(with.controls.time(), other, 10, std::optional<double>(1.0));
        t.controls.set_phase(Phase::Running);
        with.controls.set_phase(Phase::Running);
        check();
        t.controls.time().detach();
        with.controls.time().detach();
        check();
    }
    // Controls that were told nothing have none.
    StopRequests stops;
    RunControls plain(stops);
    CHECK(plain.state().allowed.write.reason == "no-control-server");
}

TEST_CASE(the_state_says_the_hold_while_it_lasts)
{
    Told t(true);
    t.controls.publish();
    CHECK(t.states.back().paused); // it will stand still at 0
    CHECK(!t.states.back().paused_at_ms); // and does not yet
    CHECK(!t.states.back().holding);
    std::vector<bool> during;
    int asked = 0;
    const auto give_up = [&] {
        during.push_back(t.controls.state().holding);
        return ++asked >= 2;
    };
    CHECK(t.controls.time().hold_before_start(give_up, 1ms) == TimeCommands::Hold::GaveUp);
    CHECK((during == std::vector<bool>{true, true}));
    // Told when it began and when it ended.
    std::vector<bool> holding;
    for (const RunState& s : t.states)
    {
        holding.push_back(s.holding);
    }
    CHECK((holding == std::vector<bool>{false, true, false}));
    // While it holds it stands still at 0; before and after, it is to stand still and does not yet.
    CHECK(t.states.at(1).paused && t.states.at(1).paused_at_ms == std::optional<std::int64_t>{0});
    CHECK(t.states.at(2).paused && !t.states.at(2).paused_at_ms);
}

TEST_CASE(the_pacing_is_late_until_five_seconds_have_passed_without_a_late_step)
{
    using vehicle_sil::runner::detail::PacingWatch;
    using Clock = std::chrono::steady_clock;
    const Clock::time_point t0{};
    PacingWatch w;
    // Going at a speed, nothing late: on time.
    CHECK(w.look(t0, true, false, 0) == Pacing::OnTime);
    // The step that has not begun is too late: late, and for 5 s after the last such look.
    CHECK(w.look(t0 + 1s, true, true, 0) == Pacing::Late);
    CHECK(w.look(t0 + 2s, true, false, 0) == Pacing::Late);
    CHECK(w.look(t0 + 5999ms, true, false, 0) == Pacing::Late);
    CHECK(w.look(t0 + 6s, true, false, 0) == Pacing::OnTime);
    // A step that was late since the last look: late for 5 s from that look.
    CHECK(w.look(t0 + 10s, true, false, 1) == Pacing::Late);
    CHECK(w.look(t0 + 14s, true, false, 1) == Pacing::Late);
    CHECK(w.look(t0 + 14500ms, true, false, 2) == Pacing::Late); // another: 5 s from here
    CHECK(w.look(t0 + 19s, true, false, 2) == Pacing::Late);
    CHECK(w.look(t0 + 19500ms, true, false, 2) == Pacing::OnTime);
    // Nothing to keep up with (standing still, as fast as possible) forgets what was late; a step
    // counted meanwhile is not held against the time after.
    CHECK(w.look(t0 + 20s, true, true, 2) == Pacing::Late);
    CHECK(w.look(t0 + 21s, false, false, 3) == Pacing::NotPaced);
    CHECK(w.look(t0 + 22s, true, false, 3) == Pacing::OnTime);
    CHECK(std::string(vehicle_sil::runner::pacing_name(Pacing::NotPaced)) == "not-paced");
    CHECK(std::string(vehicle_sil::runner::pacing_name(Pacing::OnTime)) == "on-time");
    CHECK(std::string(vehicle_sil::runner::pacing_name(Pacing::Late)) == "late");
}

TEST_CASE(run_controls_tell_the_state_of_the_bridges_once_for_each_change)
{
    StopRequests stops;
    std::vector<RunState> told;
    RunControls::Observers observers;
    observers.on_state = [&](const RunState& state) { told.push_back(state); };
    RunControls controls(stops, false, std::move(observers), false);
    CHECK(controls.state().outside.empty());
    RunState::Outside bridge;
    bridge.network = "CAN";
    bridge.target = "can0";
    bridge.participant = "bridge.CAN";
    controls.set_outside({bridge});
    CHECK_EQ(told.size(), std::size_t{1});
    CHECK(told.back().outside.size() == 1 && told.back().outside.front() == bridge && told.back().outside.front().condition == "ok");
    // The same again tells nothing; a change does, and state() has it.
    controls.set_outside({bridge});
    controls.publish();
    CHECK_EQ(told.size(), std::size_t{1});
    bridge.condition = "interrupted";
    bridge.reasons = {"bus-off"};
    controls.set_outside({bridge});
    CHECK_EQ(told.size(), std::size_t{2});
    CHECK(told.back().rev == 2 && controls.state().outside.front().reasons == std::vector<std::string>({"bus-off"}));
}

TEST_CASE(hold_before_start_and_stop_wake_react_immediately_to_non_signal_stops)
{
    using Clock = std::chrono::steady_clock;
    using vehicle_sil::test::scaled_timeout;
    // Case 1: accepted stop command wakes hold_before_start and stop_wake immediately.
    {
        StopRequests stops;
        RunControls controls(stops, true);
        controls.set_time_lock({});
        std::atomic<int> wakes{0};
        controls.set_stop_wake([&wakes] { wakes.fetch_add(1, std::memory_order_relaxed); });

        std::promise<void> entered;
        auto enteredFuture = entered.get_future();
        TimeCommands::Hold result = TimeCommands::Hold::None;
        std::jthread holder([&] {
            result = controls.time().hold_before_start([&] { return stops.count() > 0; }, scaled_timeout(5s),
                                                       [&] { entered.set_value(); });
        });
        struct WakeHolderOnExit
        {
            StopRequests& stops;
            RunControls& controls;
            ~WakeHolderOnExit()
            {
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.time().wake_hold();
            }
        } const wake_holder{stops, controls};
        CHECK(enteredFuture.wait_for(scaled_timeout(2s)) == std::future_status::ready);
        std::this_thread::sleep_for(10ms);

        const auto t0 = Clock::now();
        const Command applied = controls.time().apply(
            named("stop"), "stdin", [&stops] { stops.request(vehicle_sil::runner::stop_source::kStopCommand); });
        CHECK(applied.accepted);
        holder.join();
        const auto elapsed = Clock::now() - t0;
        CHECK(result == TimeCommands::Hold::GaveUp);
        CHECK_EQ(wakes.load(), 1);
        // With poll = scaled_timeout(5s), a missing wake would wait the full poll.
        CHECK(elapsed < scaled_timeout(500ms));

        // Clearing stop_wake prevents further notifications on subsequent stops.
        controls.set_stop_wake({});
        stops.request(vehicle_sil::runner::stop_source::kStopCommand);
        controls.publish();
        CHECK_EQ(wakes.load(), 1);
    }

    // Case 2: supervisor stop (request + publish) wakes hold_before_start and stop_wake immediately.
    {
        StopRequests stops;
        RunControls controls(stops, true);
        controls.set_time_lock({});
        std::atomic<int> wakes{0};
        controls.set_stop_wake([&wakes] { wakes.fetch_add(1, std::memory_order_relaxed); });

        std::promise<void> entered;
        auto enteredFuture = entered.get_future();
        TimeCommands::Hold result = TimeCommands::Hold::None;
        std::jthread holder([&] {
            result = controls.time().hold_before_start([&] { return stops.count() > 0; }, scaled_timeout(5s),
                                                       [&] { entered.set_value(); });
        });
        struct WakeHolderOnExit
        {
            StopRequests& stops;
            RunControls& controls;
            ~WakeHolderOnExit()
            {
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.time().wake_hold();
            }
        } const wake_holder{stops, controls};
        CHECK(enteredFuture.wait_for(scaled_timeout(2s)) == std::future_status::ready);
        std::this_thread::sleep_for(10ms);

        const auto t0 = Clock::now();
        stops.request(vehicle_sil::runner::stop_source::kEndOfInput);
        controls.publish();
        holder.join();
        const auto elapsed = Clock::now() - t0;
        CHECK(result == TimeCommands::Hold::GaveUp);
        CHECK_EQ(wakes.load(), 1);
        CHECK(elapsed < scaled_timeout(500ms));
    }

    // Case 3: intervening tell() (e.g. set_outside() from a bridge thread) between stops.request()
    // and controls.publish() must not suppress the hold_before_start() wakeup.
    {
        StopRequests stops;
        RunControls controls(stops, true);
        controls.set_time_lock({});
        std::atomic<int> wakes{0};
        controls.set_stop_wake([&wakes] { wakes.fetch_add(1, std::memory_order_relaxed); });

        std::promise<void> entered;
        auto enteredFuture = entered.get_future();
        TimeCommands::Hold result = TimeCommands::Hold::None;
        std::jthread holder([&] {
            result = controls.time().hold_before_start([&] { return stops.count() > 0; }, scaled_timeout(5s),
                                                       [&] { entered.set_value(); });
        });
        struct WakeHolderOnExit
        {
            StopRequests& stops;
            RunControls& controls;
            ~WakeHolderOnExit()
            {
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.time().wake_hold();
            }
        } const wake_holder{stops, controls};
        CHECK(enteredFuture.wait_for(scaled_timeout(2s)) == std::future_status::ready);
        std::this_thread::sleep_for(10ms);

        const auto t0 = Clock::now();
        stops.request(vehicle_sil::runner::stop_source::kEndOfInput);
        RunState::Outside bridge;
        bridge.network = "CAN";
        bridge.target = "can0";
        bridge.participant = "bridge.CAN";
        controls.set_outside({bridge});
        controls.publish();
        holder.join();
        const auto elapsed = Clock::now() - t0;
        CHECK(result == TimeCommands::Hold::GaveUp);
        CHECK_EQ(wakes.load(), 1);
        CHECK(elapsed < scaled_timeout(500ms));
    }
}

TEST_CASE(run_controls_raise_to_and_stop_wake_ignore_duplicate_levels)
{
    using Clock = std::chrono::steady_clock;
    using vehicle_sil::test::scaled_timeout;
    StopRequests stops;
    RunControls controls(stops, true);
    controls.set_stop_name([&stops] { return vehicle_sil::runner::stop_source_name(stops.first()); });
    controls.set_time_lock({});
    std::atomic<int> wakes{0};
    controls.set_stop_wake([&wakes] { wakes.fetch_add(1, std::memory_order_relaxed); });

    std::promise<void> entered;
    auto enteredFuture = entered.get_future();
    TimeCommands::Hold result = TimeCommands::Hold::None;
    std::thread holder([&] {
        result = controls.time().hold_before_start([&] { return stops.count() > 0; }, scaled_timeout(5s),
                                                   [&] { entered.set_value(); });
    });
    CHECK(enteredFuture.wait_for(scaled_timeout(2s)) == std::future_status::ready);
    std::this_thread::sleep_for(10ms);

    namespace stop_level = vehicle_sil::runner::stop_level;
    const auto t0 = Clock::now();
    const Command first = controls.time().apply(named("stop"), "api", [&stops] {
        static_cast<void>(stops.raise_to(vehicle_sil::runner::stop_source::kStopCommand, stop_level::kGraceful));
    });
    CHECK(first.accepted);
    holder.join();
    const auto elapsed = Clock::now() - t0;
    CHECK(result == TimeCommands::Hold::GaveUp);
    CHECK_EQ(wakes.load(), 1);
    CHECK_EQ(controls.state().stop_requests, stop_level::kGraceful);
    CHECK(controls.state().stopped_by == "stop command");
    CHECK(elapsed < scaled_timeout(500ms));

    // Duplicate graceful raise_to does not fire stop_wake again.
    const Command dup1 = controls.time().apply(named("stop"), "api", [&stops] {
        static_cast<void>(stops.raise_to(vehicle_sil::runner::stop_source::kStopCommand, stop_level::kGraceful));
    });
    CHECK(dup1.accepted);
    CHECK_EQ(wakes.load(), 1);
    CHECK_EQ(controls.state().stop_requests, stop_level::kGraceful);

    // Escalation to force fires stop_wake once more.
    const Command force = controls.time().apply(named("stop"), "api", [&stops] {
        static_cast<void>(stops.raise_to(vehicle_sil::runner::stop_source::kStopCommand, stop_level::kForce));
    });
    CHECK(force.accepted);
    CHECK_EQ(wakes.load(), 2);
    CHECK_EQ(controls.state().stop_requests, stop_level::kForce);

    // Duplicate force raise_to does not fire stop_wake again.
    const Command dup2 = controls.time().apply(named("stop"), "api", [&stops] {
        static_cast<void>(stops.raise_to(vehicle_sil::runner::stop_source::kStopCommand, stop_level::kForce));
    });
    CHECK(dup2.accepted);
    CHECK_EQ(wakes.load(), 2);
    CHECK_EQ(controls.state().stop_requests, stop_level::kForce);
}

TEST_CASE(handover_from_scenario_atomically_pauses_unlocks_writes_and_fails_on_stop_or_detach)
{
    using namespace vehicle_sil;
    using vehicle_sil::runner::detail::attach_controller;
    using vehicle_sil::runner::detail::RunSamples;
    using vehicle_sil::runner::detail::TimeCommandsAccess;
    using vehicle_sil::runner::detail::TrafficPlan;
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::coordinated_options;
    using vehicle_sil::unit::InProcessRegistry;
    using vehicle_sil::unit::start_together;

    // 1. Atomic success: pauses guarded controller at P, sets handed_over + scenario_over_at_ms,
    // unlocks write_refusal(), clears guard, and calls samples.scenario_ends().
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .speed = std::nullopt};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});

        StopRequests stops;
        std::vector<RunState> states;
        RunControls::Observers obs;
        obs.on_state = [&](const RunState& s) { states.push_back(s); };
        RunControls controls(stops, /*start_paused=*/false, std::move(obs), /*scenario=*/true);
        controls.set_control_server(true);
        controls.set_time_lock({});
        controls.set_phase(Phase::Running);
        attach_controller(controls.time(), controller, 10, std::nullopt);
        controller.guard_from(SimTime{});
        start_together(controller, {peer.get()}, 30s);

        const auto guarded = controller.wait_guarded(scaled_timeout(10s));
        CHECK(guarded.has_value());
        CHECK(controls.write_refusal().has_value());
        CHECK(controls.write_refusal()->reason == vehicle_sil::runner::reason::kScenarioRunning);
        CHECK(!controls.state().handed_over);
        CHECK(!controls.state().scenario_over_at_ms.has_value());

        RunSamples samples({"Member"}, TrafficPlan{});
        samples.scenario_begins({"inc"});
        const std::atomic<bool> quit{false};
        CHECK(TimeCommandsAccess::handover_from_scenario(controls.time(), controller, stops, *guarded, quit, samples));

        CHECK(!controls.write_refusal().has_value());
        const RunState st = controls.state();
        CHECK(st.scenario);
        CHECK(st.handed_over);
        CHECK(st.paused);
        CHECK(st.allowed.write.ok);
        const std::int64_t at_ms = std::chrono::duration_cast<std::chrono::milliseconds>(guarded->time_since_epoch()).count();
        CHECK(st.scenario_over_at_ms == std::optional<std::int64_t>(at_ms));
        CHECK(st.paused_at_ms == std::optional<std::int64_t>(at_ms));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == guarded);
        CHECK(!states.empty() && states.back().handed_over && states.back().paused);

        controls.time().detach();
        controller.stop("done");
        peer->stop("done");
    }

    // 2. Refuses safely when stops > 0, quit == true, or detached == true (state stays untouched).
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .speed = std::nullopt};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});
        controller.guard_from(SimTime{});
        start_together(controller, {peer.get()}, 30s);
        const auto guarded = controller.wait_guarded(scaled_timeout(10s));
        CHECK(guarded.has_value());

        StopRequests stops;
        RunControls controls(stops, false, {}, true);
        controls.set_time_lock({});
        attach_controller(controls.time(), controller, 10, std::nullopt);
        RunSamples samples({"Member"}, TrafficPlan{});

        // quit == true
        const std::atomic<bool> quit_true{true};
        CHECK(!TimeCommandsAccess::handover_from_scenario(controls.time(), controller, stops, *guarded, quit_true, samples));
        CHECK(!controls.state().handed_over);

        // stops > 0
        const std::atomic<bool> quit_false{false};
        stops.request(vehicle_sil::runner::stop_source::kStopCommand);
        CHECK(!TimeCommandsAccess::handover_from_scenario(controls.time(), controller, stops, *guarded, quit_false, samples));
        CHECK(!controls.state().handed_over);

        // detached
        StopRequests clean_stops;
        RunControls detached_controls(clean_stops, false, {}, true);
        detached_controls.set_time_lock({});
        attach_controller(detached_controls.time(), controller, 10, std::nullopt);
        detached_controls.time().detach();
        CHECK(!TimeCommandsAccess::handover_from_scenario(detached_controls.time(), controller, clean_stops, *guarded,
                                                          quit_false, samples));
        CHECK(!detached_controls.state().handed_over);

        // time_locked (defense-in-depth)
        RunControls locked_controls(clean_stops, false, {}, true);
        locked_controls.set_time_lock(vehicle_sil::config::TimeLock{true, {}, {"Gateway"}});
        attach_controller(locked_controls.time(), controller, 10, std::nullopt);
        CHECK(!TimeCommandsAccess::handover_from_scenario(locked_controls.time(), controller, clean_stops, *guarded,
                                                          quit_false, samples));
        CHECK(!locked_controls.state().handed_over);
        CHECK(locked_controls.write_refusal().has_value());
        CHECK(locked_controls.write_refusal()->reason == vehicle_sil::runner::reason::kScenarioRunning);
        locked_controls.time().detach();

        controls.time().detach();
        controller.stop("done");
        peer->stop("done");
    }
}

TEST_CASE(run_controls_dynamic_scenario_submission_locking_completion_and_refusals)
{
    using namespace vehicle_sil::runner;
    using namespace vehicle_sil::scenario;

    // 1. allow_scenarios == false refuses with scenarios-not-allowed.
    {
        StopRequests stops;
        std::vector<std::string> cmd_events;
        RunControls::Observers obs;
        obs.on_command = [&](const Command& c, std::string_view source) {
            cmd_events.push_back(c.name.value_or("") + ":" + std::string(source) + ":" +
                                 (c.accepted ? "ok" : c.reason));
        };
        RunControls controls(stops, false, std::move(obs), false, /*allow_scenarios=*/false);
        DynamicScenarioRequest req;
        req.command_id = 1;
        req.yaml = "vehicle_sil_scenario: 2\nsteps: []\n";
        const Command r = controls.submit_dynamic_scenario(req, "stdin");
        CHECK(!r.accepted);
        CHECK(r.reason == reason::kScenariosNotAllowed);
        CHECK_EQ(cmd_events.size(), std::size_t{1});
        CHECK(cmd_events[0] == "run_scenario:stdin:scenarios-not-allowed");
    }

    // 2. Full lifecycle on allow_scenarios == true: not-set-up -> accept -> lock writes ->
    //    scenario-busy -> complete -> unlock writes -> accept second -> detach -> not-running.
    {
        StopRequests stops;
        std::vector<std::string> log;
        RunControls::Observers obs;
        obs.on_command = [&](const Command& c, std::string_view) {
            log.push_back("cmd:" + c.name.value_or("") + ":" + (c.accepted ? "ok" : c.reason));
        };
        obs.on_state = [&](const RunState& s) {
            log.push_back(std::string("state:scenario=") + (s.scenario ? "1" : "0") +
                          ":write=" + (s.allowed.write.ok ? "1" : "0"));
        };
        RunControls controls(stops, false, std::move(obs), false, /*allow_scenarios=*/true);
        controls.set_control_server(true);
        controls.set_time_lock({});

        DynamicScenarioRequest req;
        req.command_id = 10;
        req.yaml = "vehicle_sil_scenario: 2\nsteps: []\n";

        // Before handler is registered: not-set-up.
        const Command early = controls.submit_dynamic_scenario(req, "api");
        CHECK(!early.accepted);
        CHECK(early.reason == reason::kNotSetUp);
        CHECK(!controls.write_refusal().has_value());

        // Register handler.
        bool fail_prepare = false;
        std::vector<std::uint64_t> enqueued_ids;
        std::vector<vehicle_sil::config::Finding> observed_start_findings;
        RunControls::DynamicScenarioHandler handler;
        handler.prepare = [&](const DynamicScenarioRequest&, std::int64_t, std::optional<std::int64_t>) {
            PreparedDynamicScenario p;
            p.findings_file = "mixed.yaml";
            p.findings.push_back(vehicle_sil::config::Finding{
                vehicle_sil::config::Severity::Warning, "scenario-mixed-absent", "mixed step skipped", 3, "", ""});
            if (fail_prepare)
            {
                p.error = "mixed step skipped";
                return p;
            }
            ScenarioCheck check;
            check.file = "<inline>";
            check.scenario = Scenario{};
            p.check = std::move(check);
            return p;
        };
        handler.on_start = [&](std::uint64_t id, std::optional<std::int64_t>, const ScenarioCheck&,
                               const std::vector<vehicle_sil::config::Finding>& findings) {
            observed_start_findings = findings;
            log.push_back("start:#" + std::to_string(id));
        };
        handler.enqueue = [&](std::uint64_t id, ScenarioCheck) { enqueued_ids.push_back(id); };
        controls.set_dynamic_scenario_handler(std::move(handler));

        // Check failure returns scenario-check-failed with findings intact and leaves writes unlocked.
        fail_prepare = true;
        const Command bad = controls.submit_dynamic_scenario(req, "api");
        CHECK(!bad.accepted);
        CHECK(bad.reason == reason::kScenarioCheckFailed);
        CHECK_EQ(bad.findings.size(), std::size_t{1});
        CHECK(bad.findings[0].code == "scenario-mixed-absent");
        CHECK(bad.findings[0].line == 3);
        CHECK(bad.findings_file == "mixed.yaml");
        CHECK(!controls.write_refusal().has_value());

        // Valid submission locks writes, passes findings to on_start, and emits command -> state -> scenario_start.
        fail_prepare = false;
        log.clear();
        observed_start_findings.clear();
        const Command ok1 = controls.submit_dynamic_scenario(req, "api");
        CHECK(ok1.accepted);
        CHECK_EQ(observed_start_findings.size(), std::size_t{1});
        CHECK(observed_start_findings[0].code == "scenario-mixed-absent");
        CHECK(observed_start_findings[0].line == 3);
        CHECK(enqueued_ids == std::vector<std::uint64_t>{1});
        CHECK(controls.write_refusal().has_value());
        CHECK(controls.write_refusal()->reason == reason::kScenarioRunning);
        CHECK(controls.state().scenario);
        CHECK(!controls.state().handed_over);
        CHECK(!controls.state().allowed.write.ok);
        CHECK(log.size() == 3);
        CHECK(log[0] == "cmd:run_scenario:ok");
        CHECK(log[1] == "state:scenario=1:write=0");
        CHECK(log[2] == "start:#1");

        // Concurrent submission rejected with scenario-busy.
        const Command busy = controls.submit_dynamic_scenario(req, "api");
        CHECK(!busy.accepted);
        CHECK(busy.reason == reason::kScenarioBusy);

        // Complete emits scenario_result -> state(scenario=0, write=1) and unlocks writes.
        log.clear();
        controls.complete_dynamic_scenario([&] { log.push_back("result:#1"); });
        CHECK(!controls.write_refusal().has_value());
        CHECK(!controls.state().scenario);
        CHECK(controls.state().allowed.write.ok);
        CHECK(log.size() == 2);
        CHECK(log[0] == "result:#1");
        CHECK(log[1] == "state:scenario=0:write=1");

        // Second submission gets scenario_id = 2.
        const Command ok2 = controls.submit_dynamic_scenario(req, "api");
        CHECK(ok2.accepted);
        CHECK(enqueued_ids == (std::vector<std::uint64_t>{1, 2}));
        controls.complete_dynamic_scenario({});

        // After detach: not-running.
        controls.time().detach("it ended");
        const Command late = controls.submit_dynamic_scenario(req, "api");
        CHECK(!late.accepted);
        CHECK(late.reason == reason::kNotRunning);
    }

    // 3. enter_running_with_dynamic_scenario emits phase:running + state and invokes on_running
    //    before any concurrent submit_dynamic_scenario can be accepted.
    {
        StopRequests stops;
        std::vector<std::string> log;
        RunControls::Observers obs;
        obs.on_phase = [&](Phase p) { log.push_back(std::string("phase:") + phase_name(p)); };
        obs.on_state = [&](const RunState& s) {
            log.push_back(std::string("state:") + phase_name(s.phase) + ":scenario=" + (s.scenario ? "1" : "0"));
        };
        obs.on_command = [&](const Command& c, std::string_view) {
            log.push_back("cmd:" + c.name.value_or("") + ":" + (c.accepted ? "ok" : c.reason));
        };
        RunControls controls(stops, false, std::move(obs), false, /*allow_scenarios=*/true);
        controls.set_time_lock({});

        RunControls::DynamicScenarioHandler handler;
        handler.prepare = [](const DynamicScenarioRequest&, std::int64_t, std::optional<std::int64_t>) {
            PreparedDynamicScenario p;
            ScenarioCheck check;
            check.file = "<inline>";
            check.scenario = Scenario{};
            p.check = std::move(check);
            return p;
        };
        handler.on_start = [&](std::uint64_t id, std::optional<std::int64_t>, const ScenarioCheck&,
                               const std::vector<vehicle_sil::config::Finding>&) {
            log.push_back("start:#" + std::to_string(id));
        };

        std::thread concurrent_submit;
        controls.enter_running_with_dynamic_scenario(std::move(handler), [&] {
            concurrent_submit = std::thread([&] {
                DynamicScenarioRequest req;
                req.command_id = 1;
                req.yaml = "vehicle_sil_scenario: 2\nsteps: []\n";
                const Command res = controls.submit_dynamic_scenario(req, "stdin");
                CHECK(res.accepted);
            });
            std::this_thread::sleep_for(5ms);
            log.push_back("on_running");
        });
        concurrent_submit.join();
        CHECK(log.size() == 6);
        CHECK(log[0] == "phase:running");
        CHECK(log[1] == "state:running:scenario=0");
        CHECK(log[2] == "on_running");
        CHECK(log[3] == "cmd:run_scenario:ok");
        CHECK(log[4] == "state:running:scenario=1");
        CHECK(log[5] == "start:#1");
        controls.complete_dynamic_scenario({});
    }
}

TEST_CASE(time_epoch_increments_strictly_on_state_changing_transitions_only)
{
    using namespace vehicle_sil;
    using namespace vehicle_sil::runner;
    using namespace vehicle_sil::scenario;
    using vehicle_sil::runner::detail::attach_controller;
    using vehicle_sil::runner::detail::RunSamples;
    using vehicle_sil::runner::detail::TimeCommandsAccess;
    using vehicle_sil::runner::detail::TrafficPlan;
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::coordinated_options;
    using vehicle_sil::unit::InProcessRegistry;
    using vehicle_sil::unit::start_together;

    // 1. Pre-lock waiting queue (pending), speed, refused, set_time_lock, set_phase, set_outside,
    //    publish, attach, hold_before_start enter/exit, and dynamic scenario end do NOT increment time_epoch;
    //    pause, resume, step, run_until, stop, dynamic scenario begin, and first detach DO (+1 each).
    {
        StopRequests stops;
        std::vector<Command> recorded_cmds;
        RunControls::Observers obs;
        obs.on_command = [&](const Command& c, std::string_view) { recorded_cmds.push_back(c); };
        RunControls controls(stops, /*start_paused=*/true, std::move(obs), /*scenario=*/false, /*allow_scenarios=*/true);
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{0});
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{0});

        // Pre-lock pending command does not increment time_epoch.
        const Command pending_speed = controls.time().apply(named("speed"), "stdin");
        CHECK(pending_speed.pending);
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{0});

        // Pre-refused command before lock gets current epoch (0) and does not increment.
        const Command pre_refused =
            controls.time().apply(Command::refused(reason::kInvalidArgument, "bad", "step"), "stdin");
        CHECK(!pre_refused.accepted);
        CHECK(pre_refused.time_epoch == std::optional<std::uint64_t>(0));
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{0});

        // set_time_lock decides queued speed (+0), set_phase / set_outside / publish (+0).
        controls.set_time_lock({});
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{0});
        CHECK(recorded_cmds.back().name == std::optional<std::string>("speed"));
        CHECK(recorded_cmds.back().accepted);
        CHECK(recorded_cmds.back().time_epoch == std::optional<std::uint64_t>(0));
        controls.set_phase(Phase::Starting);
        controls.set_outside({});
        controls.publish();
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{0});

        // hold_before_start enter & exit via give_up: +0.
        int polls = 0;
        CHECK(controls.time().hold_before_start([&] { return ++polls >= 1; }, 1ms) == TimeCommands::Hold::GaveUp);
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{0});

        // Accepted pause: +1 (0 -> 1).
        const Command c_pause = controls.time().apply(named("pause"), "stdin");
        CHECK(c_pause.accepted);
        CHECK(c_pause.time_epoch == std::optional<std::uint64_t>(1));
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{1});

        // Accepted speed: +0 (stays 1).
        Command spd = named("speed");
        spd.speed = 2.0;
        const Command c_speed = controls.time().apply(spd, "stdin");
        CHECK(c_speed.accepted);
        CHECK(c_speed.time_epoch == std::optional<std::uint64_t>(1));
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{1});

        // Refused step (SettingUp): +0 (stays 1), command records epoch 1.
        Command stp = named("step");
        stp.ms = 10;
        const Command c_refused = controls.time().apply(stp, "stdin");
        CHECK(!c_refused.accepted);
        CHECK(c_refused.time_epoch == std::optional<std::uint64_t>(1));
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{1});

        // attach() does NOT increment time_epoch (stays 1).
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});
        attach_controller(controls.time(), controller, 10, std::nullopt);
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{1});

        start_together(controller, {peer.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{});
        // Natural stop at t=0 does NOT increment time_epoch (stays 1).
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{1});
        CHECK(controls.state().paused_at_ns == std::optional<std::int64_t>(0));

        // step (with matching if_time_epoch=1): +1 (1 -> 2), arrival at 10ms stays 2 (round-trip strictly +1).
        stp.if_time_epoch = 1;
        const Command c_step = controls.time().apply(stp, "stdin");
        CHECK(c_step.accepted);
        CHECK(c_step.time_epoch == std::optional<std::uint64_t>(2));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 10ms);
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{2});
        CHECK(controls.state().paused_at_ns == std::optional<std::int64_t>(10'000'000));

        // Stale if_time_epoch=1 is refused with epoch-mismatch (+0, stays 2).
        const Command c_stale = controls.time().apply(stp, "stdin");
        CHECK(!c_stale.accepted);
        CHECK(c_stale.reason == reason::kEpochMismatch);
        CHECK(c_stale.time_epoch == std::optional<std::uint64_t>(2));
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{2});

        // run_until: +1 (2 -> 3), arrival at 20ms stays 3.
        Command ru = named("run_until");
        ru.at_ms = 20;
        ru.if_time_epoch = 2;
        const Command c_ru = controls.time().apply(ru, "stdin");
        CHECK(c_ru.accepted);
        CHECK(c_ru.time_epoch == std::optional<std::uint64_t>(3));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 20ms);
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{3});
        CHECK(controls.state().paused_at_ns == std::optional<std::int64_t>(20'000'000));

        // Dynamic scenario refused (no handler): +0, records epoch 3.
        DynamicScenarioRequest dreq;
        dreq.yaml = "vehicle_sil_scenario: 2\nsteps: []\n";
        const Command d_refused = controls.submit_dynamic_scenario(dreq, "stdin");
        CHECK(!d_refused.accepted);
        CHECK(d_refused.time_epoch == std::optional<std::uint64_t>(3));
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{3});

        // Dynamic scenario begin (+1: 3 -> 4) and end (+0: stays 4, emits scenario=false).
        RunControls::DynamicScenarioHandler handler;
        handler.prepare = [](const DynamicScenarioRequest&, std::int64_t, std::optional<std::int64_t>) {
            PreparedDynamicScenario p;
            ScenarioCheck check;
            check.file = "<inline>";
            check.scenario = Scenario{};
            p.check = std::move(check);
            return p;
        };
        controls.set_dynamic_scenario_handler(std::move(handler));
        const Command d_ok = controls.submit_dynamic_scenario(dreq, "stdin");
        CHECK(d_ok.accepted);
        CHECK(d_ok.time_epoch == std::optional<std::uint64_t>(4));
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{4});
        CHECK(controls.state().scenario);
        controls.complete_dynamic_scenario({});
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{4});
        CHECK(!controls.state().scenario);
        // Completing again when not running: +0 (stays 4).
        controls.complete_dynamic_scenario({});
        CHECK_EQ(controls.state().time_epoch, std::uint64_t{4});

        // resume (+1: 4 -> 5), stop (+1: 5 -> 6).
        const Command c_resume = controls.time().apply(named("resume"), "stdin");
        CHECK(c_resume.accepted);
        CHECK(c_resume.time_epoch == std::optional<std::uint64_t>(5));
        const Command c_stop = controls.time().apply(named("stop"), "stdin");
        CHECK(c_stop.accepted);
        CHECK(c_stop.time_epoch == std::optional<std::uint64_t>(6));

        // First detach(): +1 (6 -> 7) and passes epoch 7 to on_detach; second detach(): +0 (stays 7).
        std::optional<std::uint64_t> detach_epoch;
        controls.time().set_on_detach([&](const ControllerSnapshot& snap) { detach_epoch = snap.time.time_epoch; });
        controls.time().detach("done");
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{7});
        CHECK(detach_epoch == std::optional<std::uint64_t>(7));
        controls.time().detach("again");
        CHECK_EQ(controls.time().time_epoch(), std::uint64_t{7});

        controller.stop("done");
        peer->stop("done");
    }

    // 2. handover_from_scenario() success increments time_epoch by +1.
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .speed = std::nullopt};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});

        StopRequests stops;
        RunControls controls(stops, false, {}, /*scenario=*/true);
        controls.set_time_lock({});
        attach_controller(controls.time(), controller, 10, std::nullopt);
        controller.guard_from(SimTime{});
        start_together(controller, {peer.get()}, scaled_timeout(30s));
        const auto guarded = controller.wait_guarded(scaled_timeout(10s));
        CHECK(guarded.has_value());

        const std::uint64_t before = controls.time().time_epoch();
        RunSamples samples({"Member"}, TrafficPlan{});
        samples.scenario_begins({"inc"});
        const std::atomic<bool> quit{false};
        CHECK(TimeCommandsAccess::handover_from_scenario(controls.time(), controller, stops, *guarded, quit, samples));
        CHECK_EQ(controls.time().time_epoch(), before + 1);
        CHECK_EQ(controls.state().time_epoch, before + 1);

        controls.time().detach();
        controller.stop("done");
        peer->stop("done");
    }

    // 3. Delayed conditional step across dynamic scenario end on a paused real controller:
    //    pre-start epoch E is rejected, post-start epoch E+1 remains valid after dynamic end
    //    (scenario=false emitted, no target reservation), advances epoch to E+2, and reusing E+1
    //    is rejected without side effects.
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});

        StopRequests stops;
        std::vector<RunState> states;
        RunControls::Observers obs;
        obs.on_state = [&](const RunState& st) { states.push_back(st); };
        RunControls controls(stops, /*start_paused=*/true, std::move(obs), /*scenario=*/false,
                             /*allow_scenarios=*/true);
        controls.set_control_server(true);
        controls.set_time_lock({});
        attach_controller(controls.time(), controller, 10, std::nullopt);
        start_together(controller, {peer.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{});
        CHECK(!controller.time_state().pause_target.has_value());

        const std::uint64_t pre_start_epoch = controls.time().time_epoch();
        RunControls::DynamicScenarioHandler handler;
        handler.prepare = [](const DynamicScenarioRequest&, std::int64_t, std::optional<std::int64_t>) {
            PreparedDynamicScenario p;
            ScenarioCheck check;
            check.file = "<inline>";
            check.scenario = Scenario{};
            p.check = std::move(check);
            return p;
        };
        controls.set_dynamic_scenario_handler(std::move(handler));

        DynamicScenarioRequest dreq;
        dreq.yaml = "vehicle_sil_scenario: 2\nsteps: []\n";
        const Command d_ok = controls.submit_dynamic_scenario(dreq, "stdin");
        CHECK(d_ok.accepted);
        const std::uint64_t post_start_epoch = pre_start_epoch + 1;
        CHECK(d_ok.time_epoch == std::optional<std::uint64_t>(post_start_epoch));
        CHECK_EQ(controls.time().time_epoch(), post_start_epoch);
        CHECK(controls.state().scenario);
        CHECK(!controls.state().allowed.write.ok);

        // Request conditioned on pre-start epoch E is rejected with epoch-mismatch.
        Command stale_pre = named("step");
        stale_pre.ms = 10;
        stale_pre.if_time_epoch = pre_start_epoch;
        const Command c_stale_during = controls.time().apply(stale_pre, "stdin");
        CHECK(!c_stale_during.accepted);
        CHECK(c_stale_during.reason == reason::kEpochMismatch);
        CHECK(c_stale_during.time_epoch == std::optional<std::uint64_t>(post_start_epoch));
        CHECK_EQ(controls.time().time_epoch(), post_start_epoch);

        // Ending the dynamic scenario emits scenario=false and unlocks writes without changing epoch.
        states.clear();
        controls.complete_dynamic_scenario({});
        CHECK_EQ(controls.time().time_epoch(), post_start_epoch);
        CHECK(!controls.state().scenario);
        CHECK(controls.state().allowed.write.ok);
        CHECK(!states.empty());
        CHECK(!states.back().scenario);
        CHECK(states.back().allowed.write.ok);
        CHECK_EQ(states.back().time_epoch, post_start_epoch);
        CHECK(controller.time_state().paused);
        CHECK(!controller.time_state().pause_target.has_value());
        CHECK(controller.time_state().now == SimTime{});

        // Pre-start epoch E remains rejected after dynamic end.
        const Command c_stale_after = controls.time().apply(stale_pre, "stdin");
        CHECK(!c_stale_after.accepted);
        CHECK(c_stale_after.reason == reason::kEpochMismatch);
        CHECK(c_stale_after.time_epoch == std::optional<std::uint64_t>(post_start_epoch));
        CHECK_EQ(controls.time().time_epoch(), post_start_epoch);

        // Relative step conditioned on post-start epoch E+1 succeeds while paused with no reservation.
        Command delayed = named("step");
        delayed.ms = 10;
        delayed.if_time_epoch = post_start_epoch;
        const Command c_delayed = controls.time().apply(delayed, "stdin");
        CHECK(c_delayed.accepted);
        CHECK(c_delayed.at_ms == std::optional<std::int64_t>(10));
        CHECK(c_delayed.time_epoch == std::optional<std::uint64_t>(post_start_epoch + 1));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 10ms);
        CHECK_EQ(controls.time().time_epoch(), post_start_epoch + 1);
        CHECK(controls.state().paused_at_ns == std::optional<std::int64_t>(10'000'000));
        CHECK(!controller.time_state().pause_target.has_value());

        // Reusing E+1 is rejected with epoch-mismatch and no side effects.
        const Command c_reuse = controls.time().apply(delayed, "stdin");
        CHECK(!c_reuse.accepted);
        CHECK(c_reuse.reason == reason::kEpochMismatch);
        CHECK(c_reuse.time_epoch == std::optional<std::uint64_t>(post_start_epoch + 1));
        CHECK_EQ(controls.time().time_epoch(), post_start_epoch + 1);
        CHECK(controller.time_state().paused);
        CHECK(controller.time_state().now == SimTime{} + 10ms);
        CHECK(!controller.time_state().pause_target.has_value());

        controls.time().detach("done");
        controller.stop("done");
        peer->stop("done");
    }
}
TEST_CASE(pre_start_pause_states_and_competitions_are_consistent)
{
    using namespace vehicle_sil;
    using namespace vehicle_sil::runner;
    using vehicle_sil::runner::detail::attach_controller;
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::InProcessRegistry;

    // State 1 (pre-attach): pause sets paused=true, paused_at_ms/ns=nullopt; survives attach.
    {
        Told t(false);
        CHECK(t.controls.time().apply(named("pause"), "stdin").accepted);
        CHECK(t.states.back().paused);
        CHECK(!t.states.back().paused_at_ms.has_value());
        CHECK(!t.states.back().paused_at_ns.has_value());

        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = TimeControlOptions{.step = 10ms};
        SimulationController controller(options);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);
        const RunState after_attach = t.controls.state();
        CHECK(after_attach.paused);
        CHECK(!after_attach.paused_at_ms.has_value());
        CHECK(!after_attach.paused_at_ns.has_value());
        t.controls.time().detach();
    }

    // State 2 (attached, pre-step) & State 8 (pre-start pause->resume, pause->step, run_until->pause).
    {
        Told t(false);
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = TimeControlOptions{.step = 10ms};
        SimulationController controller(options);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);
        CHECK(!t.controls.state().paused);

        // pause after attach before first step: paused=true, paused_at_ms/ns=nullopt, pause_target=nullopt.
        CHECK(t.controls.time().apply(named("pause"), "stdin").accepted);
        CHECK(t.controls.state().paused);
        CHECK(!t.controls.state().paused_at_ms.has_value());
        CHECK(!t.controls.state().paused_at_ns.has_value());
        CHECK(!controller.time_state().pause_target.has_value());
        CHECK(controller.time_state().pause_next);
        CHECK(!controller.time_state().stepped);

        // pause -> resume restores paused=false and clears pause_next.
        CHECK(t.controls.time().apply(named("resume"), "stdin").accepted);
        CHECK(!t.controls.state().paused);
        CHECK(!controller.time_state().pause_next);

        // pause -> step before first step (not holding, not actually paused) is refused with not-paused,
        // leaving pause_next armed and pause_target unset.
        CHECK(t.controls.time().apply(named("pause"), "stdin").accepted);
        CHECK(t.controls.state().paused);
        Command step = named("step");
        step.ms = 10;
        const Command pre_step = t.controls.time().apply(step, "stdin");
        CHECK(!pre_step.accepted);
        CHECK(pre_step.reason == reason::kNotPaused);
        CHECK(t.controls.state().paused);
        CHECK(controller.time_state().pause_next);
        CHECK(!controller.time_state().pause_target.has_value());

        // run_until(100ms) -> pause restores paused=true with pause_target=nullopt.
        Command ru = named("run_until");
        ru.at_ms = 100;
        CHECK(t.controls.time().apply(ru, "stdin").accepted);
        CHECK(t.controls.time().apply(named("pause"), "stdin").accepted);
        CHECK(t.controls.state().paused);
        CHECK(!t.controls.state().paused_at_ns.has_value());
        CHECK(!controller.time_state().pause_target.has_value());
        t.controls.time().detach();
    }

    // State 6 (holding): paused=true, holding=true, paused_at_ms=0, paused_at_ns=0;
    // step releases hold, and an immediate pause before begin_step(0) safely re-arms pause_next.
    {
        Told t(true);
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);

        std::promise<void> in_hold;
        auto in_hold_future = in_hold.get_future();
        TimeCommands::Hold hold_result = TimeCommands::Hold::None;
        std::thread holder([&] {
            hold_result = t.controls.time().hold_before_start([] { return false; }, scaled_timeout(5s),
                                                              [&] { in_hold.set_value(); });
        });
        CHECK(in_hold_future.wait_for(scaled_timeout(2s)) == std::future_status::ready);

        const RunState held = t.controls.state();
        CHECK(held.holding);
        CHECK(held.paused);
        CHECK(held.paused_at_ms == std::optional<std::int64_t>(0));
        CHECK(held.paused_at_ns == std::optional<std::int64_t>(0));

        // Additional pause while holding stays in hold.
        CHECK(t.controls.time().apply(named("pause"), "stdin").accepted);
        CHECK(t.controls.state().holding);
        CHECK(t.controls.state().paused_at_ns == std::optional<std::int64_t>(0));

        // Step releases hold; an immediate second step before first pause is refused with not-paused
        // (leaving pause_target=10ms and time_epoch unchanged); then pause before begin_step(0) re-arms pause_next.
        Command step = named("step");
        step.ms = 10;
        const Command c_first_step = t.controls.time().apply(step, "stdin");
        CHECK(c_first_step.accepted);
        CHECK(c_first_step.at_ms == std::optional<std::int64_t>(10));
        holder.join();
        CHECK(hold_result == TimeCommands::Hold::Released);
        CHECK(!t.controls.state().holding);
        const std::uint64_t after_hold_epoch = t.controls.time().time_epoch();
        const Command c_second_step = t.controls.time().apply(step, "stdin");
        CHECK(!c_second_step.accepted);
        CHECK(c_second_step.reason == reason::kNotPaused);
        CHECK_EQ(t.controls.time().time_epoch(), after_hold_epoch);
        CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + 10ms));

        CHECK(t.controls.time().apply(named("pause"), "stdin").accepted);
        const RunState rearmed = t.controls.state();
        CHECK(!rearmed.holding);
        CHECK(rearmed.paused);
        CHECK(!rearmed.paused_at_ms.has_value());
        CHECK(!rearmed.paused_at_ns.has_value());
        CHECK(controller.time_state().pause_next);
        t.controls.time().detach();
    }
}

TEST_CASE(running_before_the_initial_pause_refuses_step_then_accepts_it_at_zero)
{
    using namespace vehicle_sil;
    using namespace vehicle_sil::runner;
    using namespace vehicle_sil::unit;
    using vehicle_sil::test::scaled_timeout;

    InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
    SimulationController controller(options);
    ParticipantRuntime peer(coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer.set_step_handler([](SimTime, SimDuration) {});

    // Force the ordering possible in serve --once without --control. Publish Running
    // with the pause at zero armed, before the gate has entered its first step.
    Told t(/*start_paused=*/true, /*scenario=*/false, /*control_server=*/false);
    runner::detail::attach_controller(t.controls.time(), controller, 5, std::nullopt);
    t.controls.set_phase(Phase::Running);
    const RunState pending = t.states.back();
    CHECK(pending.phase == Phase::Running && pending.paused && !pending.holding && !pending.paused_at_ms);
    CHECK(!pending.allowed.step.ok && pending.allowed.step.reason == reason::kNotPaused);
    Command step = named("step");
    step.ms = 5;
    const Command early = t.controls.time().apply(step, "stdin");
    CHECK(!early.accepted && early.reason == reason::kNotPaused && !early.at_ms);
    CHECK(early.time_epoch == pending.time_epoch && controller.time_state().pause_target == SimTime{});

    start_together(controller, {&peer}, scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{});
    t.controls.publish();
    CHECK(t.states.back().paused_at_ms == 0 && t.states.back().allowed.step.ok);
    const Command first = t.controls.time().apply(step, "stdin");
    CHECK(first.accepted && first.at_ms == 5 && first.time_epoch == pending.time_epoch + 1);
    CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 5ms);
    t.controls.time().detach();
    controller.stop("done");
    peer.stop("done");
}

TEST_CASE(conditional_step_refuses_future_pause_reservation_and_preserves_state)
{
    using namespace vehicle_sil;
    using namespace vehicle_sil::runner;
    using vehicle_sil::runner::detail::attach_controller;
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::coordinated_options;
    using vehicle_sil::unit::InProcessRegistry;
    using vehicle_sil::unit::start_together;

    // 1. 10 ms grid, paused at 100 ms, future reservation 991 ms (rounded to 1000 ms):
    //    - stale CAS step -> epoch-mismatch (priority over future-pause)
    //    - fresh CAS step 10 ms -> refused with future-pause; reservation 1000 ms, now 100, epoch, paused unchanged
    //    - unconditional step 10 ms (stdin, control_server, api) -> ALSO refused with future-pause and zero mutation
    //    - run_until(1000) reaches 1000 ms cleanly, and subsequent unconditional step +10 ms advances to 1010 ms
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});

        Told t(/*start_paused=*/true);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);
        start_together(controller, {peer.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{});
        Command to100 = named("step");
        to100.ms = 100;
        CHECK(t.controls.time().apply(to100, "stdin").accepted);
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 100ms);
        t.controls.publish();
        CHECK(t.controls.state().paused_at_ns == std::optional<std::int64_t>(100'000'000));

        const std::uint64_t e0 = t.controls.time().time_epoch();
        Command pause_future = named("pause");
        pause_future.at_ms = 991;
        const Command c_pause = t.controls.time().apply(pause_future, "control_server");
        CHECK(c_pause.accepted);
        CHECK(c_pause.at_ms == std::optional<std::int64_t>(1000));
        CHECK(c_pause.time_epoch == std::optional<std::uint64_t>(e0 + 1));
        CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + 1000ms));
        CHECK(controller.time_state().now == SimTime{} + 100ms);
        CHECK(controller.time_state().paused);
        CHECK(!t.controls.state().allowed.step.ok);
        CHECK(t.controls.state().allowed.step.reason == reason::kFuturePause);

        // Stale CAS step must report epoch-mismatch ahead of future-pause.
        Command stale = named("step");
        stale.ms = 10;
        stale.if_time_epoch = e0;
        const std::size_t states_before_stale = t.states.size();
        const Command c_stale = t.controls.time().apply(stale, "stdin");
        CHECK(!c_stale.accepted);
        CHECK(c_stale.reason == reason::kEpochMismatch);
        CHECK(c_stale.time_epoch == std::optional<std::uint64_t>(e0 + 1));
        CHECK_EQ(t.states.size(), states_before_stale);

        // Fresh CAS step and unconditional steps from every entry (stdin, control_server, api)
        // must all be refused with future-pause and leave reservation, time, paused, and epoch untouched.
        Command fresh = named("step");
        fresh.ms = 10;
        fresh.if_time_epoch = e0 + 1;
        const std::size_t states_before_refusals = t.states.size();
        const Command c_fresh = t.controls.time().apply(fresh, "stdin");
        CHECK(!c_fresh.accepted);
        CHECK(c_fresh.reason == reason::kFuturePause);
        CHECK(!c_fresh.at_ms.has_value());
        CHECK(c_fresh.time_epoch == std::optional<std::uint64_t>(e0 + 1));

        for (const char* const entry : {"stdin", "control_server", "api"})
        {
            Command uncond = named("step");
            uncond.ms = 10;
            const Command c_uncond = t.controls.time().apply(uncond, entry);
            CHECK(!c_uncond.accepted);
            CHECK(c_uncond.reason == reason::kFuturePause);
            CHECK(!c_uncond.at_ms.has_value());
            CHECK(c_uncond.time_epoch == std::optional<std::uint64_t>(e0 + 1));
        }
        CHECK_EQ(t.controls.time().time_epoch(), e0 + 1);
        CHECK_EQ(t.states.size(), states_before_refusals);
        const TimeState retained = controller.time_state();
        CHECK(retained.pause_target == std::optional<SimTime>(SimTime{} + 1000ms));
        CHECK(retained.now == SimTime{} + 100ms);
        CHECK(retained.paused);

        // Explicit run_until(1000) advances to 1000 ms (clearing the reservation on arrival),
        // after which a relative +10 ms step advances cleanly to 1010 ms.
        Command ru_1000 = named("run_until");
        ru_1000.at_ms = 1000;
        const Command c_ru = t.controls.time().apply(ru_1000, "control_server");
        CHECK(c_ru.accepted && c_ru.at_ms == std::optional<std::int64_t>(1000));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 1000ms);
        Command next_step = named("step");
        next_step.ms = 10;
        const Command c_next = t.controls.time().apply(next_step, "stdin");
        CHECK(c_next.accepted);
        CHECK(c_next.at_ms == std::optional<std::int64_t>(1010));
        CHECK(c_next.time_epoch == std::optional<std::uint64_t>(e0 + 3));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 1010ms);

        t.controls.time().detach();
        controller.stop("done");
        peer->stop("done");
    }

    // 2. Explicit absolute run_until overrides a future reservation; plain pause clears it for conditional step;
    //    and conditional step with no future reservation (including pause_at(0) at now=0) advances to 10 ms.
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});

        Told t(/*start_paused=*/true);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);
        start_together(controller, {peer.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{});

        // Control case: pause_at(0) while now == 0 is NOT a future reservation; conditional step 1 -> 10 ms.
        Command pause_zero = named("pause");
        pause_zero.at_ms = 0;
        const Command c_p0 = t.controls.time().apply(pause_zero, "control_server");
        CHECK(c_p0.accepted);
        Command step1 = named("step");
        step1.ms = 1;
        step1.if_time_epoch = c_p0.time_epoch;
        const Command c_s1 = t.controls.time().apply(step1, "stdin");
        CHECK(c_s1.accepted);
        CHECK(c_s1.at_ms == std::optional<std::int64_t>(10));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 10ms);

        // Explicit absolute run_until replaces a future reservation (991 -> 1000 ms) with 20 ms.
        Command pause_future = named("pause");
        pause_future.at_ms = 991;
        const Command c_pf = t.controls.time().apply(pause_future, "control_server");
        CHECK(c_pf.accepted);
        Command ru = named("run_until");
        ru.at_ms = 11;
        ru.if_time_epoch = c_pf.time_epoch;
        const Command c_ru = t.controls.time().apply(ru, "stdin");
        CHECK(c_ru.accepted);
        CHECK(c_ru.at_ms == std::optional<std::int64_t>(20));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 20ms);

        // Clearing a future reservation with plain pause allows subsequent conditional step (20 -> 30 ms).
        const Command c_pf2 = t.controls.time().apply(pause_future, "control_server");
        CHECK(c_pf2.accepted);
        Command blocked = named("step");
        blocked.ms = 1;
        blocked.if_time_epoch = c_pf2.time_epoch;
        CHECK(t.controls.time().apply(blocked, "stdin").reason == reason::kFuturePause);
        const Command c_clear = t.controls.time().apply(named("pause"), "stdin");
        CHECK(c_clear.accepted);
        Command unblocked = named("step");
        unblocked.ms = 1;
        unblocked.if_time_epoch = c_clear.time_epoch;
        const Command c_s3 = t.controls.time().apply(unblocked, "stdin");
        CHECK(c_s3.accepted);
        CHECK(c_s3.at_ms == std::optional<std::int64_t>(30));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 30ms);

        // Positive-time scenario-guarded pause (100 ms, paused=true, step_guarded=true):
        // - relative step (conditional and unconditional) is refused with not-paused, zero epoch/target mutation;
        // - absolute run_until into the past (50 ms < 100 ms) is STILL refused with out-of-range;
        // - releasing guard immediately enables relative step (+10 ms -> 110 ms).
        controller.guard_from(SimTime{} + 100ms);
        Command to100 = named("run_until");
        to100.at_ms = 100;
        CHECK(t.controls.time().apply(to100, "stdin").accepted);
        CHECK(controller.wait_guarded(scaled_timeout(10s)) == std::optional<SimTime>(SimTime{} + 100ms));
        CHECK(controller.time_state().paused && controller.time_state().step_guarded);
        const std::uint64_t guarded_epoch = t.controls.time().time_epoch();
        Command guarded_step = named("step");
        guarded_step.ms = 10;
        CHECK(t.controls.time().apply(guarded_step, "stdin").reason == reason::kNotPaused);
        guarded_step.if_time_epoch = guarded_epoch;
        CHECK(t.controls.time().apply(guarded_step, "stdin").reason == reason::kNotPaused);
        CHECK_EQ(t.controls.time().time_epoch(), guarded_epoch);
        CHECK(!controller.time_state().pause_target.has_value());

        Command past_ru = named("run_until");
        past_ru.at_ms = 50;
        CHECK(t.controls.time().apply(past_ru, "stdin").reason == reason::kOutOfRange);

        controller.guard_from(std::nullopt);
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 100ms);
        const Command after_guard = t.controls.time().apply(guarded_step, "stdin");
        CHECK(after_guard.accepted && after_guard.at_ms == std::optional<std::int64_t>(110));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 110ms);

        t.controls.time().detach();
        controller.stop("done");
        peer->stop("done");
    }
}

TEST_CASE(stop_requested_refuses_time_progression_with_latest_cas_and_preserves_holding_and_order)
{
    using namespace vehicle_sil;
    using namespace vehicle_sil::runner;
    using vehicle_sil::runner::detail::attach_controller;
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::coordinated_options;
    using vehicle_sil::unit::InProcessRegistry;
    using vehicle_sil::unit::start_together;

    // 1. Accepted stop refuses subsequent step/run_until/resume/pause/speed even with latest if_time_epoch,
    //    updates state.allowed, keeps simulation at current time, and still allows a second (force) stop.
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});

        Told t(/*start_paused=*/true);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);
        start_together(controller, {peer.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{});

        Command stop_cmd = named("stop");
        const Command c_stop = t.controls.time().apply(
            stop_cmd, "control_server", [&] { t.stops.request(stop_source::kControlStop); });
        CHECK(c_stop.accepted);
        const std::uint64_t stop_epoch = *c_stop.time_epoch;

        const RunState after_stop = t.controls.state();
        CHECK_EQ(after_stop.stop_requests, 1);
        CHECK(!after_stop.allowed.step.ok && after_stop.allowed.step.reason == reason::kNotRunning);
        CHECK(!after_stop.allowed.run_until.ok && after_stop.allowed.run_until.reason == reason::kNotRunning);
        CHECK(!after_stop.allowed.resume.ok && after_stop.allowed.resume.reason == reason::kNotRunning);
        CHECK(!after_stop.allowed.pause.ok && after_stop.allowed.pause.reason == reason::kNotRunning);
        CHECK(!after_stop.allowed.speed.ok && after_stop.allowed.speed.reason == reason::kNotRunning);
        CHECK(after_stop.allowed.stop.ok);

        Command step = named("step");
        step.ms = 10;
        step.if_time_epoch = stop_epoch;
        const Command c_step = t.controls.time().apply(step, "stdin");
        CHECK(!c_step.accepted);
        CHECK(c_step.reason == reason::kNotRunning);
        CHECK(c_step.time_epoch == std::optional<std::uint64_t>(stop_epoch));

        Command ru = named("run_until");
        ru.at_ms = 20;
        ru.if_time_epoch = stop_epoch;
        const Command c_ru = t.controls.time().apply(ru, "stdin");
        CHECK(!c_ru.accepted);
        CHECK(c_ru.reason == reason::kNotRunning);
        CHECK(c_ru.time_epoch == std::optional<std::uint64_t>(stop_epoch));

        const Command c_resume = t.controls.time().apply(named("resume"), "stdin");
        CHECK(!c_resume.accepted);
        CHECK(c_resume.reason == reason::kNotRunning);

        const Command c_pause = t.controls.time().apply(named("pause"), "stdin");
        CHECK(!c_pause.accepted);
        CHECK(c_pause.reason == reason::kNotRunning);

        Command spd = named("speed");
        spd.speed = 2.0;
        const Command c_spd = t.controls.time().apply(spd, "stdin");
        CHECK(!c_spd.accepted);
        CHECK(c_spd.reason == reason::kNotRunning);

        CHECK(controller.time_state().paused);
        CHECK(controller.time_state().now == SimTime{});
        CHECK_EQ(t.controls.time().time_epoch(), stop_epoch);

        // Escalating stop (force) remains accepted.
        const Command c_force = t.controls.time().apply(
            stop_cmd, "stdin", [&] { t.stops.raise_to(stop_source::kStopCommand, stop_level::kForce); });
        CHECK(c_force.accepted);
        CHECK_EQ(t.stops.count(), stop_level::kForce);

        t.controls.time().detach();
        controller.stop("done");
        peer->stop("done");
    }

    // 2. Out-of-band signal/EOF stop (stops.request without apply("stop")) also refuses progression and
    //    dynamic scenarios immediately.
    {
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false, /*allow_scenarios=*/true);
        controls.set_time_lock({});
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        attach_controller(controls.time(), controller, 10, std::nullopt);

        const std::uint64_t e0 = controls.time().time_epoch();
        stops.request(stop_source::kEndOfInput);

        Command step = named("step");
        step.ms = 10;
        step.if_time_epoch = e0;
        const Command c_step = controls.time().apply(step, "stdin");
        CHECK(!c_step.accepted);
        CHECK(c_step.reason == reason::kNotRunning);
        CHECK_EQ(controls.time().time_epoch(), e0);

        DynamicScenarioRequest dreq;
        dreq.yaml = "vehicle_sil_scenario: 2\nsteps: []\n";
        const Command d_res = controls.submit_dynamic_scenario(dreq, "stdin");
        CHECK(!d_res.accepted);
        CHECK(d_res.reason == reason::kNotRunning);

        controls.time().detach();
    }

    // 3. Pre-start holding (paused_at_ns: null -> 0): stop while holding refuses step/run_until/resume
    //    with latest CAS and leaves hold_before_start returning Hold::GaveUp (never Hold::Released).
    {
        Told t(/*start_paused=*/true);
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);

        // Before hold_before_start: paused=true, holding=false, paused_at_ns=nullopt.
        const RunState pre_hold = t.controls.state();
        CHECK(pre_hold.paused);
        CHECK(!pre_hold.holding);
        CHECK(!pre_hold.paused_at_ns.has_value());

        std::promise<void> in_hold;
        auto in_hold_future = in_hold.get_future();
        std::promise<void> allow_give_up;
        auto allow_give_up_future = allow_give_up.get_future().share();
        TimeCommands::Hold hold_result = TimeCommands::Hold::None;
        std::thread holder([&] {
            hold_result = t.controls.time().hold_before_start(
                [&] {
                    if (t.stops.count() == 0)
                    {
                        return false;
                    }
                    allow_give_up_future.wait();
                    return true;
                },
                scaled_timeout(5s), [&] { in_hold.set_value(); });
        });
        CHECK(in_hold_future.wait_for(scaled_timeout(2s)) == std::future_status::ready);

        // Inside hold: holding=true, paused_at_ns=0.
        const RunState held = t.controls.state();
        CHECK(held.holding);
        CHECK(held.paused);
        CHECK(held.paused_at_ns == std::optional<std::int64_t>(0));

        // Accept stop while hold_before_start is gated inside give_up.
        const Command c_stop = t.controls.time().apply(
            named("stop"), "stdin", [&] { t.stops.request(stop_source::kStopCommand); });
        CHECK(c_stop.accepted);
        const std::uint64_t stop_epoch = *c_stop.time_epoch;

        // While holding and stop requested, step/run_until/resume with latest CAS must all be refused.
        Command step = named("step");
        step.ms = 10;
        step.if_time_epoch = stop_epoch;
        CHECK(!t.controls.time().apply(step, "stdin").accepted);
        CHECK(t.controls.time().apply(step, "stdin").reason == reason::kNotRunning);
        Command ru = named("run_until");
        ru.at_ms = 10;
        ru.if_time_epoch = stop_epoch;
        CHECK(t.controls.time().apply(ru, "stdin").reason == reason::kNotRunning);
        CHECK(t.controls.time().apply(named("resume"), "stdin").reason == reason::kNotRunning);
        CHECK(t.controls.state().holding);

        allow_give_up.set_value();
        holder.join();
        CHECK(hold_result == TimeCommands::Hold::GaveUp);
        t.controls.time().detach();
    }

    // 4. Concurrent step vs stop honors whichever acquired TimeCommands::State::mutex first without
    //    retroactively cancelling an already-accepted step.
    for (int round = 0; round < 16; ++round)
    {
        StopRequests stops;
        std::mutex log_mu;
        std::vector<Command> events;
        RunControls::Observers obs;
        obs.on_command = [&](const Command& c, std::string_view) {
            const std::lock_guard lock(log_mu);
            events.push_back(c);
        };
        RunControls controls(stops, /*start_paused=*/true, std::move(obs), false);
        controls.set_time_lock({});
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        attach_controller(controls.time(), controller, 10, std::nullopt);

        std::promise<void> in_hold;
        auto in_hold_future = in_hold.get_future();
        std::jthread holder([&] {
            static_cast<void>(controls.time().hold_before_start([&] { return stops.count() > 0; },
                                                                scaled_timeout(5s), [&] { in_hold.set_value(); }));
        });
        struct WakeRaceHolder
        {
            StopRequests& stops;
            RunControls& controls;
            ~WakeRaceHolder()
            {
                stops.request(stop_source::kControlStop);
                controls.time().wake_hold();
            }
        } const wake_race_holder{stops, controls};
        CHECK(in_hold_future.wait_for(scaled_timeout(2s)) == std::future_status::ready);

        const std::uint64_t e0 = controls.time().time_epoch();
        std::atomic<int> ready{0};
        std::atomic<bool> go{false};
        std::jthread t_step([&] {
            ready.fetch_add(1, std::memory_order_release);
            while (!go.load(std::memory_order_acquire))
            {
                std::this_thread::yield();
            }
            Command step = named("step");
            step.ms = 10;
            step.if_time_epoch = e0;
            static_cast<void>(controls.time().apply(step, "stdin"));
        });
        std::jthread t_stop([&] {
            ready.fetch_add(1, std::memory_order_release);
            while (!go.load(std::memory_order_acquire))
            {
                std::this_thread::yield();
            }
            static_cast<void>(controls.time().apply(
                named("stop"), "control_server", [&] { stops.request(stop_source::kControlStop); }));
        });
        struct ReleaseGo
        {
            std::atomic<bool>& go;
            ~ReleaseGo() { go.store(true, std::memory_order_release); }
        } const release_go{go};
        while (ready.load(std::memory_order_acquire) < 2)
        {
            std::this_thread::yield();
        }
        go.store(true, std::memory_order_release);
        t_step.join();
        t_stop.join();
        holder.join();

        CHECK_EQ(events.size(), std::size_t{2});
        if (events[0].name == std::optional<std::string>("step"))
        {
            CHECK(events[0].accepted);
            CHECK(events[1].name == std::optional<std::string>("stop"));
            CHECK(events[1].accepted);
        }
        else
        {
            CHECK(events[0].name == std::optional<std::string>("stop"));
            CHECK(events[0].accepted);
            CHECK(events[1].name == std::optional<std::string>("step"));
            CHECK(!events[1].accepted);
            CHECK(events[1].reason == reason::kNotRunning);
        }
        controls.time().detach();
    }
}

TEST_CASE(post_abort_and_request_stop_before_detach_refuse_relative_step_and_clear_pause)
{
    using namespace vehicle_sil;
    using namespace vehicle_sil::runner;
    using vehicle_sil::runner::detail::attach_controller;
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::coordinated_options;
    using vehicle_sil::unit::InProcessRegistry;
    using vehicle_sil::unit::start_together;

    // 1. controller.abort() while paused at 100 ms (both settled and step_guarded), before detach():
    //    time_view_of().paused is false, relative step is refused with zero epoch/gate mutation,
    //    and wait_paused() / wait_until_paused() do not spuriously return 100 ms.
    for (const bool step_guarded : {false, true})
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});

        Told t(/*start_paused=*/true);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);
        start_together(controller, {peer.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{});

        if (step_guarded)
        {
            controller.guard_from(SimTime{} + 100ms);
        }
        Command to100 = named("run_until");
        to100.at_ms = 100;
        CHECK(t.controls.time().apply(to100, "stdin").accepted);
        if (step_guarded)
        {
            CHECK(controller.wait_guarded(scaled_timeout(10s)) == std::optional<SimTime>(SimTime{} + 100ms));
            CHECK(controller.time_state().paused && controller.time_state().step_guarded);
        }
        else
        {
            CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 100ms);
            CHECK(controller.time_state().settled_paused());
        }

        const std::uint64_t epoch_before = t.controls.time().time_epoch();
        controller.abort();

        const TimeView tv = time_view_of(controller);
        CHECK(!tv.paused);
        CHECK(!tv.pause_target.has_value());
        const TimeState ts = controller.time_state();
        CHECK(!ts.paused);
        CHECK(!ts.settled_paused());
        CHECK(!ts.pause_target.has_value());

        Command step = named("step");
        step.ms = 10;
        const Command res = t.controls.time().apply(step, "stdin");
        CHECK(!res.accepted);
        CHECK(!res.at_ms.has_value());
        CHECK_EQ(t.controls.time().time_epoch(), epoch_before);
        CHECK(!controller.time_state().pause_target.has_value());

        bool threw = false;
        try
        {
            controller.step(10ms);
        }
        catch (const std::logic_error&)
        {
            threw = true;
        }
        CHECK(threw);
        CHECK(!t.controls.time().wait_paused(30ms).has_value());
        CHECK(!controller.wait_until_paused(30ms).has_value());

        t.controls.time().detach("aborted");
        controller.stop("done");
        peer->stop("done");
    }

    // 2. Direct runtime().request_stop() while paused (before detach()):
    //    relative step is refused with not-running (not-running > not-paused precedence) and zero mutation,
    //    and wait_paused() / wait_until_paused() do not return a paused time.
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        auto peer = std::make_unique<ParticipantRuntime>(
            coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});

        Told t(/*start_paused=*/true);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);
        start_together(controller, {peer.get()}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{});
        Command to100 = named("run_until");
        to100.at_ms = 100;
        CHECK(t.controls.time().apply(to100, "stdin").accepted);
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == SimTime{} + 100ms);

        const std::uint64_t epoch_before = t.controls.time().time_epoch();
        controller.runtime().request_stop("direct stop");

        const TimeView tv = time_view_of(controller);
        CHECK(!tv.paused);
        CHECK(!tv.pause_target.has_value());

        Command step = named("step");
        step.ms = 10;
        const Command res = t.controls.time().apply(step, "stdin");
        CHECK(!res.accepted);
        CHECK(res.reason == reason::kNotRunning);
        CHECK(!res.at_ms.has_value());
        CHECK_EQ(t.controls.time().time_epoch(), epoch_before);
        CHECK(!controller.time_state().pause_target.has_value());
        CHECK(!t.controls.time().wait_paused(30ms).has_value());
        CHECK(!controller.wait_until_paused(30ms).has_value());

        t.controls.time().detach("stopped");
        controller.stop("done");
        peer->stop("done");
    }
}

TEST_CASE(peer_stop_intake_rejects_invalid_closed_busy_and_global_stop_without_queueing)
{
    using vehicle_sil::runner::PeerStopCompletion;
    using vehicle_sil::runner::PeerStopDecision;
    using vehicle_sil::runner::PeerStopIntake;
    using vehicle_sil::runner::PeerStopOutcome;
    using vehicle_sil::runner::PeerStopRejection;
    using vehicle_sil::runner::PeerStopRequest;
    using vehicle_sil::runner::detail::RunControlsAccess;

    vehicle_sil::unit::InProcessRegistry registry;
    vehicle_sil::SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
    vehicle_sil::SimulationController controller(options);
    auto peer = std::make_unique<vehicle_sil::ParticipantRuntime>(
        vehicle_sil::unit::coordinated_options("Member", registry.uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
    peer->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});

    Told t(/*start_paused=*/true);
    vehicle_sil::runner::detail::attach_controller(t.controls.time(), controller, 10, std::nullopt);
    vehicle_sil::unit::start_together(controller, {peer.get()}, vehicle_sil::test::scaled_timeout(30s));
    t.controls.set_phase(Phase::Running);

    int wakes = 0;
    t.controls.set_stop_wake([&] { ++wakes; });

    // 1. Invalid arguments rejected immediately before intake opens.
    {
        int decided = 0, completed = 0;
        PeerStopRequest bad;
        bad.participant = "";
        bad.connection_id = 1;
        bad.on_decision = [&](const PeerStopDecision& d) {
            ++decided;
            CHECK(!d.accepted && d.rejection == PeerStopRejection::InvalidRequest);
        };
        bad.on_complete = [&](const PeerStopOutcome& o) {
            ++completed;
            CHECK(o.completion == PeerStopCompletion::Rejected);
        };
        const PeerStopIntake r = t.controls.request_peer_stop(std::move(bad));
        CHECK(!r.accepted_for_watch && r.rejection == PeerStopRejection::InvalidRequest);
        CHECK_EQ(decided, 1);
        CHECK_EQ(completed, 1);
    }
    {
        PeerStopRequest bad;
        bad.participant = "Member";
        bad.connection_id = 0;
        const PeerStopIntake r = t.controls.request_peer_stop(std::move(bad));
        CHECK(!r.accepted_for_watch && r.rejection == PeerStopRejection::InvalidRequest);
    }

    // 2. Closed intake -> UnsupportedRun; throwing on_decision MUST still invoke on_complete(Rejected) once.
    {
        int decided = 0, completed = 0;
        bool caught = false;
        PeerStopRequest req;
        req.participant = "Member";
        req.connection_id = 7;
        req.on_decision = [&](const PeerStopDecision& d) {
            ++decided;
            CHECK(!d.accepted && d.rejection == PeerStopRejection::UnsupportedRun);
            throw std::runtime_error("decision callback boom");
        };
        req.on_complete = [&](const PeerStopOutcome& o) {
            ++completed;
            CHECK(o.completion == PeerStopCompletion::Rejected);
        };
        try
        {
            static_cast<void>(t.controls.request_peer_stop(std::move(req)));
        }
        catch (const std::runtime_error& e)
        {
            caught = std::string_view(e.what()) == "decision callback boom";
        }
        CHECK(caught);
        CHECK_EQ(decided, 1);
        CHECK_EQ(completed, 1);
    }

    // 3. Open intake: 1st accepted and wakes watcher; concurrent 2nd rejected immediately (Busy, no queue).
    RunControlsAccess::open_peer_op_intake(t.controls);
    {
        PeerStopRequest req1;
        req1.participant = "Member";
        req1.connection_id = 7;
        req1.incarnation = "sess-1";
        const PeerStopIntake r1 = t.controls.request_peer_stop(std::move(req1));
        CHECK(r1.accepted_for_watch);
        CHECK(RunControlsAccess::has_pending_peer_stop(t.controls));
        CHECK_EQ(wakes, 1);

        PeerStopRequest req2;
        req2.participant = "Other";
        req2.connection_id = 8;
        const PeerStopIntake r2 = t.controls.request_peer_stop(std::move(req2));
        CHECK(!r2.accepted_for_watch && r2.rejection == PeerStopRejection::Busy);

        // Taking pending keeps busy = true until finish_peer_op().
        const auto taken = RunControlsAccess::take_pending_peer_stop(t.controls);
        CHECK(taken.has_value());
        CHECK(taken->participant == "Member" && taken->connection_id == 7 && taken->incarnation == "sess-1");
        CHECK(!RunControlsAccess::has_pending_peer_stop(t.controls));

        PeerStopRequest req3;
        req3.participant = "Other";
        req3.connection_id = 9;
        const PeerStopIntake r3 = t.controls.request_peer_stop(std::move(req3));
        CHECK(!r3.accepted_for_watch && r3.rejection == PeerStopRejection::Busy);

        RunControlsAccess::finish_peer_op(t.controls);
    }

    // 4. After finish_peer_op, next request succeeds; once global stop is claimed (even during
    //    StopRequests::request_first's before() window where first == -2 and count == 0!), intake
    //    immediately rejects with NotRunning.
    {
        PeerStopRequest req4;
        req4.participant = "Member";
        req4.connection_id = 7;
        CHECK(t.controls.request_peer_stop(std::move(req4)).accepted_for_watch);
        const auto dropped = RunControlsAccess::close_peer_op_intake(t.controls).stop;
        CHECK(dropped.has_value());
        CHECK(dropped->participant == "Member");

        RunControlsAccess::open_peer_op_intake(t.controls);
        bool checked_during_before = false;
        const bool claimed = t.stops.request_first(vehicle_sil::runner::stop_source::kEndOfInput, [&] {
            CHECK_EQ(t.stops.first(), vehicle_sil::runner::stop_source::kEndOfInput);
            CHECK_EQ(t.stops.count(), 0);
            CHECK(t.stops.requested());
            PeerStopRequest mid;
            mid.participant = "Member";
            mid.connection_id = 7;
            const PeerStopIntake rmid = t.controls.request_peer_stop(std::move(mid));
            CHECK(!rmid.accepted_for_watch && rmid.rejection == PeerStopRejection::NotRunning);
            checked_during_before = true;
        });
        CHECK(claimed);
        CHECK(checked_during_before);
        CHECK_EQ(t.stops.count(), 1);
        PeerStopRequest req5;
        req5.participant = "Member";
        req5.connection_id = 7;
        const PeerStopIntake r5 = t.controls.request_peer_stop(std::move(req5));
        CHECK(!r5.accepted_for_watch && r5.rejection == PeerStopRejection::NotRunning);
    }

    t.controls.set_stop_wake({});
    t.controls.time().detach("done");
    controller.stop("done");
    peer->stop("done");
}

TEST_CASE(is_os_forced_exit_distinguishes_platform_force_codes_from_app_exits)
{
    using vehicle_sil::process::ExitStatus;
    using vehicle_sil::process::Process;
    using vehicle_sil::runner::detail::is_os_forced_exit;

    // Windows: only the dedicated kWindowsForceStopExitCode (no signal) counts as forced termination;
    // normal app exit codes (0, 1, 7, 130) must never be misclassified as ForcedStop.
    CHECK(!is_os_forced_exit(ExitStatus{0, std::nullopt}, /*windows=*/true));
    CHECK(!is_os_forced_exit(ExitStatus{1, std::nullopt}, /*windows=*/true));
    CHECK(!is_os_forced_exit(ExitStatus{7, std::nullopt}, /*windows=*/true));
    CHECK(!is_os_forced_exit(ExitStatus{130, std::nullopt}, /*windows=*/true));
    CHECK(is_os_forced_exit(ExitStatus{Process::kWindowsForceStopExitCode, std::nullopt}, /*windows=*/true));
    CHECK(!is_os_forced_exit(ExitStatus{Process::kWindowsForceStopExitCode, 9}, /*windows=*/true));

    // POSIX: only SIGKILL (9) counts as forced termination; SIGTERM/SIGSEGV and plain exits do not.
    CHECK(is_os_forced_exit(ExitStatus{137, 9}, /*windows=*/false));
    CHECK(!is_os_forced_exit(ExitStatus{143, 15}, /*windows=*/false));
    CHECK(!is_os_forced_exit(ExitStatus{139, 11}, /*windows=*/false));
    CHECK(!is_os_forced_exit(ExitStatus{0, std::nullopt}, /*windows=*/false));
    CHECK(!is_os_forced_exit(ExitStatus{1, std::nullopt}, /*windows=*/false));
    CHECK(!is_os_forced_exit(ExitStatus{Process::kWindowsForceStopExitCode, std::nullopt}, /*windows=*/false));
}

TEST_CASE(pause_for_zero_ecus_transitions_unpaused_and_future_targets_only)
{
    using vehicle_sil::runner::detail::TimeCommandsAccess;

    // 1. FreeRun (unpaused) -> transitions to Pause without emitting on_command or setting
    //    first_time_change(); repeated call while already paused is a complete no-op;
    //    in-flight run_until and future pause_at reservations are cleared and paused;
    //    global stop and detach make it a no-op.
    {
        vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = false};
        vehicle_sil::SimulationController controller(options);
        auto peer = std::make_unique<vehicle_sil::ParticipantRuntime>(vehicle_sil::unit::coordinated_options(
            "Member", registry.uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});

        StopRequests stops;
        std::vector<RunState> states;
        std::vector<Command> commands;
        RunControls::Observers obs;
        obs.on_state = [&](const RunState& st) { states.push_back(st); };
        obs.on_command = [&](const Command& c, std::string_view) { commands.push_back(c); };
        RunControls controls(stops, /*start_paused=*/false, std::move(obs), false);
        controls.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
        vehicle_sil::unit::start_together(controller, {peer.get()}, vehicle_sil::test::scaled_timeout(30s));
        controls.set_phase(Phase::Running);

        const std::uint64_t epoch0 = controls.time().time_epoch();
        const std::size_t states0 = states.size();
        const std::size_t cmds0 = commands.size();

        CHECK(TimeCommandsAccess::pause_for_zero_ecus(controls.time(), controller));
        CHECK_EQ(controls.time().time_epoch(), epoch0 + 1);
        CHECK_EQ(commands.size(), cmds0);
        CHECK(!controls.time().first_time_change().has_value());
        CHECK(states.size() > states0);
        const auto paused0 = controls.time().wait_paused(vehicle_sil::test::scaled_timeout(10s));
        CHECK(paused0.has_value());
        CHECK(controls.state().paused);

        // Already standing paused -> complete no-op (no epoch bump, no on_state, no on_command).
        const std::uint64_t epoch1 = controls.time().time_epoch();
        const std::size_t states1 = states.size();
        CHECK(!TimeCommandsAccess::pause_for_zero_ecus(controls.time(), controller));
        CHECK_EQ(controls.time().time_epoch(), epoch1);
        CHECK_EQ(states.size(), states1);
        CHECK_EQ(commands.size(), cmds0);
        CHECK(!controls.time().first_time_change().has_value());

        // In-flight run_until (future pause_target > now, paced so it stays in-flight) ->
        // clears future pause_target and pauses without touching on_command or first_time_change.
        auto slow = Command::make("speed");
        slow.speed = 0.01;
        CHECK(controls.time().apply(slow, "stdin").accepted);
        const auto first_change_before = controls.time().first_time_change();
        CHECK(first_change_before.has_value());
        const std::int64_t now_ms =
            std::chrono::duration_cast<std::chrono::milliseconds>(paused0->time_since_epoch()).count();
        auto ru = Command::make("run_until");
        ru.at_ms = now_ms + 60000;
        CHECK(controls.time().apply(ru, "stdin").accepted);
        CHECK(!controls.state().paused);

        const std::uint64_t epoch_ru = controls.time().time_epoch();
        const std::size_t cmds_ru = commands.size();
        CHECK(TimeCommandsAccess::pause_for_zero_ecus(controls.time(), controller));
        CHECK_EQ(controls.time().time_epoch(), epoch_ru + 1);
        CHECK_EQ(commands.size(), cmds_ru);
        CHECK(controls.time().first_time_change().has_value());
        CHECK(controls.time().first_time_change()->command == first_change_before->command);
        const auto paused_ru = controls.time().wait_paused(vehicle_sil::test::scaled_timeout(10s));
        CHECK(paused_ru.has_value());
        CHECK(*paused_ru < vehicle_sil::SimTime{} + std::chrono::milliseconds(*ru.at_ms));
        CHECK(!controller.time_state().pause_target.has_value());

        // Relative step is unblocked after pause_for_zero_ecus cleared the future target;
        // an in-flight step (future pause_target > now) is also cleared and paused.
        auto stp = Command::make("step");
        stp.ms = 60000;
        CHECK(controls.time().apply(stp, "stdin").accepted);
        CHECK(!controls.state().paused);
        const std::uint64_t epoch_stp = controls.time().time_epoch();
        CHECK(TimeCommandsAccess::pause_for_zero_ecus(controls.time(), controller));
        CHECK_EQ(controls.time().time_epoch(), epoch_stp + 1);
        const auto paused_stp = controls.time().wait_paused(vehicle_sil::test::scaled_timeout(10s));
        CHECK(paused_stp.has_value());
        CHECK(*paused_stp < vehicle_sil::SimTime{} + std::chrono::milliseconds(now_ms + 60000));
        CHECK(!controller.time_state().pause_target.has_value());

        // Future pause_at reservation while already paused is also cleared by pause_for_zero_ecus.
        const std::int64_t after_stp_ms =
            std::chrono::duration_cast<std::chrono::milliseconds>(paused_stp->time_since_epoch()).count();
        auto pa = Command::make("pause");
        pa.at_ms = after_stp_ms + 5000;
        CHECK(controls.time().apply(pa, "stdin").accepted);
        CHECK(controller.time_state().pause_target.has_value());
        const std::uint64_t epoch_pa = controls.time().time_epoch();
        CHECK(TimeCommandsAccess::pause_for_zero_ecus(controls.time(), controller));
        CHECK_EQ(controls.time().time_epoch(), epoch_pa + 1);
        CHECK(!controller.time_state().pause_target.has_value());

        // Global stop request makes pause_for_zero_ecus a no-op even if unpaused.
        CHECK(controls.time().apply(Command::make("resume"), "stdin").accepted);
        stops.request(vehicle_sil::runner::stop_source::kStopCommand);
        const std::uint64_t epoch_stop = controls.time().time_epoch();
        const std::size_t states_stop = states.size();
        CHECK(!TimeCommandsAccess::pause_for_zero_ecus(controls.time(), controller));
        CHECK_EQ(controls.time().time_epoch(), epoch_stop);
        CHECK_EQ(states.size(), states_stop);

        // Global stop via TimeCommands::apply("stop") also makes pause_for_zero_ecus a no-op.
        {
            StopRequests stops2;
            std::vector<RunState> states2;
            RunControls::Observers obs2;
            obs2.on_state = [&](const RunState& st) { states2.push_back(st); };
            RunControls controls2(stops2, /*start_paused=*/false, std::move(obs2), false);
            controls2.set_time_lock({});
            vehicle_sil::unit::InProcessRegistry registry2;
            vehicle_sil::SimulationControllerOptions options2;
            options2.registry_uri = registry2.uri;
            options2.required_participants = {"Member"};
            options2.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = false};
            vehicle_sil::SimulationController controller2(options2);
            auto peer2 = std::make_unique<vehicle_sil::ParticipantRuntime>(vehicle_sil::unit::coordinated_options(
                "Member", registry2.uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
            peer2->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});
            vehicle_sil::runner::detail::attach_controller(controls2.time(), controller2, 10, std::nullopt);
            vehicle_sil::unit::start_together(controller2, {peer2.get()}, vehicle_sil::test::scaled_timeout(30s));
            controls2.set_phase(Phase::Running);

            // Mismatched controller is a no-op.
            const std::uint64_t epoch_mis = controls2.time().time_epoch();
            CHECK(!TimeCommandsAccess::pause_for_zero_ecus(controls2.time(), controller));
            CHECK_EQ(controls2.time().time_epoch(), epoch_mis);

            // Accepted stop command makes pause_for_zero_ecus a no-op.
            CHECK(controls2.time().apply(Command::make("stop"), "stdin").accepted);
            const std::uint64_t epoch_st2 = controls2.time().time_epoch();
            const std::size_t states_st2 = states2.size();
            CHECK(!TimeCommandsAccess::pause_for_zero_ecus(controls2.time(), controller2));
            CHECK_EQ(controls2.time().time_epoch(), epoch_st2);
            CHECK_EQ(states2.size(), states_st2);

            controls2.time().detach("done");
            controller2.stop("done");
            peer2->stop("done");
        }

        // Detached controller makes pause_for_zero_ecus a no-op.
        controls.time().detach("done");
        const std::uint64_t epoch_det = controls.time().time_epoch();
        const std::size_t states_det = states.size();
        CHECK(!TimeCommandsAccess::pause_for_zero_ecus(controls.time(), controller));
        CHECK_EQ(controls.time().time_epoch(), epoch_det);
        CHECK_EQ(states.size(), states_det);

        controller.stop("done");
        peer->stop("done");
    }

    // 2. Time-locked run (fixed real-time) -> complete no-op.
    {
        vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = false};
        vehicle_sil::SimulationController controller(options);
        auto peer = std::make_unique<vehicle_sil::ParticipantRuntime>(vehicle_sil::unit::coordinated_options(
            "Member", registry.uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});

        StopRequests stops;
        std::vector<RunState> states;
        RunControls::Observers obs;
        obs.on_state = [&](const RunState& st) { states.push_back(st); };
        RunControls controls(stops, /*start_paused=*/false, std::move(obs), false);
        controls.set_time_lock(vehicle_sil::config::TimeLock{true, {}, {"Gateway"}});
        vehicle_sil::runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
        vehicle_sil::unit::start_together(controller, {peer.get()}, vehicle_sil::test::scaled_timeout(30s));
        controls.set_phase(Phase::Running);

        const std::uint64_t epoch0 = controls.time().time_epoch();
        const std::size_t states0 = states.size();
        CHECK(!TimeCommandsAccess::pause_for_zero_ecus(controls.time(), controller));
        CHECK_EQ(controls.time().time_epoch(), epoch0);
        CHECK_EQ(states.size(), states0);
        CHECK(!controls.state().paused);

        controls.time().detach("done");
        controller.stop("done");
        peer->stop("done");
    }
}

TEST_CASE(run_controls_scenario_and_individual_peer_ops_are_mutually_exclusive_while_global_stop_remains_allowed)
{
    using vehicle_sil::runner::Command;
    using vehicle_sil::runner::DynamicScenarioRequest;
    using vehicle_sil::runner::PeerStartDecision;
    using vehicle_sil::runner::PeerStartIntake;
    using vehicle_sil::runner::PeerStartOutcome;
    using vehicle_sil::runner::PeerStartRejection;
    using vehicle_sil::runner::PeerStartRequest;
    using vehicle_sil::runner::PeerStopDecision;
    using vehicle_sil::runner::PeerStopIntake;
    using vehicle_sil::runner::PeerStopOutcome;
    using vehicle_sil::runner::PeerStopRejection;
    using vehicle_sil::runner::PeerStopRequest;
    using vehicle_sil::runner::PreparedDynamicScenario;
    namespace reason = vehicle_sil::runner::reason;
    using vehicle_sil::runner::detail::RunControlsAccess;
    using vehicle_sil::runner::detail::TimeCommandsAccess;
    using vehicle_sil::scenario::Scenario;
    using vehicle_sil::scenario::ScenarioCheck;

    auto make_controller_and_peer = []() {
        auto registry = std::make_unique<vehicle_sil::unit::InProcessRegistry>();
        vehicle_sil::SimulationControllerOptions options;
        options.registry_uri = registry->uri;
        options.required_participants = {"Member"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = false};
        auto controller = std::make_unique<vehicle_sil::SimulationController>(options);
        auto peer = std::make_unique<vehicle_sil::ParticipantRuntime>(vehicle_sil::unit::coordinated_options(
            "Member", registry->uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});
        vehicle_sil::unit::start_together(*controller, {peer.get()}, vehicle_sil::test::scaled_timeout(30s));
        return std::tuple{std::move(registry), std::move(controller), std::move(peer)};
    };

    // 1. Static scenario running (not handed over): both individual stop and individual start
    //    are rejected with ScenarioRunning, while global Stop remains accepted.
    {
        auto [registry, controller, peer] = make_controller_and_peer();
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/true,
                             /*allow_scenarios=*/false);
        controls.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(controls.time(), *controller, 10, std::nullopt);
        controls.set_phase(Phase::Running);

        int stop_dec = 0, stop_done = 0;
        PeerStopRequest sreq;
        sreq.participant = "Member";
        sreq.connection_id = 7;
        sreq.on_decision = [&](const PeerStopDecision& d) {
            ++stop_dec;
            CHECK(!d.accepted && d.rejection == PeerStopRejection::ScenarioRunning);
        };
        sreq.on_complete = [&](const PeerStopOutcome& o) {
            ++stop_done;
            CHECK(o.completion == vehicle_sil::runner::PeerStopCompletion::Rejected);
        };
        const PeerStopIntake sr = controls.request_peer_stop(std::move(sreq));
        CHECK(!sr.accepted_for_watch && sr.rejection == PeerStopRejection::ScenarioRunning);
        CHECK_EQ(stop_dec, 1);
        CHECK_EQ(stop_done, 1);

        int start_dec = 0, start_done = 0;
        PeerStartRequest breq;
        breq.participant = "Standby";
        breq.on_decision = [&](const PeerStartDecision& d) {
            ++start_dec;
            CHECK(!d.accepted && d.rejection == PeerStartRejection::ScenarioRunning);
        };
        breq.on_complete = [&](const PeerStartOutcome& o) {
            ++start_done;
            CHECK(o.completion == vehicle_sil::runner::PeerStartCompletion::Rejected);
        };
        const PeerStartIntake br = controls.request_peer_start(std::move(breq));
        CHECK(!br.accepted_for_watch && br.rejection == PeerStartRejection::ScenarioRunning);
        CHECK_EQ(start_dec, 1);
        CHECK_EQ(start_done, 1);

        // Global Stop remains accepted during static scenario.
        const Command stop_cmd = controls.time().apply(Command::make("stop"), "stdin", [&] {
            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
        });
        CHECK(stop_cmd.accepted);

        controls.time().detach("done");
        controller->stop("done");
        peer->stop("done");
    }

    // 2. Dynamic scenario <-> individual start/stop bidirectional mutual exclusion:
    //    - While dynamic scenario runs: peer stop & start rejected with ScenarioRunning; global stop allowed.
    //    - After complete_dynamic_scenario: peer stop & start accepted again.
    //    - While peer stop or start is busy (including arriving mid-prepare): submit_dynamic_scenario
    //      refused with reason::kScenarioBusy without advancing time_epoch or calling on_start/enqueue.
    //    - After finish_peer_op: submit_dynamic_scenario accepted again.
    {
        auto [registry, controller, peer] = make_controller_and_peer();
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/false,
                             /*allow_scenarios=*/true);
        controls.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(controls.time(), *controller, 10, std::nullopt);
        controls.set_phase(Phase::Running);
        RunControlsAccess::open_peer_op_intake(controls);

        int prepare_calls = 0;
        int on_start_calls = 0;
        int enqueue_calls = 0;
        std::function<void()> during_prepare;
        RunControls::DynamicScenarioHandler handler;
        handler.prepare = [&](const DynamicScenarioRequest&, std::int64_t, std::optional<std::int64_t>) {
            ++prepare_calls;
            if (during_prepare)
            {
                auto fn = std::move(during_prepare);
                fn();
            }
            PreparedDynamicScenario p;
            ScenarioCheck check;
            check.file = "<inline>";
            check.scenario = Scenario{};
            p.check = std::move(check);
            return p;
        };
        handler.on_start = [&](std::uint64_t, std::optional<std::int64_t>, const ScenarioCheck&,
                               const std::vector<vehicle_sil::config::Finding>&) { ++on_start_calls; };
        handler.enqueue = [&](std::uint64_t, ScenarioCheck) { ++enqueue_calls; };
        controls.set_dynamic_scenario_handler(std::move(handler));

        DynamicScenarioRequest dreq;
        dreq.yaml = "vehicle_sil_scenario: 2\nsteps: []\n";

        CHECK(controls.peer_start_available());
        // 2a. Start dynamic scenario -> both individual stop & start rejected with ScenarioRunning.
        const Command ok1 = controls.submit_dynamic_scenario(dreq, "api");
        CHECK(ok1.accepted);
        CHECK(!controls.peer_start_available());
        CHECK(TimeCommandsAccess::dynamic_scenario_running(controls.time()));
        {
            PeerStopRequest sreq;
            sreq.participant = "Member";
            sreq.connection_id = 7;
            const PeerStopIntake sr = controls.request_peer_stop(std::move(sreq));
            CHECK(!sr.accepted_for_watch && sr.rejection == PeerStopRejection::ScenarioRunning);

            PeerStartRequest breq;
            breq.participant = "Standby";
            const PeerStartIntake br = controls.request_peer_start(std::move(breq));
            CHECK(!br.accepted_for_watch && br.rejection == PeerStartRejection::ScenarioRunning);
        }

        // 2b. Complete dynamic scenario -> next individual stop & start succeed again.
        controls.complete_dynamic_scenario({});
        CHECK(controls.peer_start_available());
        CHECK(!TimeCommandsAccess::dynamic_scenario_running(controls.time()));
        {
            PeerStopRequest sreq;
            sreq.participant = "Member";
            sreq.connection_id = 7;
            CHECK(controls.request_peer_stop(std::move(sreq)).accepted_for_watch);

            // While peer stop is pending/active -> submit_dynamic_scenario refused with kScenarioBusy
            // without even invoking prepare().
            const int prep_before = prepare_calls;
            const std::uint64_t epoch_before = controls.time().time_epoch();
            const Command busy1 = controls.submit_dynamic_scenario(dreq, "api");
            CHECK(!busy1.accepted && busy1.reason == reason::kScenarioBusy);
            CHECK_EQ(prepare_calls, prep_before);
            CHECK_EQ(controls.time().time_epoch(), epoch_before);
            CHECK(!TimeCommandsAccess::dynamic_scenario_running(controls.time()));

            // Still refused after take_pending_peer_stop() until finish_peer_op().
            CHECK(RunControlsAccess::take_pending_peer_stop(controls).has_value());
            const Command busy2 = controls.submit_dynamic_scenario(dreq, "api");
            CHECK(!busy2.accepted && busy2.reason == reason::kScenarioBusy);
            CHECK_EQ(prepare_calls, prep_before);

            RunControlsAccess::finish_peer_op(controls);
        }

        // 2c. Same for peer start busy -> refused, then accepted after finish_peer_op().
        {
            PeerStartRequest breq;
            breq.participant = "Standby";
            CHECK(controls.request_peer_start(std::move(breq)).accepted_for_watch);
            CHECK(controls.peer_op_busy());
            // Run-level discovery stays eligible while admission still rejects concurrent starts as Busy.
            CHECK(controls.peer_start_available());
            PeerStartRequest concurrent_req;
            concurrent_req.participant = "Standby";
            const PeerStartIntake concurrent = controls.request_peer_start(std::move(concurrent_req));
            CHECK(!concurrent.accepted_for_watch && concurrent.rejection == PeerStartRejection::Busy);
            CHECK(RunControlsAccess::take_pending_peer_start(controls).has_value());
            CHECK(controls.peer_start_available());

            const Command busy = controls.submit_dynamic_scenario(dreq, "api");
            CHECK(!busy.accepted && busy.reason == reason::kScenarioBusy);
            RunControlsAccess::finish_peer_op(controls);
        }

        // 2d. Race: peer start arrives DURING prepare() -> begin_dynamic_scenario atomically
        //     refuses with kScenarioBusy without mutating time_epoch or calling on_start/enqueue.
        {
            const int starts_before = on_start_calls;
            const int enqueues_before = enqueue_calls;
            const std::uint64_t epoch_before = controls.time().time_epoch();
            during_prepare = [&] {
                PeerStartRequest race_req;
                race_req.participant = "Standby";
                CHECK(controls.request_peer_start(std::move(race_req)).accepted_for_watch);
            };
            const Command raced = controls.submit_dynamic_scenario(dreq, "api");
            CHECK(!raced.accepted && raced.reason == reason::kScenarioBusy);
            CHECK_EQ(on_start_calls, starts_before);
            CHECK_EQ(enqueue_calls, enqueues_before);
            CHECK_EQ(controls.time().time_epoch(), epoch_before);
            CHECK(!TimeCommandsAccess::dynamic_scenario_running(controls.time()));
            CHECK(RunControlsAccess::take_pending_peer_start(controls).has_value());
            RunControlsAccess::finish_peer_op(controls);
        }

        // 2e. After peer op finishes, next submit_dynamic_scenario succeeds again, and global
        //     Stop remains accepted while the dynamic scenario is running.
        const Command ok2 = controls.submit_dynamic_scenario(dreq, "api");
        CHECK(ok2.accepted);
        CHECK(TimeCommandsAccess::dynamic_scenario_running(controls.time()));
        const Command stop_cmd = controls.time().apply(Command::make("stop"), "stdin", [&] {
            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
        });
        CHECK(stop_cmd.accepted);

        controls.complete_dynamic_scenario({});
        CHECK(!controls.peer_start_available());
        controls.time().detach("done");
        controller->stop("done");
        peer->stop("done");
    }
}

TEST_CASE(run_controls_waiting_phase_gates_wait_paused_and_inspect_time_until_running_or_detach)
{
    using vehicle_sil::runner::PeerStartDecision;
    using vehicle_sil::runner::PeerStartIntake;
    using vehicle_sil::runner::PeerStartOutcome;
    using vehicle_sil::runner::PeerStartRejection;
    using vehicle_sil::runner::PeerStartRequest;
    using vehicle_sil::runner::PeerStopDecision;
    using vehicle_sil::runner::PeerStopIntake;
    using vehicle_sil::runner::PeerStopOutcome;
    using vehicle_sil::runner::PeerStopRejection;
    using vehicle_sil::runner::PeerStopRequest;
    using vehicle_sil::runner::detail::RunControlsAccess;
    using vehicle_sil::test::scaled_timeout;
    namespace reason = vehicle_sil::runner::reason;

    // 1. Normal startup transition: Phase::Waiting + guard_from(0) + hold_before_start().
    {
        vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        vehicle_sil::SimulationController controller(options);
        auto peer = std::make_unique<vehicle_sil::ParticipantRuntime>(vehicle_sil::unit::coordinated_options(
            "Member", registry.uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true);
        controls.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
        controller.guard_from(vehicle_sil::SimTime{});
        controls.set_phase(Phase::Waiting);

        std::promise<void> hold_entered;
        auto hold_entered_future = hold_entered.get_future();
        TimeCommands::Hold hold_result = TimeCommands::Hold::None;
        controller.set_start_window([&](const vehicle_sil::StartWindow&) {
            hold_result = controls.time().hold_before_start([&] { return stops.count() > 0; }, 50ms,
                                                            [&] { hold_entered.set_value(); });
        });

        std::thread peer_thread([&] { peer->start(scaled_timeout(30s)); });
        std::thread controller_thread([&] { controller.start(scaled_timeout(30s)); });
        struct StartCleanup
        {
            StopRequests& stops;
            RunControls& controls;
            vehicle_sil::SimulationController& controller;
            vehicle_sil::ParticipantRuntime& peer;
            std::thread& controller_thread;
            std::thread& peer_thread;
            ~StartCleanup()
            {
                stops.request(1);
                controls.time().wake_hold();
                controls.time().detach("cleanup");
                controller.stop("cleanup");
                peer.stop("cleanup");
                if (controller_thread.joinable())
                {
                    controller_thread.join();
                }
                if (peer_thread.joinable())
                {
                    peer_thread.join();
                }
            }
        } cleanup{stops, controls, controller, *peer, controller_thread, peer_thread};

        CHECK(hold_entered_future.wait_for(scaled_timeout(30s)) == std::future_status::ready);

        // Initial hold contract preserved: wait_paused() returns 0 ms and inspect_time() reports
        // holding=true, paused=true, running=false.
        CHECK(controls.time().wait_paused(scaled_timeout(5s)) == std::optional(vehicle_sil::SimTime{}));
        vehicle_sil::TimeView hold_view;
        CHECK(controls.time().inspect_time([&](const vehicle_sil::TimeView& v) { hold_view = v; }) ==
              TimeCommands::Stage::Attached);
        CHECK(hold_view.holding);
        CHECK(hold_view.paused);
        CHECK(!hold_view.running);

        // Leave initial hold with run_until(0) while still in Phase::Waiting.
        Command run_until_zero = Command::make("run_until");
        run_until_zero.at_ms = 0;
        CHECK(controls.time().apply(run_until_zero, "control_server").accepted);

        controller_thread.join();
        peer_thread.join();
        CHECK(hold_result == TimeCommands::Hold::Released);

        // Wait deterministically for SIL Kit step 0 to hit the guard/pause so the underlying
        // controller is settled paused at 0 ms while RunControls is still Phase::Waiting.
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == std::optional(vehicle_sil::SimTime{}));

        // While still Phase::Waiting (post-hold): inspect_time() masks paused/running,
        // wait_paused(unscaled 30ms) does not wake early, and peer stop/start reject NotRunning.
        vehicle_sil::TimeView waiting_view;
        CHECK(controls.time().inspect_time([&](const vehicle_sil::TimeView& v) { waiting_view = v; }) ==
              TimeCommands::Stage::Attached);
        CHECK(!waiting_view.holding);
        CHECK(!waiting_view.paused);
        CHECK(!waiting_view.running);
        CHECK(!controls.time().wait_paused(30ms).has_value());

        {
            PeerStopRequest sreq;
            sreq.participant = "Member";
            sreq.connection_id = 1;
            const PeerStopIntake sr = controls.request_peer_stop(std::move(sreq));
            CHECK(!sr.accepted_for_watch && sr.rejection == PeerStopRejection::NotRunning);

            PeerStartRequest breq;
            breq.participant = "Standby";
            const PeerStartIntake br = controls.request_peer_start(std::move(breq));
            CHECK(!br.accepted_for_watch && br.rejection == PeerStartRejection::NotRunning);
            CHECK(!controls.peer_start_available());
        }

        // A waiter thread blocked in wait_paused() stays blocked while Phase::Waiting, then wakes
        // with 0 ms once open_peer_op_intake() -> set_phase(Phase::Running) -> release_startup_guard().
        std::promise<void> waiter_started;
        auto waiter_started_future = waiter_started.get_future();
        std::promise<std::optional<vehicle_sil::SimTime>> waiter_done;
        auto waiter_done_future = waiter_done.get_future();
        std::thread waiter([&] {
            waiter_started.set_value();
            waiter_done.set_value(controls.time().wait_paused(scaled_timeout(10s)));
        });
        struct WaiterJoin
        {
            std::thread& t;
            ~WaiterJoin()
            {
                if (t.joinable())
                {
                    t.join();
                }
            }
        } waiter_join{waiter};

        CHECK(waiter_started_future.wait_for(scaled_timeout(5s)) == std::future_status::ready);
        CHECK(waiter_done_future.wait_for(30ms) == std::future_status::timeout);

        RunControlsAccess::open_peer_op_intake(controls);
        controls.set_phase(Phase::Running);
        controller.release_startup_guard();

        CHECK(waiter_done_future.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        CHECK(waiter_done_future.get() == std::optional(vehicle_sil::SimTime{}));
        waiter.join();

        vehicle_sil::TimeView running_view;
        CHECK(controls.time().inspect_time([&](const vehicle_sil::TimeView& v) { running_view = v; }) ==
              TimeCommands::Stage::Attached);
        CHECK(!running_view.holding);
        CHECK(running_view.paused);
        CHECK(running_view.running);

        PeerStopRequest ok_req;
        ok_req.participant = "Member";
        ok_req.connection_id = 1;
        CHECK(controls.request_peer_stop(std::move(ok_req)).accepted_for_watch);
        CHECK(RunControlsAccess::take_pending_peer_stop(controls).has_value());
        RunControlsAccess::finish_peer_op(controls);
    }

    // 2. Abnormal startup failure: detach("startup aborted") wakes a waiting thread immediately
    //    with std::nullopt and ended_refusal("wait_paused") reflects the abort reason.
    {
        vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"Member"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        vehicle_sil::SimulationController controller(options);
        auto peer = std::make_unique<vehicle_sil::ParticipantRuntime>(vehicle_sil::unit::coordinated_options(
            "Member", registry.uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true);
        controls.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
        controller.guard_from(vehicle_sil::SimTime{});
        controls.set_phase(Phase::Waiting);

        std::promise<void> hold_entered;
        auto hold_entered_future = hold_entered.get_future();
        controller.set_start_window([&](const vehicle_sil::StartWindow&) {
            static_cast<void>(controls.time().hold_before_start([&] { return stops.count() > 0; }, 50ms,
                                                                [&] { hold_entered.set_value(); }));
        });

        std::thread peer_thread([&] { peer->start(scaled_timeout(30s)); });
        std::thread controller_thread([&] { controller.start(scaled_timeout(30s)); });
        struct AbortCleanup
        {
            StopRequests& stops;
            RunControls& controls;
            vehicle_sil::SimulationController& controller;
            vehicle_sil::ParticipantRuntime& peer;
            std::thread& controller_thread;
            std::thread& peer_thread;
            ~AbortCleanup()
            {
                stops.request(1);
                controls.time().wake_hold();
                controls.time().detach("cleanup");
                controller.stop("cleanup");
                peer.stop("cleanup");
                if (controller_thread.joinable())
                {
                    controller_thread.join();
                }
                if (peer_thread.joinable())
                {
                    peer_thread.join();
                }
            }
        } cleanup{stops, controls, controller, *peer, controller_thread, peer_thread};

        CHECK(hold_entered_future.wait_for(scaled_timeout(30s)) == std::future_status::ready);

        Command run_until_zero = Command::make("run_until");
        run_until_zero.at_ms = 0;
        CHECK(controls.time().apply(run_until_zero, "control_server").accepted);
        controller_thread.join();
        peer_thread.join();
        CHECK(controller.wait_until_paused(scaled_timeout(10s)) == std::optional(vehicle_sil::SimTime{}));

        std::promise<void> waiter_started;
        auto waiter_started_future = waiter_started.get_future();
        std::promise<std::optional<vehicle_sil::SimTime>> waiter_done;
        auto waiter_done_future = waiter_done.get_future();
        std::thread waiter([&] {
            waiter_started.set_value();
            waiter_done.set_value(controls.time().wait_paused(scaled_timeout(10s)));
        });
        struct WaiterJoin
        {
            std::thread& t;
            ~WaiterJoin()
            {
                if (t.joinable())
                {
                    t.join();
                }
            }
        } waiter_join{waiter};

        CHECK(waiter_started_future.wait_for(scaled_timeout(5s)) == std::future_status::ready);
        CHECK(waiter_done_future.wait_for(30ms) == std::future_status::timeout);

        controls.time().detach("startup aborted");
        CHECK(waiter_done_future.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        CHECK(!waiter_done_future.get().has_value());
        waiter.join();

        const auto refusal = controls.time().ended_refusal("wait_paused");
        CHECK(refusal.has_value());
        if (refusal.has_value())
        {
            CHECK(!refusal->ok);
            CHECK(refusal->reason == reason::kNotRunning);
            CHECK(refusal->message.find("startup aborted") != std::string::npos);
        }
    }
}

TEST_CASE(peer_op_intake_and_request_peer_stop_honor_controller_stop_requested)
{
    using vehicle_sil::test::scaled_timeout;
    using namespace vehicle_sil::runner;
    using namespace vehicle_sil::runner::detail;

    vehicle_sil::unit::InProcessRegistry registry;
    vehicle_sil::SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
    vehicle_sil::SimulationController controller(options);
    auto peer = std::make_unique<vehicle_sil::ParticipantRuntime>(vehicle_sil::unit::coordinated_options(
        "Member", registry.uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
    peer->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});

    vehicle_sil::unit::start_together(controller, {peer.get()}, scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(10s)) == std::optional(vehicle_sil::SimTime{}));

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/true);
    controls.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
    controls.set_phase(Phase::Waiting);
    RunControlsAccess::open_peer_op_intake(controls);
    controls.set_phase(Phase::Running);

    struct Cleanup
    {
        RunControls& controls;
        vehicle_sil::SimulationController& controller;
        vehicle_sil::ParticipantRuntime& peer;
        ~Cleanup()
        {
            controls.time().detach("cleanup");
            controller.stop("cleanup");
            peer.stop("cleanup");
        }
    } const cleanup{controls, controller, *peer};

    CHECK(controls.peer_start_available());

    // Stop the controller directly without touching StopRequests or TimeCommands::apply("stop").
    // Both request_peer_stop and request_peer_start must reject immediately at intake via
    // facts.situation.stop_requested rather than accepting into RunWatch.
    controller.stop("controller stop");
    CHECK(!stops.requested());
    CHECK(!TimeCommandsAccess::stop_requested(controls.time()));
    CHECK(controller.runtime().stop_requested());

    PeerStopRequest stop_req;
    stop_req.participant = "Member";
    stop_req.connection_id = 1;
    PeerStopRejection observed_stop_rejection = PeerStopRejection::None;
    stop_req.on_decision = [&](const PeerStopDecision& d) { observed_stop_rejection = d.rejection; };
    const PeerStopIntake stop_intake = controls.request_peer_stop(std::move(stop_req));
    CHECK(!stop_intake.accepted_for_watch);
    CHECK(stop_intake.rejection == PeerStopRejection::NotRunning);
    CHECK(observed_stop_rejection == PeerStopRejection::NotRunning);
    CHECK(!RunControlsAccess::has_pending_peer_stop(controls));

    CHECK(!controls.peer_start_available());
    PeerStartRequest start_req;
    start_req.participant = "Other";
    const PeerStartIntake start_intake = controls.request_peer_start(std::move(start_req));
    CHECK(!start_intake.accepted_for_watch);
    CHECK(start_intake.rejection == PeerStartRejection::NotRunning);

    // open_peer_op_intake() on a fresh RunControls attached to an already-stopping controller
    // must also honor facts.situation.stop_requested and leave intake closed.
    StopRequests stops2;
    RunControls controls2(stops2, /*start_paused=*/true);
    controls2.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(controls2.time(), controller, 10, std::nullopt);
    controls2.set_phase(Phase::Waiting);
    RunControlsAccess::open_peer_op_intake(controls2);
    controls2.set_phase(Phase::Running);
    CHECK(!controls2.peer_start_available());
    controls2.time().detach("cleanup");
}

TEST_CASE(stop_command_throwing_on_command_still_records_stop_and_wakes_hold)
{
    using Clock = std::chrono::steady_clock;
    using vehicle_sil::test::scaled_timeout;
    using namespace vehicle_sil::runner;
    using namespace vehicle_sil::runner::detail;

    // Case 1 & 2: throwing on_command alone, and both on_command + on_state throwing on the same
    // broken sink. Both must preserve the original on_command exception, record StopRequests,
    // notify on_stop_wake_ and wait_signal, and wake hold_before_start() immediately.
    for (const bool throw_on_state : {false, true})
    {
        StopRequests stops;
        RunControls::Observers obs;
        obs.on_command = [](const Command& cmd, std::string_view) {
            if (cmd.accepted && cmd.name == std::optional<std::string>("stop"))
            {
                throw std::runtime_error("injected on_command failure");
            }
        };
        if (throw_on_state)
        {
            obs.on_state = [](const RunState& st) {
                if (st.stop_requests > 0 && st.holding)
                {
                    throw std::runtime_error("injected on_state failure");
                }
            };
        }
        RunControls controls(stops, /*start_paused=*/true, std::move(obs), false);
        controls.set_time_lock({});
        std::atomic<int> wakes{0};
        controls.set_stop_wake([&wakes] { wakes.fetch_add(1, std::memory_order_relaxed); });

        std::promise<void> entered;
        auto entered_future = entered.get_future();
        TimeCommands::Hold hold_result = TimeCommands::Hold::None;
        std::jthread holder([&] {
            hold_result = controls.time().hold_before_start([&] { return stops.count() > 0; }, scaled_timeout(5s),
                                                            [&] { entered.set_value(); });
        });
        struct WakeOnExit
        {
            StopRequests& stops;
            RunControls& controls;
            ~WakeOnExit()
            {
                stops.request(stop_source::kStopCommand);
                controls.time().wake_hold();
                controls.time().detach("cleanup");
            }
        } const wake_on_exit{stops, controls};

        CHECK(entered_future.wait_for(scaled_timeout(2s)) == std::future_status::ready);
        const std::uint64_t seq_before = TimeCommandsAccess::gate_wake_seq(controls.time());

        const auto t0 = Clock::now();
        bool threw = false;
        try
        {
            static_cast<void>(controls.time().apply(
                named("stop"), "stdin", [&stops] { stops.request(stop_source::kStopCommand); }));
        }
        catch (const std::runtime_error& e)
        {
            threw = std::string_view(e.what()).find("injected on_command failure") != std::string_view::npos;
        }
        CHECK(threw);
        CHECK(stops.requested());
        CHECK_EQ(stops.count(), 1);
        CHECK_EQ(stops.first(), stop_source::kStopCommand);
        CHECK_EQ(wakes.load(), 1);
        CHECK(TimeCommandsAccess::gate_wake_seq(controls.time()) > seq_before);
        holder.join();
        const auto elapsed = Clock::now() - t0;
        CHECK(hold_result == TimeCommands::Hold::GaveUp);
        CHECK(elapsed < scaled_timeout(500ms));
    }

    // Case 3: non-throwing on_command + throwing on_state during normal apply("stop") return
    // propagates the exception cleanly (no std::terminate()), still fires on_stop_wake_ and
    // notifies wait_signal, and a refused post-detach control_server stop does not bump wake seq.
    {
        StopRequests stops;
        RunControls::Observers obs;
        obs.on_state = [](const RunState& st) {
            if (st.stop_requests > 0)
            {
                throw std::runtime_error("injected normal on_state failure");
            }
        };
        RunControls controls(stops, /*start_paused=*/false, std::move(obs), false);
        controls.set_time_lock({});
        std::atomic<int> wakes{0};
        controls.set_stop_wake([&wakes] { wakes.fetch_add(1, std::memory_order_relaxed); });

        const std::uint64_t seq_before = TimeCommandsAccess::gate_wake_seq(controls.time());
        bool threw_state = false;
        try
        {
            static_cast<void>(controls.time().apply(
                named("stop"), "stdin", [&stops] { stops.request(stop_source::kStopCommand); }));
        }
        catch (const std::runtime_error& e)
        {
            threw_state =
                std::string_view(e.what()).find("injected normal on_state failure") != std::string_view::npos;
        }
        CHECK(threw_state);
        CHECK(stops.requested());
        CHECK_EQ(wakes.load(), 1);
        CHECK(TimeCommandsAccess::gate_wake_seq(controls.time()) > seq_before);

        try
        {
            controls.time().detach("done");
        }
        catch (const std::runtime_error&)
        {
        }
        const std::uint64_t seq_detached = TimeCommandsAccess::gate_wake_seq(controls.time());
        const Command refused = controls.time().apply(named("stop"), "control_server");
        CHECK(!refused.accepted);
        CHECK_EQ(TimeCommandsAccess::gate_wake_seq(controls.time()), seq_detached);
    }

    // Case 4: publish() with throwing on_state after an external stop still fires on_stop_wake_
    // and wakes hold_before_start() promptly.
    {
        StopRequests stops;
        RunControls::Observers obs;
        obs.on_state = [](const RunState& st) {
            if (st.stop_requests > 0 && st.holding)
            {
                throw std::runtime_error("injected publish on_state failure");
            }
        };
        RunControls controls(stops, /*start_paused=*/true, std::move(obs), false);
        controls.set_time_lock({});
        std::atomic<int> wakes{0};
        controls.set_stop_wake([&wakes] { wakes.fetch_add(1, std::memory_order_relaxed); });

        std::promise<void> entered;
        auto entered_future = entered.get_future();
        TimeCommands::Hold hold_result = TimeCommands::Hold::None;
        std::jthread holder([&] {
            hold_result = controls.time().hold_before_start([&] { return stops.count() > 0; }, scaled_timeout(5s),
                                                            [&] { entered.set_value(); });
        });
        struct WakePublishOnExit
        {
            StopRequests& stops;
            RunControls& controls;
            ~WakePublishOnExit()
            {
                stops.request(stop_source::kStopCommand);
                controls.time().wake_hold();
                controls.time().detach("cleanup");
            }
        } const wake_publish_on_exit{stops, controls};

        CHECK(entered_future.wait_for(scaled_timeout(2s)) == std::future_status::ready);
        const auto t0 = Clock::now();
        stops.request(2);
        bool threw_publish = false;
        try
        {
            controls.publish();
        }
        catch (const std::runtime_error& e)
        {
            threw_publish =
                std::string_view(e.what()).find("injected publish on_state failure") != std::string_view::npos;
        }
        CHECK(threw_publish);
        CHECK_EQ(wakes.load(), 1);
        holder.join();
        CHECK(hold_result == TimeCommands::Hold::GaveUp);
        CHECK((Clock::now() - t0) < scaled_timeout(500ms));
    }
}

TEST_CASE(wait_gate_observer_settled_waits_for_in_flight_observer_and_handles_detach)
{
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::InProcessRegistry;
    using namespace vehicle_sil;
    using namespace vehicle_sil::runner;
    using namespace vehicle_sil::runner::detail;

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/true);
    controls.set_time_lock({});

    // Unattached: returns immediately.
    CHECK(TimeCommandsAccess::wait_gate_observer_settled(controls.time(), scaled_timeout(5s)));

    InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(options);
    attach_controller(controls.time(), controller, 10, std::nullopt);
    CHECK(TimeCommandsAccess::wait_gate_observer_settled(controls.time(), scaled_timeout(5s)));

    struct HookState
    {
        std::atomic<bool> block_first{true};
        std::atomic<int> calls{0};
        std::promise<void> entered;
        std::promise<void> release;
        std::shared_future<void> release_f = release.get_future().share();
    };
    auto hook = std::make_shared<HookState>();
    auto entered_f = hook->entered.get_future();

    TimeCommandsAccess::set_gate_wake(controls.time(), [hook] {
        hook->calls.fetch_add(1, std::memory_order_acq_rel);
        if (hook->block_first.exchange(false, std::memory_order_acq_rel))
        {
            hook->entered.set_value();
            hook->release_f.wait();
        }
    });
    struct ResetHook
    {
        TimeCommands& commands;
        ~ResetHook() noexcept
        {
            try
            {
                TimeCommandsAccess::set_gate_wake(commands, {});
                commands.detach("cleanup");
            }
            catch (...)
            {
            }
        }
    } const reset_hook{controls.time()};

    const std::uint64_t seq_before = TimeCommandsAccess::gate_wake_seq(controls.time());
    std::jthread pauser([&controller] { controller.pause(); });
    struct ReleaseOnExit
    {
        std::shared_ptr<HookState> hook;
        bool released = false;
        ~ReleaseOnExit() noexcept
        {
            if (!released)
            {
                try
                {
                    hook->release.set_value();
                }
                catch (...)
                {
                }
            }
        }
    } release_guard{hook};
    CHECK(entered_f.wait_for(scaled_timeout(5s)) == std::future_status::ready);

    // While the in-flight gate observer is still blocked, wait_gate_observer_settled() must not
    // report settled early.
    CHECK(!TimeCommandsAccess::wait_gate_observer_settled(controls.time(), 20ms));

    hook->release.set_value();
    release_guard.released = true;
    pauser.join();

    // Once the observer returns, wait_gate_observer_settled() succeeds immediately and gate_wake_seq
    // reflects the completed notification.
    CHECK(TimeCommandsAccess::wait_gate_observer_settled(controls.time(), scaled_timeout(5s)));
    CHECK(TimeCommandsAccess::gate_wake_seq(controls.time()) > seq_before);
    CHECK(hook->calls.load(std::memory_order_acquire) >= 1);

    TimeCommandsAccess::set_gate_wake(controls.time(), {});
    controls.time().detach("done");
    CHECK(TimeCommandsAccess::wait_gate_observer_settled(controls.time(), scaled_timeout(5s)));
}

TEST_CASE(peer_op_unsupported_run_includes_disabled_reason_and_start_paused_scenario_guidance)
{
    using namespace std::chrono_literals;
    using vehicle_sil::unit::eventually;
    using vehicle_sil::unit::InProcessRegistry;
    using namespace vehicle_sil;
    using namespace vehicle_sil::runner;
    using namespace vehicle_sil::runner::detail;

    // 1. Peer stop and mid-run peer start append the configured disabled reason while keeping UnsupportedRun.
    {
        Told t(/*start_paused=*/false);
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = false};
        SimulationController controller(options);
        attach_controller(t.controls.time(), controller, 10, std::nullopt);
        t.controls.set_phase(Phase::Running);

        // Without a disabled reason: baseline generic text.
        {
            PeerStopRequest req;
            req.participant = "Engine";
            req.connection_id = 1;
            const PeerStopIntake stop_res = t.controls.request_peer_stop(std::move(req));
            CHECK(!stop_res.accepted_for_watch);
            CHECK(stop_res.rejection == PeerStopRejection::UnsupportedRun);
            CHECK(stop_res.detail == "this run does not accept individual peer stops");

            PeerStartRequest sreq;
            sreq.participant = "Engine";
            const PeerStartIntake start_res = t.controls.request_peer_start(std::move(sreq));
            CHECK(!start_res.accepted_for_watch);
            CHECK(start_res.rejection == PeerStartRejection::UnsupportedRun);
            CHECK(start_res.detail == "this run does not accept mid-run individual peer starts");
        }

        // With a concrete disabled reason (e.g. from RunPlan::peer_control_disabled_reason).
        RunControlsAccess::set_peer_op_disabled_reason(t.controls, "fixed registry_uri is configured");
        {
            std::string stop_decision_detail;
            std::string stop_complete_detail;
            PeerStopRequest req;
            req.participant = "Engine";
            req.connection_id = 1;
            req.on_decision = [&](const PeerStopDecision& d) {
                CHECK(!d.accepted && d.rejection == PeerStopRejection::UnsupportedRun);
                stop_decision_detail = d.detail;
            };
            req.on_complete = [&](const PeerStopOutcome& o) {
                CHECK(o.completion == PeerStopCompletion::Rejected);
                stop_complete_detail = o.detail;
            };
            const PeerStopIntake stop_res = t.controls.request_peer_stop(std::move(req));
            CHECK(!stop_res.accepted_for_watch);
            CHECK(stop_res.rejection == PeerStopRejection::UnsupportedRun);
            const std::string expected_stop =
                "this run does not accept individual peer stops: fixed registry_uri is configured";
            CHECK(stop_res.detail == expected_stop);
            CHECK(stop_decision_detail == expected_stop);
            CHECK(stop_complete_detail == expected_stop);
        }
        {
            std::string start_decision_detail;
            std::string start_complete_detail;
            PeerStartRequest sreq;
            sreq.participant = "Engine";
            sreq.on_decision = [&](const PeerStartDecision& d) {
                CHECK(!d.accepted && d.rejection == PeerStartRejection::UnsupportedRun);
                start_decision_detail = d.detail;
            };
            sreq.on_complete = [&](const PeerStartOutcome& o) {
                CHECK(o.completion == PeerStartCompletion::Rejected);
                start_complete_detail = o.detail;
            };
            const PeerStartIntake start_res = t.controls.request_peer_start(std::move(sreq));
            CHECK(!start_res.accepted_for_watch);
            CHECK(start_res.rejection == PeerStartRejection::UnsupportedRun);
            const std::string expected_start =
                "this run does not accept mid-run individual peer starts: fixed registry_uri is configured";
            CHECK(start_res.detail == expected_start);
            CHECK(start_decision_detail == expected_start);
            CHECK(start_complete_detail == expected_start);
        }

        // Opening intake clears the disabled reason and accepts peer ops.
        RunControlsAccess::open_peer_op_intake(t.controls);
        {
            PeerStartRequest sreq;
            sreq.participant = "Engine";
            CHECK(t.controls.request_peer_start(std::move(sreq)).accepted_for_watch);
            static_cast<void>(RunControlsAccess::close_peer_op_intake(t.controls));
        }

        t.controls.time().detach("done");
    }

    // 2. Dynamic run_scenario while held at step 0 (--start-paused) keeps kNotSetUp and clarifies resume vs step.
    {
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false, /*allow_scenarios=*/true);
        controls.set_control_server(true);
        controls.set_time_lock({});
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        SimulationController controller(options);
        attach_controller(controls.time(), controller, 10, std::nullopt);

        std::atomic<bool> holding_entered{false};
        std::atomic<bool> release_hold{false};
        std::jthread holder([&] {
            static_cast<void>(controls.time().hold_before_start(
                [&] {
                    holding_entered.store(true, std::memory_order_release);
                    return release_hold.load(std::memory_order_acquire) || stops.count() > 0;
                },
                5ms));
        });
        CHECK(eventually([&] { return holding_entered.load(std::memory_order_acquire) && controls.state().holding; },
                         5s));

        DynamicScenarioRequest req;
        req.command_id = 42;
        req.yaml = "vehicle_sil_scenario: 2\nsteps: []\n";
        const Command refused = controls.submit_dynamic_scenario(req, "stdin");
        CHECK(!refused.accepted);
        CHECK(refused.reason == reason::kNotSetUp);
        CHECK(refused.message ==
              "the simulation is held before its first step (--start-paused): resume it first so the "
              "dynamic scenario can advance (a step leaves step-0 hold but keeps the simulation paused)");

        release_hold.store(true, std::memory_order_release);
        controls.time().wake_hold();
        holder.join();
        controls.time().detach("done");
    }
}
