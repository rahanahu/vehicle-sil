// SPDX-License-Identifier: MIT
//
// The table of the rules of a run's controls (control_rules.hpp) and decide(), which reads it.
#include "vehicle_sil/runner/control_rules.hpp"

#include "vehicle_sil/config/config.hpp"

#include <array>
#include <cstdint>
#include <initializer_list>

namespace vehicle_sil::runner {

const char* operation_name(Operation operation)
{
    switch (operation)
    {
    case Operation::Pause: return "pause";
    case Operation::Resume: return "resume";
    case Operation::Step: return "step";
    case Operation::RunUntil: return "run_until";
    case Operation::Speed: return "speed";
    case Operation::Stop: return "stop";
    case Operation::Write: return "write";
    case Operation::Unknown: return "";
    }
    return "";
}

Operation command_operation(std::string_view name)
{
    for (const Operation o : {Operation::Pause, Operation::Resume, Operation::Step, Operation::RunUntil, Operation::Speed,
                              Operation::Stop})
    {
        if (name == operation_name(o))
        {
            return o;
        }
    }
    return Operation::Unknown;
}

const char* entry_name(Entry entry)
{
    switch (entry)
    {
    case Entry::Stdin: return "stdin";
    case Entry::ControlServer: return "control_server";
    case Entry::Api: return "api";
    }
    return "";
}

std::optional<Entry> entry_of(std::string_view source)
{
    for (const Entry e : {Entry::Stdin, Entry::ControlServer, Entry::Api})
    {
        if (source == entry_name(e))
        {
            return e;
        }
    }
    return std::nullopt;
}

namespace {

/// What a row looks at.
struct Query
{
    const ControlSituation& situation;
    Entry entry;
    Operation operation;
    std::string_view name;
    const Command* arguments; ///< nullptr: no argument is looked at

    [[nodiscard]] bool is(Operation o) const { return operation == o; }
    /// The time of a pause at a time or of a run_until, if the arguments are looked at and have one.
    [[nodiscard]] const std::int64_t* at_ms() const
    {
        return arguments != nullptr && arguments->at_ms && (is(Operation::Pause) || is(Operation::RunUntil))
                   ? &*arguments->at_ms
                   : nullptr;
    }
    /// A pause at a time, or a run_until: they need the controller's step to round to. Without
    /// arguments a pause has no time and a run_until has one.
    [[nodiscard]] bool at_time() const
    {
        return at_ms() != nullptr || (arguments == nullptr && is(Operation::RunUntil));
    }
    [[nodiscard]] std::string name_text() const { return std::string(name); }
};

/// One row: the operations it refuses and when, the code, and the message.
struct Rule
{
    const char* reason;
    bool (*refuses)(const Query& q);
    std::string (*message)(const Query& q);
};

// The rows, in the order they are asked: the first that refuses gives the answer. What no row
// refuses is taken. By entry, operation and situation (the last four also by the arguments):
//
//   row                      entry           operation                          when
//   scenario-running         control server  write                              a scenario plays
//   not-running (detached)   stdin / api     all but stop                       detached (the message says how
//                            control server  all but write                      the simulation ended, if known)
//   not-running (stopping)   all             pause, resume, step, run_until,    stop requested (before detach)
//                                            speed
//   not-a-time-command       all             unknown                            always
//                            stdin / api     write                              always
//   outside-real-time        all             pause step run_until,              the time is locked (the run is
//                                            speed other than 1 (also max)      connected outside, --time-policy
//                                                                               realtime)
//   out-of-range (speed)     all             speed                              value not kMinSpeed..kMaxSpeed
//   out-of-range (step)      all             step                               ms not 1..kMaxMillis
//   missing-argument         all             run_until                          no at_ms
//   out-of-range (time)      all             pause at a time, run_until         at_ms not 0..kMaxMillis
//   epoch-mismatch           all             step, run_until                    attached, if_time_epoch != time_epoch
//   out-of-range (past)      all             run_until                          at_ms before the time the simulation
//                                                                               stands still at (not while it runs)
//   not-set-up               all             step, pause at a time, run_until   setting up
//   not-paused               all             step                               not paused
//   future-pause             all             step (with if_time_epoch)          attached, pause_target > now
//
// The time commands get the same answer from every entry, but for a stop: one from standard
// input or the in-process API is taken whenever it comes (it is a stop request, and the run takes
// one until the process ends); a control server's is refused once the simulation is over.
// A write is a control server's alone (standard input and the in-process API have none: there the
// name is no time command). It goes to the hub, not through the time commands: whether the run is
// over does not matter to it here.
//
// A scenario: while it plays, nothing from outside writes a variable (a write that is not in the
// scenario's file would change its result). The control server refuses those calls itself, before
// they reach the hub (always_refused()). The time commands are taken from both entries: the
// scenario's writes and checks are by the virtual time alone, so where the time stands still and
// how fast it goes changes neither its result nor its timeline (with every participant in the
// time synchronization). The time lock refuses them in a run with a scenario as in any other.
constexpr std::array<Rule, 14> kRules{{
    {reason::kScenarioRunning,
     [](const Query& q) {
         return q.entry == Entry::ControlServer && q.situation.scenario && !q.situation.handed_over &&
                q.is(Operation::Write);
     },
     [](const Query& q) {
         if (q.situation.dynamic_scenario_running)
         {
             return std::string(
                 "variables cannot be written while a scenario is running: wait for scenario_result before writing");
         }
         return std::string(
             "this run plays a scenario, and until it ends only the scenario writes variables, so that the same "
             "scenario always gives the same result; a client can read values, pause, step and change the speed "
             "(the result stays the same), and stop the run");
     }},
    {reason::kNotRunning,
     [](const Query& q) {
         return q.situation.stage == ControlStage::Detached &&
                !((q.entry == Entry::Stdin || q.entry == Entry::Api) && q.is(Operation::Stop)) &&
                !(q.entry == Entry::ControlServer && q.is(Operation::Write));
     },
     [](const Query& q) {
         // How it ended, once the run knows it (TimeCommands::detach()): who failed and why.
         return "the simulation is not running" +
                (q.situation.end.empty() ? std::string(" (it is over, or it did not start):")
                                         : ": " + q.situation.end + ";") +
                " " + q.name_text() + " works from the start of the run until the simulation ends";
     }},
    {reason::kNotRunning,
     [](const Query& q) {
         return q.situation.stop_requested &&
                (q.is(Operation::Pause) || q.is(Operation::Resume) || q.is(Operation::Step) ||
                 q.is(Operation::RunUntil) || q.is(Operation::Speed));
     },
     [](const Query& q) {
         return "the simulation is stopping: " + q.name_text() + " is refused once a stop has been requested";
     }},
    {reason::kNotATimeCommand,
     [](const Query& q) {
         return q.is(Operation::Unknown) ||
                ((q.entry == Entry::Stdin || q.entry == Entry::Api) && q.is(Operation::Write));
     },
     [](const Query& q) {
         return "'" + q.name_text() +
                "' is no time command: the time commands are pause, resume, step, run_until and speed";
     }},
    {reason::kOutsideRealTime,
     [](const Query& q) {
         return q.situation.time_locked &&
                (q.is(Operation::Pause) || q.is(Operation::Step) || q.is(Operation::RunUntil) ||
                 (q.is(Operation::Speed) && q.arguments != nullptr &&
                  q.arguments->speed != std::optional<double>(1.0)));
     },
     [](const Query& q) {
         return "this run is connected outside the simulation and keeps to real time: " +
                q.name_text() +
                (q.is(Operation::Speed) ? std::string(" other than 1") : std::string()) +
                " is refused, because what is connected does not wait while the virtual time stands still, jumps or "
                "goes at another speed (a resume, a speed of 1 and a stop are taken)";
     }},
    {reason::kOutOfRange,
     [](const Query& q) {
         return q.is(Operation::Speed) && q.arguments != nullptr && q.arguments->speed &&
                !(*q.arguments->speed >= config::kMinSpeed && *q.arguments->speed <= config::kMaxSpeed);
     },
     [](const Query&) {
         return std::string(
             "the speed must be from 0.000001 to 1000000 simulation seconds per wall-clock second, or max");
     }},
    {reason::kOutOfRange,
     [](const Query& q) {
         return q.is(Operation::Step) && q.arguments != nullptr &&
                !(q.arguments->ms.value_or(1) >= 1 && q.arguments->ms.value_or(1) <= config::kMaxMillis);
     },
     [](const Query&) { return "step needs a time from 1 to " + std::to_string(config::kMaxMillis) + " ms"; }},
    {reason::kMissingArgument,
     [](const Query& q) { return q.is(Operation::RunUntil) && q.arguments != nullptr && !q.arguments->at_ms; },
     [](const Query&) { return std::string("run_until needs the time to stand still at"); }},
    {reason::kOutOfRange,
     [](const Query& q) { return q.at_ms() != nullptr && !(*q.at_ms() >= 0 && *q.at_ms() <= config::kMaxMillis); },
     [](const Query& q) {
         return q.name_text() + " at a time needs a time from 0 to " + std::to_string(config::kMaxMillis) + " ms";
     }},
    {reason::kEpochMismatch,
     [](const Query& q) {
         return q.situation.stage == ControlStage::Attached &&
                (q.is(Operation::Step) || q.is(Operation::RunUntil)) &&
                q.arguments != nullptr && q.arguments->if_time_epoch &&
                *q.arguments->if_time_epoch != q.situation.time_epoch;
     },
     [](const Query& q) {
         return "the time epoch changed (expected " + std::to_string(*q.arguments->if_time_epoch) +
                ", current " + std::to_string(q.situation.time_epoch) + "): retry from the latest state";
     }},
    {reason::kOutOfRange,
     [](const Query& q) {
         return q.is(Operation::RunUntil) && q.at_ms() != nullptr && q.situation.standing_ms &&
                *q.at_ms() < *q.situation.standing_ms;
     },
     [](const Query& q) {
         return "run_until " + std::to_string(*q.at_ms()) + " ms is before the current time " +
                std::to_string(*q.situation.standing_ms) +
                " ms, where the simulation stands still, and time does not go back: give a time of " +
                std::to_string(*q.situation.standing_ms) + " ms or later";
     }},
    {reason::kNotSetUp,
     [](const Query& q) {
         return (q.is(Operation::Step) || q.at_time()) && q.situation.stage == ControlStage::SettingUp;
     },
     [](const Query& q) {
         return "the simulation has not been set up yet: " + q.name_text() +
                (q.is(Operation::Step)
                     ? std::string(" works once the simulation stands still")
                     : std::string(" at a time works once the participants have been started"));
     }},
    {reason::kNotPaused,
     [](const Query& q) { return q.is(Operation::Step) && !q.situation.paused; },
     [](const Query&) {
         return std::string("step works while the simulation is paused: pause it first");
     }},
    {reason::kFuturePause,
     [](const Query& q) {
         return q.situation.stage == ControlStage::Attached && q.is(Operation::Step) &&
                q.arguments != nullptr && q.arguments->if_time_epoch.has_value() &&
                q.situation.future_pause;
     },
     [](const Query& q) {
         return "a future pause target is already scheduled" +
                (q.situation.future_pause_ms ? " at " + std::to_string(*q.situation.future_pause_ms) + " ms"
                                             : std::string()) +
                ": clear it with pause or use run_until instead of a conditional step";
     }},
}};

} // namespace

Decision decide(const ControlSituation& situation, Entry entry, Operation operation, std::string_view name,
                const Command* arguments)
{
    const Query q{situation, entry, operation, name, arguments};
    for (const Rule& rule : kRules)
    {
        if (rule.refuses(q))
        {
            return Decision{false, rule.reason, rule.message(q)};
        }
    }
    return Decision{};
}

Allowed allowed(const ControlSituation& situation, Entry entry, Operation operation)
{
    Decision d = decide(situation, entry, operation, operation_name(operation), nullptr);
    Allowed out{d.ok, std::move(d.reason), std::move(d.message), std::nullopt, std::nullopt};
    // What the lock would refuse is taken in a run whose time is the user's although it is
    // connected outside: it is told with the answer.
    if (out.ok && situation.time_free &&
        (operation == Operation::Pause || operation == Operation::Step || operation == Operation::RunUntil ||
         operation == Operation::Speed))
    {
        out.caution = Caution{
            caution::kOutsideNotRealTime,
            std::string("this run is connected outside the simulation and its time is left to you: ") +
                operation_name(operation) + (operation == Operation::Speed ? " other than 1" : "") +
                " is taken, but what is connected does not wait for the virtual time and its bridge still carries "
                "frames both ways (frames from outside pile up while the simulation stands still); the run then ends "
                "with the note outside-time-changed"};
    }
    if (operation == Operation::Step)
    {
        out.range = ArgumentRange{1, static_cast<double>(config::kMaxMillis)};
    }
    else if (operation == Operation::Speed)
    {
        // Locked: only the speed of 1 is taken (the row outside-real-time).
        out.range = situation.time_locked ? ArgumentRange{1, 1} : ArgumentRange{config::kMinSpeed, config::kMaxSpeed};
    }
    return out;
}

std::optional<Decision> always_refused(bool scenario, Entry entry, Operation operation)
{
    std::optional<Decision> first;
    for (const ControlStage stage : {ControlStage::SettingUp, ControlStage::Attached, ControlStage::Detached})
    {
        for (const bool paused : {false, true})
        {
            // No lock, the lock, and the time left to the user (never both of the last two).
            for (const int outside : {0, 1, 2})
            {
                Decision d = decide(ControlSituation{stage, paused, scenario, outside == 1, outside == 2, false, std::nullopt}, entry,
                                    operation, operation_name(operation), nullptr);
                if (d.ok || (first && first->reason != d.reason))
                {
                    return std::nullopt;
                }
                if (!first)
                {
                    first = std::move(d);
                }
            }
        }
    }
    return first;
}

} // namespace vehicle_sil::runner
