// SPDX-License-Identifier: MIT
//
// The rules of a run's controls (vehicle_sil::runner::decide(), control_rules.hpp): every row of the table with
// its code and its message, the order of the rows, where the two entries differ, the answer
// without arguments (allowed()) and what is refused for the whole run (always_refused()). Then
// the same rules where they are used: what TimeCommands::allowed() says and what apply() does
// agree, in every state of the time commands. Last, the time lock in the time commands: the
// commands that come before it wait and are decided with it, in their order.

#include "test_harness.hpp"

#include "launch_test_util.hpp"
#include "silkit_test_util.hpp"
#include "time_commands_internal.hpp"

#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/runner/control_rules.hpp"
#include "vehicle_sil/runner/run_controls.hpp"
#include "vehicle_sil/runner/time_commands.hpp"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <limits>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {

using namespace vehicle_sil;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;

constexpr Operation kAllOperations[] = {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil,
                                        Operation::Speed, Operation::Stop,   Operation::Write, Operation::Unknown};
constexpr Operation kTimeOperations[] = {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil,
                                         Operation::Speed};
constexpr Entry kEntries[] = {Entry::Stdin, Entry::ControlServer, Entry::Api};
constexpr ControlStage kStages[] = {ControlStage::SettingUp, ControlStage::Attached, ControlStage::Detached};

ControlSituation situation(ControlStage stage, bool paused = false, bool scenario = false, bool locked = false,
                           bool free = false)
{
    return ControlSituation{stage, paused, scenario, locked, free};
}

/// A run that is connected outside the simulation: with the lock (--time-policy realtime), or with
/// its time left to the user (free). kNotOutside: a run that is not connected.
const TimeLock kNotOutside{};
const TimeLock kLocked{true, {"CAN1"}, {}};
const TimeLock kFree{false, {}, {"Gateway"}};

/// A command of `operation` as it comes, with arguments that are in range.
Command command(Operation operation)
{
    Command c;
    c.name = operation == Operation::Unknown ? "jump" : operation_name(operation);
    c.accepted = true;
    if (operation == Operation::Step)
    {
        c.ms = 10;
    }
    else if (operation == Operation::RunUntil)
    {
        c.at_ms = 50;
    }
    else if (operation == Operation::Speed)
    {
        c.speed = 2.0;
    }
    return c;
}

/// decide() for `c`, by its own name.
Decision decide_command(const ControlSituation& s, Entry entry, const Command& c)
{
    const Operation operation = *c.name == "write" ? Operation::Write : command_operation(*c.name);
    return decide(s, entry, operation, *c.name, &c);
}

void check_refused(const Decision& d, const char* reason, const std::string& message)
{
    CHECK(!d.ok);
    check_text(d.reason, reason, "reason");
    check_text(d.message, message, "message");
}

const std::string kScenarioMessage =
    "this run plays a scenario, and until it ends only the scenario writes variables, so that the same scenario always "
    "gives the same result; a client can read values, pause, step and change the speed (the result stays the same), and "
    "stop the run";

/// The same answer: taken or not, the reason and the message.
bool same(const Decision& a, const Decision& b)
{
    return a.ok == b.ok && a.reason == b.reason && a.message == b.message;
}

} // namespace

TEST_CASE(control_rules_name_the_operations_and_the_entries)
{
    for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil, Operation::Speed,
                              Operation::Stop})
    {
        CHECK(command_operation(operation_name(o)) == o);
    }
    check_text(operation_name(Operation::RunUntil), "run_until");
    check_text(operation_name(Operation::Write), "write");
    // A write is no command of the time commands, and neither is anything else.
    CHECK(command_operation("write") == Operation::Unknown);
    CHECK(command_operation("") == Operation::Unknown);
    CHECK(command_operation("Pause") == Operation::Unknown);
    check_text(entry_name(Entry::Stdin), "stdin");
    check_text(entry_name(Entry::ControlServer), "control_server");
    check_text(entry_name(Entry::Api), "api");
    CHECK(entry_of("control_server") == Entry::ControlServer);
    CHECK(entry_of("stdin") == Entry::Stdin);
    CHECK(entry_of("api") == Entry::Api);
    // No other text is an entry: nothing falls to the entry with the fewer rules.
    CHECK(!entry_of("anything else"));
    CHECK(!entry_of("Control_Server"));
    CHECK(!entry_of("API"));
    CHECK(!entry_of(""));
}

TEST_CASE(control_rules_take_what_no_row_refuses)
{
    // Attached and paused, no scenario, no lock: every operation there is, from both entries.
    const ControlSituation s = situation(ControlStage::Attached, true);
    for (const Entry entry : kEntries)
    {
        for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil,
                                  Operation::Speed, Operation::Stop})
        {
            const Command c = command(o);
            const Decision d = decide_command(s, entry, c);
            CHECK(d.ok);
            CHECK(d.reason.empty());
            CHECK(d.message.empty());
        }
    }
    CHECK(decide(s, Entry::ControlServer, Operation::Write, "write", nullptr).ok);
    // Setting up: what needs no step of the controller is kept for it.
    for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Speed, Operation::Stop})
    {
        const Command c = command(o);
        CHECK(decide_command(situation(ControlStage::SettingUp), Entry::Stdin, c).ok);
        CHECK(decide_command(situation(ControlStage::SettingUp), Entry::ControlServer, c).ok);
    }
    // A speed of max (no value), a step without "ms" (one step), the ends of the ranges.
    Command c = command(Operation::Speed);
    c.speed.reset();
    CHECK(decide_command(s, Entry::Stdin, c).ok);
    for (const double speed : {kMinSpeed, kMaxSpeed})
    {
        c.speed = speed;
        CHECK(decide_command(s, Entry::Stdin, c).ok);
    }
    c = command(Operation::Step);
    c.ms.reset();
    CHECK(decide_command(s, Entry::Stdin, c).ok);
    for (const std::int64_t ms : {std::int64_t{1}, kMaxMillis})
    {
        c.ms = ms;
        CHECK(decide_command(s, Entry::Stdin, c).ok);
    }
    for (const Operation o : {Operation::Pause, Operation::RunUntil})
    {
        c = command(o);
        for (const std::int64_t at : {std::int64_t{0}, kMaxMillis})
        {
            c.at_ms = at;
            CHECK(decide_command(s, Entry::ControlServer, c).ok);
        }
    }
}

TEST_CASE(control_rules_row_scenario_running_refuses_a_control_server_the_write_alone)
{
    for (const ControlStage stage : kStages)
    {
        for (const bool paused : {false, true})
        {
            const ControlSituation s = situation(stage, paused, true);
            check_refused(decide(s, Entry::ControlServer, Operation::Write, "write", nullptr), "scenario-running",
                          kScenarioMessage);
            // No time command is refused for the scenario, from either entry: with their
            // arguments and without (allowed()).
            for (const Entry entry : kEntries)
            {
                for (const Operation o : kTimeOperations)
                {
                    const Command c = command(o);
                    CHECK(decide_command(s, entry, c).reason != "scenario-running");
                    CHECK(decide(s, entry, o, operation_name(o), nullptr).reason != "scenario-running");
                }
            }
        }
    }
    // Without a scenario the row refuses nothing.
    CHECK(decide(situation(ControlStage::Attached), Entry::ControlServer, Operation::Write, "write", nullptr).ok);
}

TEST_CASE(control_rules_a_scenario_changes_no_answer_to_a_time_command)
{
    // Every time command and the stop, in every situation: the answer with a scenario is the
    // answer without one, and but for the stop it is the same from standard input and from a
    // control server. (So a scenario's run is paused, stepped and set to a speed as any other, by
    // whoever asks.)
    for (const ControlStage stage : kStages)
    {
        for (const bool paused : {false, true})
        {
            for (const int outside : {0, 1, 2}) // no lock, the lock, the time left to the user
            {
                const ControlSituation with = situation(stage, paused, true, outside == 1, outside == 2);
                const ControlSituation without = situation(stage, paused, false, outside == 1, outside == 2);
                for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil,
                                          Operation::Speed, Operation::Stop})
                {
                    Command c = command(o);
                    const Decision by_stdin = decide_command(with, Entry::Stdin, c);
                    const Decision by_server = decide_command(with, Entry::ControlServer, c);
                    CHECK(same(by_stdin, decide_command(without, Entry::Stdin, c)));
                    CHECK(same(by_server, decide_command(without, Entry::ControlServer, c)));
                    CHECK(allowed(with, Entry::ControlServer, o) == allowed(without, Entry::ControlServer, o));
                    if (o != Operation::Stop)
                    {
                        CHECK(same(by_stdin, by_server));
                        CHECK(allowed(with, Entry::Stdin, o) == allowed(with, Entry::ControlServer, o));
                    }
                    // A pause and a run_until at a time, a speed of max.
                    c.at_ms = 40;
                    c.speed.reset();
                    CHECK(same(decide_command(with, Entry::Stdin, c), decide_command(without, Entry::Stdin, c)));
                    CHECK(same(decide_command(with, Entry::ControlServer, c), decide_command(without, Entry::ControlServer, c)));
                }
            }
        }
    }
    // Attached and going, a control server's client pauses a scenario's run; paused, it steps it.
    const Command pause = command(Operation::Pause);
    CHECK(decide_command(situation(ControlStage::Attached, false, true), Entry::ControlServer, pause).ok);
    const Command step = command(Operation::Step);
    CHECK(decide_command(situation(ControlStage::Attached, true, true), Entry::ControlServer, step).ok);
}

TEST_CASE(control_rules_row_not_running_refuses_everything_once_detached_but_a_stop_of_stdin)
{
    const ControlSituation s = situation(ControlStage::Detached, true);
    for (const Entry entry : kEntries)
    {
        for (const Operation o : kAllOperations)
        {
            if (o == Operation::Write || (o == Operation::Stop && (entry == Entry::Stdin || entry == Entry::Api)))
            {
                continue;
            }
            const Command c = command(o);
            check_refused(decide_command(s, entry, c), "not-running",
                          "the simulation is not running (it is over, or it did not start): " + *c.name +
                              " works from the start of the run until the simulation ends");
        }
    }
    // The difference of the entries: a stop from standard input or api is a stop request whenever it
    // comes; a control server's is refused once the simulation is over (its result stays).
    const Command stop = command(Operation::Stop);
    CHECK(decide_command(s, Entry::Stdin, stop).ok);
    CHECK(decide_command(s, Entry::Api, stop).ok);
    check_refused(decide_command(s, Entry::ControlServer, stop), "not-running",
                  "the simulation is not running (it is over, or it did not start): stop works from the start of the "
                  "run until the simulation ends");
    // A write does not go through the time commands: the row does not look at it. (Standard
    // input and api have no write: there the name is refused as any other, as before the end.)
    CHECK(decide(s, Entry::ControlServer, Operation::Write, "write", nullptr).ok);
    check_refused(decide(s, Entry::Stdin, Operation::Write, "write", nullptr), "not-running",
                  "the simulation is not running (it is over, or it did not start): write works from the start of the "
                  "run until the simulation ends");
    check_refused(decide(s, Entry::Api, Operation::Write, "write", nullptr), "not-running",
                  "the simulation is not running (it is over, or it did not start): write works from the start of the "
                  "run until the simulation ends");
    // Before a command's arguments: a step out of range is told that the run is over.
    Command step = command(Operation::Step);
    step.ms = 0;
    CHECK(decide_command(s, Entry::Stdin, step).reason == "not-running");
}

TEST_CASE(control_rules_row_not_running_says_how_the_simulation_ended_when_it_is_known)
{
    ControlSituation s = situation(ControlStage::Detached, true);
    s.end = "it was aborted because participant 'Bms' failed: its process exited with code 1";
    for (const Entry entry : kEntries)
    {
        for (const Operation o : kTimeOperations)
        {
            const Command c = command(o);
            check_refused(decide_command(s, entry, c), "not-running",
                          "the simulation is not running: it was aborted because participant 'Bms' failed: its process "
                          "exited with code 1; " +
                              *c.name + " works from the start of the run until the simulation ends");
        }
    }
    // The state's answer is the same (allowed() of the state event).
    check_text(allowed(s, Entry::ControlServer, Operation::RunUntil).message,
               "the simulation is not running: it was aborted because participant 'Bms' failed: its process exited with "
               "code 1; run_until works from the start of the run until the simulation ends");
    // What the row refuses and with which code does not depend on it.
    for (const Entry entry : kEntries)
    {
        for (const Operation o : kAllOperations)
        {
            const Command c = command(o);
            const Decision with = decide_command(s, entry, c);
            const Decision without = decide_command(situation(ControlStage::Detached, true), entry, c);
            CHECK(with.ok == without.ok);
            check_text(with.reason, without.reason, "reason");
        }
    }
}

TEST_CASE(control_rules_row_not_a_time_command_refuses_other_names)
{
    for (const ControlStage stage : {ControlStage::SettingUp, ControlStage::Attached})
    {
        for (const Entry entry : kEntries)
        {
            const Command c = command(Operation::Unknown);
            check_refused(decide_command(situation(stage, true), entry, c), "not-a-time-command",
                          "'jump' is no time command: the time commands are pause, resume, step, run_until and speed");
        }
        check_refused(decide(situation(stage), Entry::Stdin, Operation::Write, "write", nullptr), "not-a-time-command",
                      "'write' is no time command: the time commands are pause, resume, step, run_until and speed");
        check_refused(decide(situation(stage), Entry::Api, Operation::Write, "write", nullptr), "not-a-time-command",
                      "'write' is no time command: the time commands are pause, resume, step, run_until and speed");
    }
    Command none;
    none.name = "";
    check_refused(decide_command(situation(ControlStage::Attached), Entry::Stdin, none), "not-a-time-command",
                  "'' is no time command: the time commands are pause, resume, step, run_until and speed");
}

TEST_CASE(control_rules_row_outside_real_time_refuses_what_moves_the_time_away_from_real_time)
{
    for (const Entry entry : kEntries)
    {
        for (const ControlStage stage : {ControlStage::SettingUp, ControlStage::Attached})
        {
            const ControlSituation s = situation(stage, true, false, true);
            for (const Operation o : {Operation::Pause, Operation::Step, Operation::RunUntil, Operation::Speed})
            {
                const Command c = command(o); // the speed: 2
                check_refused(decide_command(s, entry, c), "outside-real-time",
                              "this run is connected outside the simulation and keeps to real time: " +
                                  *c.name + (o == Operation::Speed ? " other than 1" : "") +
                                  " is refused, because what is connected does not wait while the virtual time stands "
                                  "still, jumps or goes at another speed (a resume, a speed of 1 and a stop are taken)");
            }
            // A speed of max is refused, a speed of 1 is taken; so are a resume and a stop.
            Command speed = command(Operation::Speed);
            speed.speed.reset();
            CHECK(decide_command(s, entry, speed).reason == "outside-real-time");
            speed.speed = 1.0;
            CHECK(decide_command(s, entry, speed).ok);
            const Command resume = command(Operation::Resume);
            CHECK(decide_command(s, entry, resume).ok);
            const Command stop = command(Operation::Stop);
            CHECK(decide_command(s, entry, stop).ok);
        }
        // The lock is not about writes.
        CHECK(decide(situation(ControlStage::Attached, false, false, true), Entry::ControlServer, Operation::Write, "write",
                     nullptr)
                  .ok);
        // Before the rows that tell how to get the operation (there is no way while locked), and
        // before the ranges; after the end of the run.
        Command step = command(Operation::Step);
        CHECK(decide_command(situation(ControlStage::SettingUp, false, false, true), entry, step).reason == "outside-real-time");
        step.ms = 0;
        CHECK(decide_command(situation(ControlStage::Attached, true, false, true), entry, step).reason == "outside-real-time");
        CHECK(decide_command(situation(ControlStage::Detached, true, false, true), entry, step).reason == "not-running");
    }
    // The lock holds in a run with a scenario as in any other, for both entries: the scenario does
    // not answer first.
    const Command pause = command(Operation::Pause);
    CHECK(decide_command(situation(ControlStage::Attached, false, true, true), Entry::ControlServer, pause).reason ==
          "outside-real-time");
    CHECK(decide_command(situation(ControlStage::Attached, false, true, true), Entry::Stdin, pause).reason ==
          "outside-real-time");
    // Unlocked, the row refuses nothing: the same commands are taken. So in a run that is
    // connected outside with its time left to the user.
    CHECK(decide_command(situation(ControlStage::Attached, true), Entry::Stdin, pause).ok);
    for (const Entry entry : kEntries)
    {
        for (const Operation o : kTimeOperations)
        {
            const ControlSituation free = situation(ControlStage::Attached, true, false, false, true);
            const Command c = command(o);
            const Decision d = decide_command(free, entry, c);
            CHECK(d.ok);
            // The lock's row is the only one that looks at it.
            const Decision plain = decide_command(situation(ControlStage::Attached, true), entry, c);
            CHECK_EQ(d.ok, plain.ok);
        }
    }
}

TEST_CASE(control_rules_rows_of_the_arguments_refuse_what_is_out_of_range_or_missing)
{
    const ControlSituation s = situation(ControlStage::Attached, true);
    for (const Entry entry : kEntries)
    {
        Command speed = command(Operation::Speed);
        for (const double bad : {0.0, -1.0, 1e-7, 1.0000001e6, std::numeric_limits<double>::quiet_NaN(),
                                 std::numeric_limits<double>::infinity()})
        {
            speed.speed = bad;
            check_refused(decide_command(s, entry, speed), "out-of-range",
                          "the speed must be from 0.000001 to 1000000 simulation seconds per wall-clock second, or max");
        }
        Command step = command(Operation::Step);
        for (const std::int64_t bad : {std::int64_t{0}, std::int64_t{-5}, kMaxMillis + 1})
        {
            step.ms = bad;
            check_refused(decide_command(s, entry, step), "out-of-range", "step needs a time from 1 to 1000000000000 ms");
        }
        Command until = command(Operation::RunUntil);
        until.at_ms.reset();
        check_refused(decide_command(s, entry, until), "missing-argument", "run_until needs the time to stand still at");
        for (const Operation o : {Operation::Pause, Operation::RunUntil})
        {
            Command at = command(o);
            for (const std::int64_t bad : {std::int64_t{-1}, kMaxMillis + 1})
            {
                at.at_ms = bad;
                check_refused(decide_command(s, entry, at), "out-of-range",
                              *at.name + " at a time needs a time from 0 to 1000000000000 ms");
            }
        }
        // An "at_ms" on another command is not looked at.
        Command resume = command(Operation::Resume);
        resume.at_ms = -1;
        CHECK(decide_command(s, entry, resume).ok);
        // Before the rows of the state: a step out of range is told so also while not paused
        // and while setting up.
        step.ms = 0;
        CHECK(decide_command(situation(ControlStage::Attached, false), entry, step).reason == "out-of-range");
        CHECK(decide_command(situation(ControlStage::SettingUp, true), entry, step).reason == "out-of-range");
        until.at_ms = -1;
        CHECK(decide_command(situation(ControlStage::SettingUp), entry, until).reason == "out-of-range");
    }
}

TEST_CASE(control_rules_run_until_before_the_time_it_stands_still_at_is_refused_only_while_standing_still)
{
    for (const Entry entry : kEntries)
    {
        ControlSituation standing = situation(ControlStage::Attached, true);
        standing.standing_ms = 1000;
        Command until = command(Operation::RunUntil);
        until.at_ms = 500;
        check_refused(decide_command(standing, entry, until), "out-of-range",
                      "run_until 500 ms is before the current time 1000 ms, where the simulation stands still, and "
                      "time does not go back: give a time of 1000 ms or later");
        until.at_ms = 1000; // the same time: nothing to do, as before
        CHECK(decide_command(standing, entry, until).ok);
        until.at_ms = 1001;
        CHECK(decide_command(standing, entry, until).ok);
        // Running: the time may pass the target before the request arrives, which is no mistake.
        until.at_ms = 500;
        CHECK(decide_command(situation(ControlStage::Attached, false), entry, until).ok);
        // Only run_until: a pause at a time keeps its meaning.
        Command pause = command(Operation::Pause);
        pause.at_ms = 500;
        CHECK(decide_command(standing, entry, pause).ok);
    }
}

TEST_CASE(control_rules_rows_not_set_up_and_not_paused_refuse_a_step_or_a_time_too_early)
{
    for (const Entry entry : kEntries)
    {
        // Setting up (paused or not): a step, a pause at a time, a run_until.
        for (const bool paused : {false, true})
        {
            const ControlSituation s = situation(ControlStage::SettingUp, paused);
            const Command step = command(Operation::Step);
            check_refused(decide_command(s, entry, step), "not-set-up",
                          "the simulation has not been set up yet: step works once the simulation stands still");
            for (const Operation o : {Operation::Pause, Operation::RunUntil})
            {
                Command at = command(o);
                at.at_ms = 50;
                check_refused(decide_command(s, entry, at), "not-set-up",
                              "the simulation has not been set up yet: " + *at.name +
                                  " at a time works once the participants have been started");
            }
            // A pause without a time is kept for the controller.
            const Command pause = command(Operation::Pause);
            CHECK(decide_command(s, entry, pause).ok);
        }
        // Attached and not paused: only the step.
        const ControlSituation s = situation(ControlStage::Attached, false);
        const Command step = command(Operation::Step);
        check_refused(decide_command(s, entry, step), "not-paused",
                      "step works while the simulation is paused: pause it first");
        const Command until = command(Operation::RunUntil);
        CHECK(decide_command(s, entry, until).ok);
    }
}

TEST_CASE(control_rules_allowed_answers_without_arguments_and_gives_the_ranges)
{
    const ControlSituation paused = situation(ControlStage::Attached, true);
    for (const Entry entry : kEntries)
    {
        const Allowed step = allowed(paused, entry, Operation::Step);
        CHECK(step.ok);
        CHECK(step.reason.empty());
        CHECK(step.message.empty());
        CHECK(step.range.has_value());
        CHECK_EQ(step.range->min, 1.0);
        CHECK_EQ(step.range->max, static_cast<double>(kMaxMillis));
        const Allowed speed = allowed(paused, entry, Operation::Speed);
        CHECK(speed.ok);
        CHECK(speed.range.has_value());
        CHECK_EQ(speed.range->min, kMinSpeed);
        CHECK_EQ(speed.range->max, kMaxSpeed);
        for (const Operation o : {Operation::Pause, Operation::Resume, Operation::RunUntil, Operation::Stop})
        {
            const Allowed a = allowed(paused, entry, o);
            CHECK(a.ok);
            CHECK(!a.range);
        }
        // Refused: the code and the message of the row, by the operation's name; the range all
        // the same (what the argument would have to be), and no caution in a run that is not
        // connected outside.
        const Allowed early = allowed(situation(ControlStage::Attached, false), entry, Operation::Step);
        CHECK(!early.ok);
        check_text(early.reason, "not-paused");
        check_text(early.message, "step works while the simulation is paused: pause it first");
        CHECK(early.range.has_value());
        CHECK_EQ(early.range->min, 1.0);
        CHECK_EQ(early.range->max, static_cast<double>(kMaxMillis));
        CHECK(!early.caution && !step.caution && !speed.caution);
        CHECK(allowed(situation(ControlStage::Detached), entry, Operation::Speed).range.has_value());
        CHECK(!allowed(situation(ControlStage::Detached), entry, Operation::Pause).range);
        // Without arguments a run_until has a time and a pause has none.
        const Allowed until = allowed(situation(ControlStage::SettingUp), entry, Operation::RunUntil);
        check_text(until.reason, "not-set-up");
        check_text(until.message, "the simulation has not been set up yet: run_until at a time works once the participants "
                                  "have been started");
        CHECK(allowed(situation(ControlStage::SettingUp), entry, Operation::Pause).ok);
        check_text(allowed(situation(ControlStage::SettingUp), entry, Operation::Step).reason, "not-set-up");
        // Locked: the speed is taken, at 1 only; what stops the time is not.
        const ControlSituation locked = situation(ControlStage::Attached, true, false, true);
        const Allowed one = allowed(locked, entry, Operation::Speed);
        CHECK(one.ok);
        CHECK(one.range.has_value());
        CHECK_EQ(one.range->min, 1.0);
        CHECK_EQ(one.range->max, 1.0);
        for (const Operation o : {Operation::Pause, Operation::Step, Operation::RunUntil})
        {
            const Allowed a = allowed(locked, entry, o);
            CHECK(!a.ok);
            check_text(a.reason, "outside-real-time");
            CHECK(a.range.has_value() == (o == Operation::Step)); // a step has its range, taken or not
        }
        CHECK(allowed(locked, entry, Operation::Resume).ok);
        CHECK(allowed(locked, entry, Operation::Stop).ok);
        CHECK(!one.caution && !allowed(locked, entry, Operation::Pause).caution);
        // Connected outside with the time left to the user: what the lock would refuse is taken
        // with a caution; what it would take has none. The ranges are those without a lock.
        const ControlSituation free = situation(ControlStage::Attached, true, false, false, true);
        for (const Operation o : {Operation::Pause, Operation::Step, Operation::RunUntil, Operation::Speed})
        {
            const Allowed a = allowed(free, entry, o);
            CHECK(a.ok);
            CHECK(a.caution.has_value());
            check_text(a.caution->code, "outside-not-real-time");
            check_text(a.caution->message,
                       std::string("this run is connected outside the simulation and its time is left to you: ") +
                           operation_name(o) + (o == Operation::Speed ? " other than 1" : "") +
                           " is taken, but what is connected does not wait for the virtual time and its bridge still "
                           "carries frames both ways (frames from outside pile up while the simulation stands still); the "
                           "run then ends with the note outside-time-changed");
        }
        CHECK_EQ(allowed(free, entry, Operation::Speed).range->max, kMaxSpeed);
        CHECK(!allowed(free, entry, Operation::Resume).caution);
        CHECK(!allowed(free, entry, Operation::Stop).caution);
        // A refusal has no caution: the reason says what there is to know.
        const Allowed not_paused = allowed(situation(ControlStage::Attached, false, false, false, true), entry, Operation::Step);
        CHECK(!not_paused.ok && !not_paused.caution);
        CHECK(!allowed(situation(ControlStage::Detached, false, false, false, true), entry, Operation::Speed).caution);
    }
    // A write is not about the time: no caution.
    CHECK(!allowed(situation(ControlStage::Attached, true, false, false, true), Entry::ControlServer, Operation::Write).caution);
    // The entries: a write, a scenario, a stop once detached.
    CHECK(allowed(paused, Entry::ControlServer, Operation::Write).ok);
    check_text(allowed(paused, Entry::Stdin, Operation::Write).reason, "not-a-time-command");
    check_text(allowed(paused, Entry::Api, Operation::Write).reason, "not-a-time-command");
    const ControlSituation playing = situation(ControlStage::Attached, false, true);
    check_text(allowed(playing, Entry::ControlServer, Operation::Write).reason, "scenario-running");
    check_text(allowed(playing, Entry::ControlServer, Operation::Write).message, kScenarioMessage);
    CHECK(allowed(playing, Entry::ControlServer, Operation::Pause).ok);
    CHECK(allowed(playing, Entry::Stdin, Operation::Pause).ok);
    CHECK(allowed(playing, Entry::Api, Operation::Pause).ok);
    CHECK(allowed(playing, Entry::ControlServer, Operation::Stop).ok);
    CHECK(allowed(situation(ControlStage::Detached), Entry::Stdin, Operation::Stop).ok);
    CHECK(allowed(situation(ControlStage::Detached), Entry::Api, Operation::Stop).ok);
    check_text(allowed(situation(ControlStage::Detached), Entry::ControlServer, Operation::Stop).reason, "not-running");
}

TEST_CASE(control_rules_always_refused_is_the_write_of_a_control_server_while_a_scenario_plays)
{
    const std::optional<Decision> only = always_refused(true, Entry::ControlServer, Operation::Write);
    CHECK(only.has_value());
    check_refused(*only, "scenario-running", kScenarioMessage);
    // Without a scenario a control server's client writes.
    CHECK(!always_refused(false, Entry::ControlServer, Operation::Write));
    // No time command and no stop is refused for the whole run, with a scenario or without, from
    // either entry.
    for (const bool scenario : {false, true})
    {
        for (const Entry entry : kEntries)
        {
            for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil,
                                      Operation::Speed, Operation::Stop})
            {
                CHECK(!always_refused(scenario, entry, o));
            }
        }
        // Standard input and api have no write: their refusal is not one reason for the whole run
        // (the name is no time command, and once the run is over that is what is said).
        CHECK(!always_refused(scenario, Entry::Stdin, Operation::Write));
        CHECK(!always_refused(scenario, Entry::Api, Operation::Write));
    }

    // The same from the controls of a run, whenever it is asked.
    StopRequests stops;
    RunControls playing(stops, false, RunControls::Observers{}, true);
    const std::optional<Decision> before = playing.always_refused(Entry::ControlServer, Operation::Write);
    CHECK(before.has_value());
    check_refused(*before, "scenario-running", kScenarioMessage);
    CHECK(!playing.always_refused(Entry::ControlServer, Operation::Pause));
    playing.time().detach();
    const std::optional<Decision> after = playing.always_refused(Entry::ControlServer, Operation::Write);
    CHECK(after.has_value());
    check_text(after->reason, "scenario-running");
    CHECK(!playing.always_refused(Entry::ControlServer, Operation::Pause)); // refused now, not for the whole run
    RunControls free(stops);
    CHECK(!free.always_refused(Entry::ControlServer, Operation::Write));
    free.time().detach();
    CHECK(!free.always_refused(Entry::ControlServer, Operation::Write));
}

TEST_CASE(control_rules_allowed_and_apply_agree_in_every_state_of_the_time_commands)
{
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);

    enum class State
    {
        Before,       ///< before the controller is attached
        BeforePaused, ///< the same, started paused
        Running,      ///< attached, not paused
        PausePending, ///< attached, pause requested before actual pause
        Holding,      ///< attached, in the hold before the first step
        After,        ///< detached
    };
    // What each state is to the rules.
    const auto expected = [](State state, bool scenario, const TimeLock& lock) {
        const ControlStage stage = state == State::Before || state == State::BeforePaused ? ControlStage::SettingUp
                                   : state == State::After                                 ? ControlStage::Detached
                                                                                           : ControlStage::Attached;
        const bool paused = state == State::BeforePaused || state == State::Holding;
        return ControlSituation{stage, paused, scenario, lock.locked, !lock.locked && !lock.because().empty()};
    };
    int refused = 0;
    int taken = 0;
    int locked_out = 0;
    for (const State state :
         {State::Before, State::BeforePaused, State::Running, State::PausePending, State::Holding, State::After})
    {
        for (const bool scenario : {false, true})
        {
            for (const TimeLock* const lock : {&kNotOutside, &kLocked, &kFree})
            {
                for (const Entry entry : kEntries)
                {
                    for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil,
                                              Operation::Speed, Operation::Stop})
                    {
                        // Each question on time commands of its own: an accepted command changes them.
                        const bool start_paused = state == State::BeforePaused || state == State::Holding;
                        StopRequests stops;
                        RunControls controls(stops, start_paused, RunControls::Observers{}, scenario);
                        TimeCommands& commands = controls.time();
                        controls.set_time_lock(*lock);
                        std::thread window;
                        if (state != State::Before && state != State::BeforePaused)
                        {
                            vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
                        }
                        if (state == State::PausePending)
                        {
                            Command pause = command(Operation::Pause);
                            // A pause is refused under the lock: this state is then one started paused.
                            if (!commands.apply(pause, "stdin").accepted)
                            {
                                continue;
                            }
                        }
                        if (state == State::Holding)
                        {
                            std::atomic<bool> began{false};
                            window = std::thread([&] {
                                static_cast<void>(commands.hold_before_start([] { return false; }, std::chrono::milliseconds(5),
                                                                             [&] { began = true; }));
                            });
                            while (!began.load())
                            {
                                std::this_thread::yield();
                            }
                        }
                        if (state == State::After)
                        {
                            commands.detach();
                        }
                        const Allowed asked = controls.allowed(o, entry);
                        const Allowed by_the_rules = allowed(expected(state, scenario, *lock), entry, o);
                        CHECK_EQ(asked.ok, by_the_rules.ok);
                        check_text(asked.reason, by_the_rules.reason, "reason");
                        check_text(asked.message, by_the_rules.message, "message");
                        CHECK_EQ(asked.range.has_value(), by_the_rules.range.has_value());
                        CHECK(asked.caution == by_the_rules.caution);
                        CHECK(asked.range == by_the_rules.range);
                        // A speed of 1: the one that is in range under the lock too.
                        Command c = command(o);
                        if (o == Operation::Speed)
                        {
                            c.speed = 1.0;
                        }
                        const Command done = commands.apply(c, entry_name(entry));
                        CHECK(!done.pending);
                        CHECK_EQ(done.accepted, asked.ok);
                        check_text(done.message, asked.message, "the refusal");
                        check_text(done.reason, asked.reason, "the refusal's code");
                        // The lock is the answer for what moves the time away from real time, from
                        // either entry, with or without a scenario, unless the row before it has
                        // refused already (the end of the run).
                        if (lock->locked && (o == Operation::Pause || o == Operation::Step || o == Operation::RunUntil))
                        {
                            CHECK(!done.accepted);
                            CHECK_EQ(done.reason == "outside-real-time", state != State::After);
                            ++locked_out;
                        }
                        ++(done.accepted ? taken : refused);
                        commands.detach();
                        if (window.joinable())
                        {
                            window.join();
                        }
                    }
                }
            }
        }
    }
    CHECK(taken > 0);
    CHECK(refused > 0);
    CHECK(locked_out > 0);
}

TEST_CASE(time_commands_take_a_stop_of_stdin_after_the_run_and_refuse_under_the_time_lock)
{
    // A stop from standard input: taken once detached too (the row of the entries; the launcher's
    // reader does not send its stop through apply(), and would get the same answer).
    TimeCommands over;
    over.set_time_lock(kNotOutside);
    over.detach();
    const Command stop = command(Operation::Stop);
    CHECK(over.apply(stop, "stdin").accepted);
    CHECK(over.apply(stop, "api").accepted);
    CHECK(!over.apply(stop, "control_server").accepted);

    // The time lock: what moves the time away from real time is refused with its event, and
    // nothing of it is kept for the controller.
    std::vector<std::string> events;
    TimeCommands commands(false, [&events](const Command& c, std::string_view source) {
        events.push_back(*c.name + " " + std::string(source) + (c.accepted ? " accepted" : " refused: " + c.message));
    });
    const Command pause = command(Operation::Pause);
    CHECK(commands.allowed(Operation::Pause, Entry::Stdin).ok); // not known yet: as without a lock
    commands.set_time_lock(kLocked);
    const Allowed asked = commands.allowed(Operation::Pause, Entry::Stdin);
    CHECK(!asked.ok);
    check_text(asked.reason, "outside-real-time");
    const Command done = commands.apply(pause, "stdin");
    CHECK(!done.accepted);
    check_text(done.message, asked.message);
    Command speed = command(Operation::Speed);
    CHECK(!commands.apply(speed, "control_server").accepted);
    speed.speed = 1.0;
    CHECK(commands.apply(speed, "control_server").accepted);
    CHECK(events.size() == 3);
    check_text(events[0], "pause stdin refused: " + asked.message);
    check_text(events[2], "speed control_server accepted");
    CHECK(!commands.first_time_change()); // nothing changed how the time goes
    CHECK(commands.hold_before_start([] { return true; }, std::chrono::milliseconds(1)) == TimeCommands::Hold::None);
}

namespace {

/// What on_command was told, one line each: "<name> <source> accepted" or "<name> <source> <reason>",
/// with the command's id in front if it has one.
struct Told
{
    std::mutex mutex;
    std::vector<std::string> lines;

    TimeCommands::OnCommand writer()
    {
        return [this](const Command& c, std::string_view source) {
            const std::lock_guard lock(mutex);
            lines.push_back((c.id ? std::to_string(*c.id) + " " : std::string()) + *c.name + " " + std::string(source) + " " +
                            (c.accepted ? std::string("accepted") : c.reason));
        };
    }
    std::vector<std::string> all()
    {
        const std::lock_guard lock(mutex);
        return lines;
    }
};

Command speed_of(std::optional<double> value)
{
    Command c = command(Operation::Speed);
    c.speed = value;
    return c;
}

} // namespace

TEST_CASE(time_commands_before_the_time_lock_wait_and_are_refused_by_it_in_their_order)
{
    Told told;
    TimeCommands commands(false, told.writer());
    // Nothing is decided: no answer, no event, nothing kept for the controller.
    const Command pause = commands.apply(command(Operation::Pause), "stdin");
    CHECK(pause.pending);
    CHECK(!pause.accepted);
    CHECK(pause.reason.empty());
    CHECK(pause.message.empty());
    CHECK(commands.apply(speed_of(5.0), "stdin").pending);
    CHECK(commands.apply(command(Operation::Resume), "control_server").pending);
    CHECK(commands.apply(speed_of(1.0), "stdin").pending);
    CHECK(commands.apply(command(Operation::Step), "stdin").pending);
    CHECK(commands.apply(command(Operation::RunUntil), "control_server").pending);
    CHECK(commands.apply(speed_of(std::nullopt), "stdin").pending);
    CHECK(commands.apply(command(Operation::Unknown), "stdin").pending);
    CHECK(commands.apply(command(Operation::Pause), "elsewhere").pending);
    CHECK(told.all().empty());
    CHECK(!commands.first_time_change());
    bool looked = false;
    commands.look([&looked](const TimeFacts& facts) {
        looked = true;
        CHECK(!facts.standing);
        CHECK(!facts.speed);
        CHECK(!facts.situation.time_locked);
    });
    CHECK(looked);

    // The lock decides them, each with its event, in the order they came.
    commands.set_time_lock(kLocked);
    const std::vector<std::string> lines = told.all();
    CHECK_EQ(lines.size(), std::size_t{9});
    if (lines.size() == 9)
    {
        check_text(lines[0], "pause stdin outside-real-time");
        check_text(lines[1], "speed stdin outside-real-time");
        check_text(lines[2], "resume control_server accepted");
        check_text(lines[3], "speed stdin accepted");
        check_text(lines[4], "step stdin outside-real-time");
        check_text(lines[5], "run_until control_server outside-real-time");
        check_text(lines[6], "speed stdin outside-real-time");
        check_text(lines[7], "jump stdin not-a-time-command");
        check_text(lines[8], "pause elsewhere unknown-source");
    }
    // Nothing of what was refused is kept: the simulation would go on at speed 1 from the start.
    CHECK(!commands.first_time_change());
    commands.look([](const TimeFacts& facts) {
        CHECK(!facts.standing);
        CHECK(facts.situation.time_locked);
        CHECK(!facts.situation.time_free);
        CHECK(facts.speed == std::optional<std::optional<double>>(std::optional<double>(1.0)));
    });
    CHECK(commands.hold_before_start([] { return true; }, std::chrono::milliseconds(1)) == TimeCommands::Hold::None);
    // From now on a command is decided when it comes.
    const Command late = commands.apply(command(Operation::Pause), "stdin");
    CHECK(!late.pending);
    CHECK(!late.accepted);
    check_text(late.reason, "outside-real-time");
    CHECK_EQ(told.all().size(), std::size_t{10});
    // The lock is the run's for good: a second one changes nothing.
    commands.set_time_lock(kNotOutside);
    CHECK(!commands.apply(command(Operation::Pause), "stdin").accepted);
    CHECK(!commands.allowed(Operation::Pause, Entry::Stdin).ok);
}

TEST_CASE(time_commands_before_the_time_lock_are_taken_in_their_order_without_a_lock)
{
    for (const TimeLock* const lock : {&kNotOutside, &kFree})
    {
        Told told;
        TimeCommands commands(false, told.writer());
        int accepted = 0;
        CHECK(commands.apply(speed_of(5.0), "stdin").pending);
        CHECK(commands.apply(command(Operation::Pause), "stdin", [&accepted] { ++accepted; }).pending);
        CHECK(commands.apply(command(Operation::Step), "stdin", [&accepted] { ++accepted; }).pending);
        CHECK_EQ(accepted, 0);
        commands.set_time_lock(*lock);
        const std::vector<std::string> lines = told.all();
        CHECK_EQ(lines.size(), std::size_t{3});
        if (lines.size() == 3)
        {
            check_text(lines[0], "speed stdin accepted");
            check_text(lines[1], "pause stdin accepted");
            // As a step that comes before the run is set up: decided where the run stands then.
            check_text(lines[2], "step stdin not-set-up");
        }
        // `accepted` of the one that was accepted, when it was decided; not of the refused one.
        CHECK_EQ(accepted, 1);
        // What they asked for is kept for the controller, as of commands that come after the lock.
        commands.look([lock](const TimeFacts& facts) {
            CHECK(facts.standing);
            CHECK(facts.speed == std::optional<std::optional<double>>(std::optional<double>(5.0)));
            CHECK_EQ(facts.situation.time_free, lock == &kFree);
            CHECK(!facts.situation.time_locked);
        });
        const std::optional<TimeChange> first = commands.first_time_change();
        CHECK(first.has_value());
        if (first)
        {
            check_text(first->command, "speed");
        }
    }
}

TEST_CASE(time_commands_take_a_stop_at_once_before_the_time_lock)
{
    Told told;
    TimeCommands commands(false, told.writer());
    CHECK(commands.apply(command(Operation::Pause), "stdin").pending);
    int stopped = 0;
    for (const char* const source : {"stdin", "control_server", "api"})
    {
        const Command stop = commands.apply(command(Operation::Stop), source, [&stopped] { ++stopped; });
        CHECK(!stop.pending);
        CHECK(stop.accepted);
    }
    CHECK_EQ(stopped, 3);
    // The stops have their events; the pause still waits behind them, and once the lock arrives
    // the already-accepted stop refuses it with not-running.
    std::vector<std::string> lines = told.all();
    CHECK_EQ(lines.size(), std::size_t{3});
    commands.set_time_lock(kLocked);
    lines = told.all();
    CHECK_EQ(lines.size(), std::size_t{4});
    if (lines.size() == 4)
    {
        check_text(lines[0], "stop stdin accepted");
        check_text(lines[1], "stop control_server accepted");
        check_text(lines[2], "stop api accepted");
        check_text(lines[3], "pause stdin not-running");
    }
}

TEST_CASE(time_commands_that_wait_are_refused_when_the_run_ends_without_a_time_lock)
{
    Told told;
    TimeCommands commands(true, told.writer());
    CHECK(commands.apply(command(Operation::Pause), "stdin").pending);
    CHECK(commands.apply(speed_of(1.0), "stdin").pending);
    CHECK(commands.apply(command(Operation::Resume), "control_server").pending);
    // The configuration could not be read: no lock, nothing starts.
    commands.detach();
    std::vector<std::string> lines = told.all();
    CHECK_EQ(lines.size(), std::size_t{3});
    if (lines.size() == 3)
    {
        check_text(lines[0], "pause stdin not-running");
        check_text(lines[1], "speed stdin not-running");
        check_text(lines[2], "resume control_server not-running");
    }
    CHECK(!commands.first_time_change());
    // What comes now is decided at once, as after any run.
    const Command late = commands.apply(command(Operation::Pause), "stdin");
    CHECK(!late.pending);
    check_text(late.reason, "not-running");
    check_text(late.message, "the simulation is not running (it is over, or it did not start): pause works from the start of "
                             "the run until the simulation ends");
    commands.detach();
    commands.set_time_lock(kNotOutside); // too late to change anything
    CHECK_EQ(told.all().size(), std::size_t{4});
    CHECK(!commands.apply(command(Operation::Pause), "stdin").accepted);
}

TEST_CASE(time_commands_say_how_the_simulation_ended_in_every_refusal_from_the_detach_on)
{
    const std::string end = "it was aborted because participant 'Bms' failed: its process exited with code 1";
    const auto refused = [&end](const char* name) {
        return "the simulation is not running: " + end + "; " + name +
               " works from the start of the run until the simulation ends";
    };
    {
        // A command that still waited for the time lock is refused with it too.
        std::vector<std::string> messages;
        TimeCommands commands(false, [&messages](const Command& c, std::string_view) { messages.push_back(c.message); });
        // A wait for the time is not refused while the run lasts.
        CHECK(!commands.ended_refusal("wait_paused").has_value());
        CHECK(commands.apply(command(Operation::Pause), "stdin").pending);
        CHECK(commands.apply(command(Operation::RunUntil), "control_server").pending);
        commands.detach(end);
        CHECK_EQ(messages.size(), std::size_t{2});
        if (messages.size() >= 2)
        {
            check_text(messages[0], refused("pause"));
            check_text(messages[1], refused("run_until"));
        }
        // The first detach() says it for good.
        commands.detach("it ended");
        commands.detach();
        check_text(commands.apply(command(Operation::Resume), "control_server").message, refused("resume"));
        check_text(commands.apply(command(Operation::RunUntil), "control_server").message, refused("run_until"));
        check_text(commands.allowed(Operation::Step, Entry::Stdin).message, refused("step"));
        commands.look([&end](const TimeFacts& facts) { check_text(facts.situation.end, end); });
        // A wait for the time ends at once, and is refused as the time commands are, with its name.
        CHECK(!commands.wait_paused(std::chrono::seconds(10)).has_value());
        const auto wait = commands.ended_refusal("wait_paused");
        CHECK(wait.has_value());
        if (wait)
        {
            CHECK(!wait->ok);
            check_text(wait->reason, "not-running");
            check_text(wait->message, refused("wait_paused"));
        }
    }
    {
        // Without a clause (a run that detaches without knowing how it ended): the general words.
        TimeCommands commands;
        commands.detach();
        const auto wait = commands.ended_refusal("wait_paused");
        CHECK(wait.has_value());
        if (wait)
        {
            check_text(wait->reason, "not-running");
            check_text(wait->message, "the simulation is not running (it is over, or it did not start): wait_paused works "
                                      "from the start of the run until the simulation ends");
        }
    }
    // Set in the same step as the detachment, under the mutex: whatever other threads apply, ask
    // or are told meanwhile, nothing says that the simulation is not running without saying how
    // it ended.
    for (int round = 0; round < 50; ++round)
    {
        std::mutex mutex;
        std::vector<std::string> wrong;
        const auto note = [&mutex, &wrong](std::string what) {
            const std::lock_guard lock(mutex);
            wrong.push_back(std::move(what));
        };
        TimeCommands commands;
        commands.set_on_change([&end, &note](const TimeFacts& facts) {
            if (facts.situation.stage == ControlStage::Detached && facts.situation.end != end)
            {
                note("a state: '" + facts.situation.end + "'");
            }
        });
        commands.set_time_lock(kNotOutside);
        std::atomic<int> going{0};
        std::thread applier([&] {
            ++going;
            for (;;)
            {
                const Command c = commands.apply(command(Operation::Pause), "control_server");
                if (!c.accepted)
                {
                    if (c.message != refused("pause"))
                    {
                        note("a command: " + c.message);
                    }
                    return;
                }
            }
        });
        std::thread asker([&] {
            ++going;
            for (;;)
            {
                const Allowed a = commands.allowed(Operation::Speed, Entry::Api);
                if (!a.ok)
                {
                    if (a.message != refused("speed"))
                    {
                        note("an answer: " + a.message);
                    }
                    return;
                }
            }
        });
        while (going.load() < 2)
        {
            std::this_thread::yield();
        }
        std::this_thread::sleep_for(std::chrono::microseconds(200));
        commands.detach(end);
        applier.join();
        asker.join();
        const std::lock_guard lock(mutex);
        CHECK(wrong.empty());
        const std::string what = "round " + std::to_string(round);
        for (const std::string& w : wrong)
        {
            check_text(w, "", what.c_str());
        }
    }
}

TEST_CASE(time_commands_keep_a_limited_number_of_commands_for_the_time_lock)
{
    Told told;
    TimeCommands commands(false, told.writer());
    for (std::size_t i = 0; i < kMaxWaitingCommands; ++i)
    {
        Command c = speed_of(1.0);
        c.id = static_cast<std::int64_t>(i);
        CHECK(commands.apply(c, "stdin").pending);
    }
    CHECK(told.all().empty());
    // One more is refused at once, with its event; it does not wait.
    Command more = command(Operation::Pause);
    more.id = 9999;
    const Command refused = commands.apply(more, "stdin");
    CHECK(!refused.pending);
    CHECK(!refused.accepted);
    check_text(refused.reason, "not-set-up");
    check_text(refused.message, "the run has not read its configuration yet and keeps 256 commands to answer once it has: "
                                "pause is refused; send it again once the configuration has been read");
    std::vector<std::string> lines = told.all();
    CHECK_EQ(lines.size(), std::size_t{1});
    check_text(lines.empty() ? std::string() : lines[0], "9999 pause stdin not-set-up");
    commands.set_time_lock(kNotOutside);
    lines = told.all();
    CHECK_EQ(lines.size(), kMaxWaitingCommands + 1);
    for (std::size_t i = 0; i < kMaxWaitingCommands && i + 1 < lines.size(); ++i)
    {
        check_text(lines[i + 1], std::to_string(i) + " speed stdin accepted");
    }
    // Nothing waits any more: the next is decided at once.
    CHECK(commands.apply(command(Operation::Pause), "stdin").accepted);

    // Even when the waiting queue is full, a stop is taken at once and refuses the queued commands
    // once the lock arrives.
    Told stopped_told;
    TimeCommands stopping(false, stopped_told.writer());
    for (std::size_t i = 0; i < kMaxWaitingCommands; ++i)
    {
        Command c = speed_of(1.0);
        c.id = static_cast<std::int64_t>(i);
        CHECK(stopping.apply(c, "stdin").pending);
    }
    CHECK(stopping.apply(command(Operation::Stop), "stdin").accepted);
    stopping.set_time_lock(kNotOutside);
    const std::vector<std::string> slines = stopped_told.all();
    CHECK_EQ(slines.size(), kMaxWaitingCommands + 1);
    check_text(slines.empty() ? std::string() : slines[0], "stop stdin accepted");
    for (std::size_t i = 0; i < kMaxWaitingCommands && i + 1 < slines.size(); ++i)
    {
        check_text(slines[i + 1], std::to_string(i) + " speed stdin not-running");
    }
    CHECK(stopping.apply(command(Operation::Pause), "stdin").reason == reason::kNotRunning);
}

TEST_CASE(time_commands_refuse_a_controller_before_the_time_lock)
{
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    TimeCommands commands;
    CHECK(commands.apply(command(Operation::Pause), "stdin").pending);
    bool thrown = false;
    try
    {
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    }
    catch (const std::logic_error& e)
    {
        thrown = true;
        CHECK(std::string(e.what()).find("set_time_lock() has not been called") != std::string::npos);
    }
    CHECK(thrown);
    CHECK(commands.inspect_time([](const TimeView&) {}) == TimeCommands::Stage::SettingUp);
    CHECK(commands.inspect_participants([](const std::vector<std::pair<std::string, std::string>>&) {}) ==
          TimeCommands::Stage::SettingUp);
    CHECK(commands.inspect_left_participant([](const std::optional<LeftParticipant>&) {}) ==
          TimeCommands::Stage::SettingUp);
    // With the lock, the command that waited is given to the controller when it is attached.
    commands.set_time_lock(kFree);
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    commands.look([](const TimeFacts& facts) { CHECK(facts.standing); });
    commands.detach();
}

TEST_CASE(time_commands_from_several_threads_never_pass_the_time_lock_that_comes_meanwhile)
{
    // Threads send commands while the run gives the lock: whichever side of it a command falls
    // on, it is decided with the lock, every command has exactly one event, and each thread's
    // events are in the order it sent them.
    constexpr int kThreads = 4;
    constexpr int kEach = 50; // 200 in all: fewer than kMaxWaitingCommands, so none is refused for the limit
    for (int round = 0; round < 20; ++round)
    {
        Told told;
        StopRequests stops;
        RunControls::Observers observers;
        observers.on_command = told.writer();
        // The states are told under the same mutex, each after what made it: the last one is the
        // lock's, whatever the threads did.
        std::atomic<int> states{0};
        std::atomic<bool> last_takes_a_pause{true};
        observers.on_state = [&](const RunState& state) {
            ++states;
            last_takes_a_pause = state.allowed.pause.ok;
        };
        RunControls controls(stops, false, std::move(observers), false);
        TimeCommands& commands = controls.time();
        std::atomic<int> go{0};
        std::atomic<int> slipped{0};
        std::vector<std::thread> threads;
        for (int t = 0; t < kThreads; ++t)
        {
            threads.emplace_back([&, t] {
                while (go.load() == 0)
                {
                    std::this_thread::yield();
                }
                for (int i = 0; i < kEach; ++i)
                {
                    Command c = i % 2 == 0 ? command(Operation::Pause) : speed_of(5.0);
                    c.id = t * 1000 + i;
                    const Command done = commands.apply(c, t % 2 == 0 ? "stdin" : "control_server");
                    if (done.accepted)
                    {
                        ++slipped;
                    }
                    if (i % 8 == 0)
                    {
                        controls.publish();
                    }
                }
            });
        }
        go = 1;
        // Somewhere among the commands (round 0: most likely before them all).
        for (int i = 0; i < round * 40; ++i)
        {
            std::this_thread::yield();
        }
        controls.set_time_lock(kLocked);
        for (std::thread& thread : threads)
        {
            thread.join();
        }
        CHECK_EQ(slipped.load(), 0);
        const std::vector<std::string> lines = told.all();
        CHECK_EQ(lines.size(), static_cast<std::size_t>(kThreads * kEach));
        std::vector<int> next(kThreads, 0);
        for (const std::string& line : lines)
        {
            const int id = std::stoi(line);
            const int thread = id / 1000;
            CHECK_EQ(id % 1000, next[static_cast<std::size_t>(thread)]);
            ++next[static_cast<std::size_t>(thread)];
            CHECK(line.find("outside-real-time") != std::string::npos);
        }
        CHECK(!commands.first_time_change());
        commands.look([](const TimeFacts& facts) {
            CHECK(!facts.standing);
            CHECK(!facts.speed);
        });
        CHECK(!controls.state().allowed.pause.ok);
        CHECK(states.load() >= 1);
        CHECK(!last_takes_a_pause.load());
    }
}

TEST_CASE(time_commands_apply_acceptance_contract)
{
    std::vector<std::string> events;
    TimeCommands commands(false, [&events](const Command& c, std::string_view source) {
        events.push_back(c.name.value_or("<none>") + ":" + std::string(source) + ":" +
                         (c.accepted ? "accepted" : "refused:" + c.reason));
    });

    // Pre-refused command before set_time_lock() is never queued as pending or executed.
    {
        Command pre_refused;
        pre_refused.name = "pause";
        pre_refused.reason = reason::kInvalidArgument;
        pre_refused.message = "bad id";
        CHECK(pre_refused.is_refused());
        int callback_runs = 0;
        const Command out = commands.apply(pre_refused, "stdin", [&] { ++callback_runs; });
        CHECK(!out.accepted);
        CHECK(!out.pending);
        check_text(out.reason, reason::kInvalidArgument, "reason");
        check_text(out.message, "bad id", "message");
        CHECK_EQ(callback_runs, 0);
    }

    commands.set_time_lock(kNotOutside);

    // A plain Command with name set (default accepted == false) is decided by decide() and
    // accepted without requiring manual `.accepted = true`.
    {
        Command pause;
        pause.name = "pause";
        CHECK(!pause.accepted);
        CHECK(!pause.is_refused());
        int callback_runs = 0;
        const Command out = commands.apply(pause, "api", [&] { ++callback_runs; });
        CHECK(out.accepted);
        CHECK(!out.pending);
        CHECK(out.reason.empty());
        CHECK(out.message.empty());
        CHECK_EQ(callback_runs, 1);
        commands.look([](const TimeFacts& f) { CHECK(f.standing); });
    }

    // Command::make() constructs a valid command ready for apply() or event emission.
    {
        const Command resume = Command::make("resume", 7);
        CHECK(resume.accepted);
        CHECK(resume.is_time());
        CHECK(!resume.is_refused());
        int callback_runs = 0;
        const Command out = commands.apply(resume, "api", [&] { ++callback_runs; });
        CHECK(out.accepted);
        CHECK(out.id == std::optional<std::int64_t>(7));
        CHECK_EQ(callback_runs, 1);
        commands.look([](const TimeFacts& f) { CHECK(!f.standing); });
    }

    // Pre-refused command after set_time_lock() is never accepted or executed even when its name
    // is a valid command.
    {
        Command pre_refused;
        pre_refused.name = "pause";
        pre_refused.reason = reason::kInvalidArgument;
        pre_refused.message = "bad argument";
        int callback_runs = 0;
        const Command out = commands.apply(pre_refused, "stdin", [&] { ++callback_runs; });
        CHECK(!out.accepted);
        check_text(out.reason, reason::kInvalidArgument, "reason");
        check_text(out.message, "bad argument", "message");
        CHECK_EQ(callback_runs, 0);
        commands.look([](const TimeFacts& f) { CHECK(!f.standing); });
    }

    // Default-constructed / uninitialized Command{} (no name) is refused, never executed.
    {
        Command empty;
        int callback_runs = 0;
        const Command out = commands.apply(empty, "api", [&] { ++callback_runs; });
        CHECK(!out.accepted);
        check_text(out.reason, reason::kNotATimeCommand, "reason");
        CHECK_EQ(callback_runs, 0);
    }

    // Unknown / no-op command name is refused whether built with default Command or Command::make().
    {
        Command plain_noop;
        plain_noop.name = "noop";
        for (const Command& c : {plain_noop, Command::make("noop")})
        {
            int callback_runs = 0;
            const Command out = commands.apply(c, "api", [&] { ++callback_runs; });
            CHECK(!out.accepted);
            check_text(out.reason, reason::kNotATimeCommand, "reason");
            CHECK_EQ(callback_runs, 0);
        }
    }

    // Valid command name with missing/out-of-range arguments is refused, never executed.
    {
        Command run_until;
        run_until.name = "run_until";
        int callback_runs = 0;
        const Command out = commands.apply(run_until, "api", [&] { ++callback_runs; });
        CHECK(!out.accepted);
        check_text(out.reason, reason::kMissingArgument, "reason");
        CHECK_EQ(callback_runs, 0);
    }
    {
        Command bad_step;
        bad_step.name = "step";
        bad_step.ms = 0;
        int callback_runs = 0;
        const Command out = commands.apply(bad_step, "api", [&] { ++callback_runs; });
        CHECK(!out.accepted);
        check_text(out.reason, reason::kOutOfRange, "reason");
        CHECK_EQ(callback_runs, 0);
    }

    // Plain stop command without manual `.accepted = true` is accepted and invokes its callback;
    // subsequent time commands are refused with not-running.
    {
        Command stop;
        stop.name = "stop";
        int callback_runs = 0;
        const Command out = commands.apply(stop, "api", [&] { ++callback_runs; });
        CHECK(out.accepted);
        CHECK_EQ(callback_runs, 1);

        int after_stop_runs = 0;
        const Command after_stop = commands.apply(Command::make("pause"), "api", [&] { ++after_stop_runs; });
        CHECK(!after_stop.accepted);
        check_text(after_stop.reason, reason::kNotRunning, "reason");
        CHECK_EQ(after_stop_runs, 0);
    }

    CHECK_EQ(events.size(), 11u);
    check_text(events[0], "pause:stdin:refused:invalid-argument", "event[0]");
    check_text(events[1], "pause:api:accepted", "event[1]");
    check_text(events[2], "resume:api:accepted", "event[2]");
    check_text(events[3], "pause:stdin:refused:invalid-argument", "event[3]");
    check_text(events[4], "<none>:api:refused:not-a-time-command", "event[4]");
    check_text(events[5], "noop:api:refused:not-a-time-command", "event[5]");
    check_text(events[6], "noop:api:refused:not-a-time-command", "event[6]");
    check_text(events[7], "run_until:api:refused:missing-argument", "event[7]");
    check_text(events[8], "step:api:refused:out-of-range", "event[8]");
    check_text(events[9], "stop:api:accepted", "event[9]");
    check_text(events[10], "pause:api:refused:not-running", "event[10]");
}

TEST_CASE(control_rules_handed_over_unlocks_writes_while_keeping_scenario_flag)
{
    // While scenario == true and handed_over == false, ControlServer Write is refused; once
    // handed_over == true, ControlServer Write is allowed even with scenario == true.
    for (const ControlStage stage : {ControlStage::SettingUp, ControlStage::Attached, ControlStage::Detached})
    {
        for (const bool paused : {false, true})
        {
            ControlSituation before = situation(stage, paused, true, false, false);
            before.handed_over = false;
            const Decision refused = decide(before, Entry::ControlServer, Operation::Write, "write", nullptr);
            CHECK(!refused.ok);
            check_text(refused.reason, reason::kScenarioRunning);

            ControlSituation after = before;
            after.handed_over = true;
            const Decision unlocked = decide(after, Entry::ControlServer, Operation::Write, "write", nullptr);
            CHECK(unlocked.ok);
        }
    }
}

TEST_CASE(control_rules_dynamic_scenario_running_refuses_writes_with_tailored_message)
{
    ControlSituation s = situation(ControlStage::Attached, false, true, false, false);
    s.dynamic_scenario_running = true;
    const Decision refused = decide(s, Entry::ControlServer, Operation::Write, "write", nullptr);
    CHECK(!refused.ok);
    check_text(refused.reason, reason::kScenarioRunning);
    check_text(refused.message,
               "variables cannot be written while a scenario is running: wait for scenario_result before writing");
    // Time operations remain allowed while a dynamic scenario is running.
    CHECK(decide(s, Entry::ControlServer, Operation::Pause, "pause", nullptr).ok);
    CHECK(decide(s, Entry::Stdin, Operation::Stop, "stop", nullptr).ok);
}

TEST_CASE(control_rules_if_time_epoch_cas_refuses_mismatch_with_exact_precedence)
{
    for (const Entry entry : kEntries)
    {
        // 1. Attached + mismatch refuses step and run_until with epoch-mismatch.
        ControlSituation attached = situation(ControlStage::Attached, true);
        attached.time_epoch = 5;
        attached.standing_ms = 100;

        Command step = command(Operation::Step);
        step.if_time_epoch = 4;
        check_refused(decide_command(attached, entry, step), reason::kEpochMismatch,
                      "the time epoch changed (expected 4, current 5): retry from the latest state");

        Command until = command(Operation::RunUntil);
        until.at_ms = 150;
        until.if_time_epoch = 6;
        check_refused(decide_command(attached, entry, until), reason::kEpochMismatch,
                      "the time epoch changed (expected 6, current 5): retry from the latest state");

        // 2. Exact match (or omitted if_time_epoch) is accepted.
        step.if_time_epoch = 5;
        CHECK(decide_command(attached, entry, step).ok);
        until.if_time_epoch = 5;
        CHECK(decide_command(attached, entry, until).ok);
        step.if_time_epoch.reset();
        CHECK(decide_command(attached, entry, step).ok);
        until.if_time_epoch.reset();
        CHECK(decide_command(attached, entry, until).ok);

        // 3. Precedence: Detached (not-running), time_locked (outside-real-time), static argument
        //    range/missing checks, and SettingUp (not-set-up) all win over epoch-mismatch.
        step.if_time_epoch = 1;
        until.if_time_epoch = 1;

        ControlSituation detached = situation(ControlStage::Detached, true);
        detached.time_epoch = 5;
        CHECK(decide_command(detached, entry, step).reason == reason::kNotRunning);
        CHECK(decide_command(detached, entry, until).reason == reason::kNotRunning);

        ControlSituation setting_up = situation(ControlStage::SettingUp, true);
        setting_up.time_epoch = 5;
        CHECK(decide_command(setting_up, entry, step).reason == reason::kNotSetUp);
        CHECK(decide_command(setting_up, entry, until).reason == reason::kNotSetUp);

        ControlSituation locked = situation(ControlStage::Attached, true, false, /*locked=*/true);
        locked.time_epoch = 5;
        CHECK(decide_command(locked, entry, step).reason == reason::kOutsideRealTime);
        CHECK(decide_command(locked, entry, until).reason == reason::kOutsideRealTime);

        Command bad_step = step;
        bad_step.ms = 0;
        CHECK(decide_command(attached, entry, bad_step).reason == reason::kOutOfRange);

        Command missing_until = until;
        missing_until.at_ms.reset();
        CHECK(decide_command(attached, entry, missing_until).reason == reason::kMissingArgument);

        Command neg_until = until;
        neg_until.at_ms = -1;
        CHECK(decide_command(attached, entry, neg_until).reason == reason::kOutOfRange);

        // 4. Precedence in Attached: stale if_time_epoch after external resume (paused=false) or
        //    external time advance (at_ms < standing_ms) reports epoch-mismatch instead of
        //    not-paused / out-of-range (past).
        ControlSituation resumed = situation(ControlStage::Attached, false);
        resumed.time_epoch = 6;
        CHECK(decide_command(resumed, entry, step).reason == reason::kEpochMismatch);

        ControlSituation advanced = situation(ControlStage::Attached, true);
        advanced.time_epoch = 6;
        advanced.standing_ms = 500;
        Command stale_until = command(Operation::RunUntil);
        stale_until.at_ms = 200; // < standing_ms
        stale_until.if_time_epoch = 5;
        CHECK(decide_command(advanced, entry, stale_until).reason == reason::kEpochMismatch);

        // With matching epoch, run_until into the past still reports out-of-range.
        stale_until.if_time_epoch = 6;
        CHECK(decide_command(advanced, entry, stale_until).reason == reason::kOutOfRange);

        // 5. allowed() and always_refused() are unaffected by time_epoch.
        ControlSituation epoch0 = attached;
        epoch0.time_epoch = 0;
        for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil,
                                  Operation::Speed, Operation::Stop, Operation::Write})
        {
            CHECK(allowed(attached, entry, o) == allowed(epoch0, entry, o));
        }
        CHECK(always_refused(false, entry, Operation::Step) == std::nullopt);
        CHECK(always_refused(false, entry, Operation::RunUntil) == std::nullopt);
    }
}

TEST_CASE(control_rules_future_pause_refuses_conditional_step_only_with_exact_precedence)
{
    for (const Entry entry : kEntries)
    {
        ControlSituation attached = situation(ControlStage::Attached, true);
        attached.time_epoch = 3;
        attached.standing_ms = 0;
        attached.future_pause = true;
        attached.future_pause_ms = 1000;

        const std::string expected_msg =
            "a future pause target is already scheduled at 1000 ms: clear it with pause or use run_until "
            "instead of a relative step";

        // 1. Both conditional (with matching epoch) and unconditional relative step are refused with future-pause.
        Command cond_step = command(Operation::Step);
        cond_step.ms = 1;
        cond_step.if_time_epoch = 3;
        check_refused(decide_command(attached, entry, cond_step), reason::kFuturePause, expected_msg);

        Command uncond_step = command(Operation::Step);
        uncond_step.ms = 1;
        check_refused(decide_command(attached, entry, uncond_step), reason::kFuturePause, expected_msg);

        // 2. Stale epoch takes precedence over future-pause.
        Command stale_step = cond_step;
        stale_step.if_time_epoch = 2;
        CHECK(decide_command(attached, entry, stale_step).reason == reason::kEpochMismatch);

        // 3. Explicit absolute run_until remains accepted (conditional and unconditional).
        Command abs_until = command(Operation::RunUntil);
        abs_until.at_ms = 1;
        abs_until.if_time_epoch = 3;
        CHECK(decide_command(attached, entry, abs_until).ok);
        abs_until.if_time_epoch.reset();
        CHECK(decide_command(attached, entry, abs_until).ok);

        // 4. Precedence: not-running (Detached / stop_requested), outside-real-time, out-of-range,
        //    not-set-up, and not-paused all win over future-pause for both conditional and unconditional step.
        ControlSituation detached = attached;
        detached.stage = ControlStage::Detached;
        CHECK(decide_command(detached, entry, cond_step).reason == reason::kNotRunning);
        CHECK(decide_command(detached, entry, uncond_step).reason == reason::kNotRunning);

        ControlSituation stopping = attached;
        stopping.stop_requested = true;
        CHECK(decide_command(stopping, entry, cond_step).reason == reason::kNotRunning);
        CHECK(decide_command(stopping, entry, uncond_step).reason == reason::kNotRunning);

        ControlSituation locked = attached;
        locked.time_locked = true;
        CHECK(decide_command(locked, entry, cond_step).reason == reason::kOutsideRealTime);
        CHECK(decide_command(locked, entry, uncond_step).reason == reason::kOutsideRealTime);

        Command bad_step = cond_step;
        bad_step.ms = 0;
        CHECK(decide_command(attached, entry, bad_step).reason == reason::kOutOfRange);
        bad_step.if_time_epoch.reset();
        CHECK(decide_command(attached, entry, bad_step).reason == reason::kOutOfRange);

        ControlSituation setting_up = attached;
        setting_up.stage = ControlStage::SettingUp;
        CHECK(decide_command(setting_up, entry, cond_step).reason == reason::kNotSetUp);
        CHECK(decide_command(setting_up, entry, uncond_step).reason == reason::kNotSetUp);

        ControlSituation running = attached;
        running.paused = false;
        CHECK(decide_command(running, entry, cond_step).reason == reason::kNotPaused);
        CHECK(decide_command(running, entry, uncond_step).reason == reason::kNotPaused);
        CHECK(decide_command(running, entry, stale_step).reason == reason::kEpochMismatch);
        CHECK(allowed(running, entry, Operation::Step).reason == reason::kNotPaused);

        // 5. Without future_pause, both conditional and unconditional step are accepted;
        //    allowed(Step) reflects future-pause when paused, while other operations are unaffected.
        ControlSituation no_future = attached;
        no_future.future_pause = false;
        no_future.future_pause_ms.reset();
        CHECK(decide_command(no_future, entry, cond_step).ok);
        CHECK(decide_command(no_future, entry, uncond_step).ok);
        const Allowed step_reserved = allowed(attached, entry, Operation::Step);
        CHECK(!step_reserved.ok && step_reserved.reason == reason::kFuturePause && step_reserved.message == expected_msg);
        CHECK(allowed(no_future, entry, Operation::Step).ok);
        for (const Operation o : {Operation::Pause, Operation::Resume, Operation::RunUntil,
                                  Operation::Speed, Operation::Stop, Operation::Write})
        {
            CHECK(allowed(attached, entry, o) == allowed(no_future, entry, o));
        }
    }
}

TEST_CASE(control_rules_stop_requested_refuses_time_commands_while_allowing_stop)
{
    for (const Entry entry : kEntries)
    {
        for (const ControlStage stage : {ControlStage::SettingUp, ControlStage::Attached})
        {
            ControlSituation stopping = situation(stage, true);
            stopping.time_epoch = 5;
            stopping.standing_ms = 0;
            stopping.stop_requested = true;

            Command step = command(Operation::Step);
            step.ms = 10;
            step.if_time_epoch = 5;
            check_refused(decide_command(stopping, entry, step), reason::kNotRunning,
                          "the simulation is stopping: step is refused once a stop has been requested");
            step.if_time_epoch = 4;
            CHECK(decide_command(stopping, entry, step).reason == reason::kNotRunning);
            step.if_time_epoch.reset();
            CHECK(decide_command(stopping, entry, step).reason == reason::kNotRunning);

            Command until = command(Operation::RunUntil);
            until.at_ms = 20;
            until.if_time_epoch = 5;
            CHECK(decide_command(stopping, entry, until).reason == reason::kNotRunning);
            until.if_time_epoch.reset();
            CHECK(decide_command(stopping, entry, until).reason == reason::kNotRunning);

            CHECK(decide_command(stopping, entry, command(Operation::Resume)).reason == reason::kNotRunning);
            CHECK(decide_command(stopping, entry, command(Operation::Pause)).reason == reason::kNotRunning);
            CHECK(decide_command(stopping, entry, speed_of(2.0)).reason == reason::kNotRunning);

            // Stop remains accepted before detach so graceful->force escalation still works.
            CHECK(decide_command(stopping, entry, command(Operation::Stop)).ok);

            // allowed() agrees with decide() for every operation.
            for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil,
                                      Operation::Speed})
            {
                const Allowed a = allowed(stopping, entry, o);
                CHECK(!a.ok && a.reason == reason::kNotRunning);
            }
            CHECK(allowed(stopping, entry, Operation::Stop).ok);
        }

        // Detached message (with end clause) still wins once detached even if stop_requested is true.
        ControlSituation detached = situation(ControlStage::Detached, true);
        detached.stop_requested = true;
        detached.end = "it was stopped by stop command";
        const Decision d = decide_command(detached, entry, command(Operation::Resume));
        CHECK(!d.ok && d.reason == reason::kNotRunning);
        CHECK(d.message.find("it was stopped by stop command") != std::string::npos);
        CHECK(decide_command(detached, entry, command(Operation::Stop)).ok == (entry != Entry::ControlServer));
    }
}
