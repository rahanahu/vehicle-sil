// SPDX-License-Identifier: MIT
//
// TimeCommands (time_commands.hpp): the time commands of a run (pause, resume, step, run_until,
// speed), from before the simulation is set up until it is over.
//
// State and lock: everything is in TimeCommands::State, guarded by its mutex. Any thread applies
// a command (the thread that reads the commands, a control server's); the run's main thread
// attaches and detaches the controller; the start window's thread holds before the first step.
// Taken while that mutex is held: whatever on_command and on_change take (the event stream's, for
// the "command" and "state" events), what the `f` of look() and look_with_gate() take
// (RunControls::set_phase() and RunNotes::note_time(): the event stream's, for the "phase" and
// "time" events), the controller's gate's (pause, resume, run_until, set_speed,
// time_state) and whatever on_detach takes.
// hold_before_start() calls on_hold and give_up without it.
//
// The time lock: until set_time_lock() (or detach()) the commands but a stop wait in State::waiting
// and nothing of them is decided; then they are decided in the order they came, under the mutex,
// before any command that comes after (answer_waiting()). So no command is decided without the
// lock, and the order of the command events stays the order in which the commands took effect.
#include "time_commands_internal.hpp"

#include "run_context.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"

#include "vehicle_sil/core/simulation_controller.hpp"

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <mutex>
#include <stdexcept>
#include <utility>

namespace vehicle_sil::runner {

struct TimeCommands::State
{
    /// Leaf-lock signal for wait_paused(): notified by attach(), detach(), hold_before_start(),
    /// and the attached controller's time gate observer without ever taking `mutex`.
    struct WaitSignal
    {
        std::mutex mutex;
        std::condition_variable cv;
        std::uint64_t generation = 0;
        std::atomic<std::uint64_t> gate_wake_seq{0};
        std::mutex wake_mutex;
        std::function<void()> extra_wake;

        void notify() noexcept
        {
            {
                const std::lock_guard lock(mutex);
                ++generation;
            }
            cv.notify_all();
            gate_wake_seq.fetch_add(1, std::memory_order_release);
            const std::lock_guard wlock(wake_mutex);
            if (extra_wake)
            {
                try
                {
                    extra_wake();
                }
                catch (...)
                {
                    // A wake callback must not disturb gate notifications.
                }
            }
        }
    };

    mutable std::mutex mutex;
    /// hold_before_start(): a command released the hold, wake_hold(), or detach().
    std::condition_variable cv;
    std::shared_ptr<WaitSignal> wait_signal = std::make_shared<WaitSignal>();
    /// Called in apply() with each command as decided (the writer of the command events).
    OnCommand on_command{};
    /// A pause was asked for (or the run starts paused) and no resume since.
    bool paused = false;
    /// The last speed command before attach() (the inner empty: "max").
    std::optional<std::optional<double>> speed{};
    SimulationController* controller = nullptr;
    std::int64_t step_ms = 1;
    bool detached = false;
    /// How the simulation ended (detach()); set with `detached`, never after it.
    std::string end{};
    /// The run plays a static scenario (fixed).
    bool scenario = false;
    /// The run accepts dynamic scenarios via run_scenario (fixed).
    bool allow_scenarios = false;
    /// True while a dynamic scenario is executing; written under `mutex` and read under `mutex`
    /// for authoritative command/detach decisions or via acquire load for lock-free wake polling.
    std::atomic<bool> dynamic_scenario_running{false};
    /// The scenario passed and handed over to manual control.
    bool handed_over = false;
    std::optional<std::int64_t> handed_over_at_ms{};
    /// set_time_lock() was called: the two below are the run's for good.
    bool lock_given = false;
    bool time_locked = false;
    bool time_free = false;
    /// The commands that came before the lock was given (and before detach()), in their order:
    /// decided by answer_waiting(). At most kMaxWaitingCommands.
    struct Waiting
    {
        Command command;
        std::string source;
        std::function<void()> accepted;
    };
    std::deque<Waiting> waiting{};
    /// In hold_before_start(), and no resume, step or run_until yet.
    bool holding = false;
    /// True while RunControls is in Phase::Waiting awaiting Phase::Running (prevents wait_paused()
    /// and inspect_time() from exposing post-hold step 0 as settled/running before Phase::Running).
    bool awaiting_running = false;
    /// Incremented on accepted stop commands and wake_hold() so hold_before_start() rechecks
    /// give_up() immediately instead of waiting for its poll interval.
    std::uint64_t hold_wake_generation = 0;
    /// Since the last pause (or the start, paused): a step, run_until or pause at a later time
    /// has let the simulation go on from 0, so there is nothing to hold before the first step.
    bool released = false;
    /// The speed the gate had when it was looked at last (facts_of()); kept for after detach().
    std::optional<std::optional<double>> gate_speed{};
    /// set_on_change().
    OnChange on_change{};
    /// Called in detach() with the controller's final snapshot, before it goes (set_on_detach()).
    std::function<void(const ControllerSnapshot&)> on_detach{};
    /// The first accepted command that changed how the time goes (first_time_change()).
    std::optional<TimeChange> first_change{};
    /// Monotonic epoch incremented on each accepted state-changing time/ownership command.
    std::uint64_t time_epoch = 0;
    /// Borrowed stop requests of the enclosing RunControls (outlives TimeCommands); read lock-free.
    const StopRequests* stops = nullptr;
    /// True once a "stop" command has been accepted through TimeCommands::apply().
    std::atomic<bool> stop_requested{false};
};

namespace {

/// Whether a stop has been requested via an accepted stop command, StopRequests (lock-free), or
/// the attached controller (stop_requested or T + 1 ns stop-sync cutoff at published time >= T).
template <typename S> bool has_stop_request(const S& s) noexcept
{
    if (s.stop_requested.load(std::memory_order_acquire) || (s.stops != nullptr && s.stops->requested()))
    {
        return true;
    }
    if (!s.detached && s.controller != nullptr)
    {
        return s.controller->runtime().stop_requested() ||
               detail::TimeCommandsAccess::controller_stopping(*s.controller);
    }
    return false;
}

/// Where `s` stands, for the rules. Under its mutex; reuses `pre_read` when already taken under the same lock.
template <typename S> ControlSituation situation_of(const S& s, const TimeState* pre_read = nullptr)
{
    const ControlStage stage = s.detached ? ControlStage::Detached
                               : s.controller == nullptr ? ControlStage::SettingUp
                                                         : ControlStage::Attached;
    ControlSituation out{stage,
                         s.paused,
                         s.scenario || s.dynamic_scenario_running.load(std::memory_order_relaxed),
                         s.time_locked,
                         s.time_free,
                         s.handed_over,
                         std::nullopt,
                         s.end,
                         s.dynamic_scenario_running.load(std::memory_order_relaxed),
                         s.time_epoch,
                         has_stop_request(s),
                         false,
                         std::nullopt};
    if (stage == ControlStage::Attached && s.controller != nullptr)
    {
        const TimeState t = pre_read != nullptr ? *pre_read : s.controller->time_state();
        out.paused = s.holding || t.settled_paused();
        if (t.paused)
        {
            out.standing_ms = std::chrono::duration_cast<std::chrono::milliseconds>(t.now.time_since_epoch()).count();
        }
        if (t.pause_target && *t.pause_target > t.now)
        {
            out.future_pause = true;
            out.future_pause_ms =
                std::chrono::duration_cast<std::chrono::milliseconds>(t.pause_target->time_since_epoch()).count();
        }
    }
    return out;
}

/// The facts of `s` now. Under its mutex; reads the gate unless `pre_read` supplies a snapshot
/// already taken under the same lock.
template <typename S> TimeFacts facts_of(S& s, const TimeState* pre_read = nullptr)
{
    std::optional<TimeState> local_read;
    if (s.controller != nullptr && pre_read == nullptr)
    {
        local_read = s.controller->time_state();
        pre_read = &*local_read;
    }
    TimeFacts f;
    f.situation = situation_of(s, pre_read);
    f.holding = s.holding;
    f.time_epoch = s.time_epoch;
    f.handed_over_at_ms = s.handed_over_at_ms;
    if (s.controller != nullptr)
    {
        const TimeState& t = *pre_read;
        // While a scenario-guarded step > 0 is still awaiting its scenario tick and ring flush,
        // do not publish settled paused state ahead of committed < now CAN frames.
        const bool settled_step = step_is_settled(t.now, t.step_guarded);
        const bool settled_paused = t.settled_paused();
        // It stands still, or does with its next step (the same rule as noted_standing() of the time events).
        f.standing = s.holding || settled_paused ||
                     (settled_step && t.pause_target && *t.pause_target <= t.now) || (!t.stepped && t.pause_next);
        if (settled_paused)
        {
            f.standing_at_ms = std::chrono::duration_cast<std::chrono::milliseconds>(t.now.time_since_epoch()).count();
            f.standing_at_ns = to_ns(t.now);
        }
        s.gate_speed = t.speed;
    }
    else
    {
        f.standing = !s.detached && s.paused;
    }
    if (s.holding)
    {
        f.standing_at_ms = 0; // before the step at 0, whether or not the controller is there yet
        f.standing_at_ns = 0;
    }
    f.speed = s.gate_speed ? s.gate_speed : s.speed;
    return f;
}

/// Tells on_change, if there is one. Under the mutex of `s`.
template <typename S> void tell(S& s)
{
    if (s.on_change)
    {
        s.on_change(facts_of(s));
    }
}

/// `ms` rounded up to a whole number of `step_ms`.
std::int64_t whole_steps(std::int64_t ms, std::int64_t step_ms)
{
    return (ms + step_ms - 1) / step_ms * step_ms;
}

} // namespace

TimeCommands::TimeCommands(bool start_paused, OnCommand on_command, bool scenario, bool allow_scenarios) :
  state_(std::make_unique<State>())
{
    state_->paused = start_paused;
    state_->on_command = std::move(on_command);
    state_->scenario = scenario;
    state_->allow_scenarios = allow_scenarios;
}

TimeCommands::~TimeCommands() = default;

Command TimeCommands::apply(const Command& command, std::string_view source) { return apply(command, source, {}); }

namespace {

/// Decides `command` of `source` for where `s` stands, writes its event and does it (apply()
/// says what that is). Under the mutex of `s`; the caller tells on_change after it.
template <typename S>
Command decide_and_do(S& s, const Command& command, std::string_view source, const std::function<void()>& accepted,
                      bool* notify_stop = nullptr)
{
    Command out = command;
    out.pending = false;
    /// An accepted step: where it ends (the command event's "at_ms").
    std::optional<SimTime> step_to;
    const std::string name = command.name.value_or("");
    // A pause at a time, or run_until: they need the controller's step to round to.
    const bool at_time = command.at_ms.has_value() && (name == "pause" || name == "run_until");
    const std::optional<Entry> entry = entry_of(source);
    std::optional<TimeState> gate_snapshot;
    if (!s.detached && s.controller != nullptr)
    {
        gate_snapshot = s.controller->time_state();
    }
    Decision decision =
        entry ? decide(situation_of(s, gate_snapshot ? &*gate_snapshot : nullptr), *entry, command_operation(name),
                       name, &command)
              : Decision{false, reason::kUnknownSource,
                         "the command came from '" + std::string(source) +
                             "', which is no entry of a run's commands (stdin, control_server, api): it is refused"};
    if (!decision.ok)
    {
        out.accepted = false;
        out.message = std::move(decision.message);
        out.reason = std::move(decision.reason);
    }
    else
    {
        out.accepted = true;
        out.message.clear();
        out.reason.clear();
        if (name == "step")
        {
            // Whole steps of the controller: the simulation can stand still only at one of them.
            out.ms = whole_steps(command.ms.value_or(1), s.step_ms);
            if (gate_snapshot)
            {
                // Initial hold or actual settled pause and absence of a future pause target were
                // verified above from this same snapshot under s.mutex.
                const SimTime from = s.holding ? SimTime{} : gate_snapshot->now;
                const SimDuration d = std::chrono::milliseconds(*out.ms);
                step_to = d >= SimTime::max() - from ? SimTime::max() : from + d;
                out.at_ms = std::chrono::duration_cast<std::chrono::milliseconds>(step_to->time_since_epoch()).count();
            }
        }
        else if (at_time)
        {
            out.at_ms = whole_steps(*command.at_ms, s.step_ms);
        }
    }
    if (out.accepted && name != "speed")
    {
        ++s.time_epoch;
    }
    out.time_epoch = s.time_epoch;
    // A client may release the last ECU as soon as it sees the receipt. Record the
    // request first so even a throwing event writer cannot leave F cancelled without
    // a request for RunWatch. The state event and wake still follow the command event.
    const bool is_accepted_stop = out.accepted && name == "stop";
    const bool record_stop = is_accepted_stop && accepted && s.stops && s.controller &&
                             detail::TimeCommandsAccess::uses_stop_sync(*s.controller);
    if (record_stop)
    {
        accepted();
        if (s.stops->count() > 0)
        {
            detail::TimeCommandsAccess::cancel_stop_sync(*s.controller);
        }
    }
    if (is_accepted_stop)
    {
        s.stop_requested.store(true, std::memory_order_release);
        if (notify_stop != nullptr)
        {
            *notify_stop = true;
        }
    }
    if (s.on_command)
    {
        try
        {
            s.on_command(out, source);
        }
        catch (...)
        {
            if (is_accepted_stop)
            {
                if (accepted && !record_stop)
                {
                    try
                    {
                        accepted();
                    }
                    catch (...)
                    {
                    }
                }
                ++s.hold_wake_generation;
                s.cv.notify_all();
            }
            throw;
        }
    }
    if (!out.accepted)
    {
        return out;
    }
    if (accepted && !record_stop)
    {
        accepted();
    }
    SimulationController* c = s.controller;
    // A stop is the caller's (it asks the run to stop): only its event and its refusal are here,
    // in the order of the other commands. Wake hold_before_start() so it sees the stop at once.
    if (name == "stop")
    {
        ++s.hold_wake_generation;
        s.cv.notify_all();
        return out;
    }
    // Before it takes effect: where the simulation stood when it came.
    if (!s.first_change && (name == "pause" || name == "step" || name == "run_until" ||
                            (name == "speed" && command.speed != std::optional<double>(1.0))))
    {
        const std::int64_t at =
            c != nullptr ? std::chrono::duration_cast<std::chrono::milliseconds>(c->time_state().now.time_since_epoch()).count()
                         : 0;
        s.first_change = TimeChange{name, std::string(source), at, name == "step" ? out.ms : std::nullopt, out.at_ms,
                                    name == "speed" ? command.speed : std::nullopt};
    }
    // What lets the simulation go on from 0: the hold ends with it, or (before the hold) there
    // is none. A pause (not at a later time) asks for it again.
    const bool goes_on = name == "resume" || name == "step" || name == "run_until" ||
                         (name == "pause" && out.at_ms && *out.at_ms > 0);
    if (goes_on)
    {
        s.released = true;
    }
    else if (name == "pause")
    {
        s.released = false;
    }
    if (s.holding && goes_on)
    {
        s.holding = false;
        s.cv.notify_all();
    }
    if (name == "pause")
    {
        s.paused = true;
        if (c != nullptr)
        {
            out.at_ms ? c->pause_at(SimTime{} + std::chrono::milliseconds(*out.at_ms)) : c->pause();
        }
    }
    else if (name == "run_until")
    {
        // The run will pause at *out.at_ms; a relative step is allowed only once settled there.
        s.paused = true;
        if (c != nullptr)
        {
            c->run_until(SimTime{} + std::chrono::milliseconds(*out.at_ms));
        }
    }
    else if (name == "resume")
    {
        s.paused = false;
        if (c != nullptr)
        {
            c->resume();
        }
    }
    else if (name == "speed")
    {
        if (c != nullptr)
        {
            c->set_speed(command.speed);
        }
        else
        {
            s.speed = command.speed;
        }
    }
    else if (name == "step" && c != nullptr && step_to)
    {
        c->run_until(*step_to);
    }
    return out;
}

/// Decides the commands that waited, in their order, each as apply() would now: its event, what
/// it does, then on_change. Under the mutex of `s`.
template <typename S> void answer_waiting(S& s)
{
    auto waiting = std::move(s.waiting);
    s.waiting.clear();
    for (const auto& w : waiting)
    {
        static_cast<void>(decide_and_do(s, w.command, w.source, w.accepted));
        tell(s);
    }
}

} // namespace

Command TimeCommands::apply(const Command& command, std::string_view source, const std::function<void()>& accepted)
{
    State& s = *state_;
    Command out;
    struct NotifyStopOnExit
    {
        TimeCommands::State::WaitSignal& signal;
        bool notify = false;
        ~NotifyStopOnExit() noexcept
        {
            if (notify)
            {
                signal.notify();
            }
        }
    } stop_notify{*s.wait_signal};
    {
        const std::lock_guard lock(s.mutex);
        // However this returns: what the command changed (or a stop request the caller made in
        // `accepted`) is told after the command's event. Guard against throwing during unwind.
        struct Tell
        {
            State& s;
            ~Tell() noexcept(false)
            {
                if (std::uncaught_exceptions() == 0)
                {
                    tell(s);
                }
                else
                {
                    try
                    {
                        tell(s);
                    }
                    catch (...)
                    {
                    }
                }
            }
        } const told{s};
        // A command already refused before apply() (e.g. parse error) is never queued or executed.
        if (command.is_refused())
        {
            out = command;
            out.accepted = false;
            out.pending = false;
            out.time_epoch = s.time_epoch;
            if (s.on_command)
            {
                s.on_command(out, source);
            }
            return out;
        }
        // Not known yet whether the time is locked: nothing but a stop is decided (a stop is taken
        // whatever the lock is, and must not wait behind the others).
        if (!s.lock_given && !s.detached && command.name != "stop")
        {
            out = command;
            out.accepted = false;
            if (s.waiting.size() >= kMaxWaitingCommands)
            {
                out.reason = reason::kNotSetUp;
                out.message = "the run has not read its configuration yet and keeps " + std::to_string(kMaxWaitingCommands) +
                              " commands to answer once it has: " + command.name.value_or("") +
                              " is refused; send it again once the configuration has been read";
                out.time_epoch = s.time_epoch;
                if (s.on_command)
                {
                    s.on_command(out, source);
                }
                return out;
            }
            s.waiting.push_back({command, std::string(source), accepted});
            out.pending = true;
            return out;
        }
        out = decide_and_do(s, command, source, accepted, &stop_notify.notify);
    }
    return out;
}

bool detail::TimeCommandsAccess::controller_stopping(const SimulationController& controller) noexcept
{
    return controller.stop_sync_cutoff_reached();
}

bool detail::TimeCommandsAccess::uses_stop_sync(const SimulationController& controller) noexcept
{
    return controller.uses_stop_sync_step();
}

bool detail::TimeCommandsAccess::cancel_stop_sync(SimulationController& controller) noexcept
{
    return controller.cancel_stop_sync();
}

bool detail::TimeCommandsAccess::shutdown_by(const SimulationController& controller,
                                            std::chrono::steady_clock::time_point deadline)
{
    return controller.shutdown_by(deadline);
}

void detail::TimeCommandsAccess::set_stops(TimeCommands& commands, const StopRequests& stops)
{
    TimeCommands::State& s = *commands.state_;
    const std::lock_guard lock(s.mutex);
    s.stops = &stops;
}

void detail::TimeCommandsAccess::attach(TimeCommands& commands, SimulationController& controller, std::int64_t step_ms,
                                        std::optional<double> speed)
{
    TimeCommands::State& s = *commands.state_;
    const std::lock_guard lock(s.mutex);
    if (!s.lock_given)
    {
        // No command may reach a controller before the lock is known: the run gives it first.
        throw std::logic_error("TimeCommands::attach(): set_time_lock() has not been called; give the run's time lock "
                               "(TimeLock{} for a run that is not connected outside) before the controller is attached");
    }
    s.controller = &controller;
    s.step_ms = std::max<std::int64_t>(step_ms, 1);
    controller.set_gate_observer([weak = std::weak_ptr<TimeCommands::State::WaitSignal>(s.wait_signal)] {
        if (auto signal = weak.lock())
        {
            signal->notify();
        }
    });
    controller.set_speed(s.speed ? *s.speed : speed);
    if (s.paused)
    {
        controller.pause_at(SimTime{});
    }
    tell(s);
    s.wait_signal->notify();
}

void detail::TimeCommandsAccess::look_with_gate(
    TimeCommands& commands, SimulationController& controller,
    const std::function<void(const TimeState& gate, const TimeFacts& facts)>& f)
{
    TimeCommands::State& s = *commands.state_;
    const std::lock_guard lock(s.mutex);
    const TimeState gate = controller.time_state();
    f(gate, facts_of(s, s.controller == &controller ? &gate : nullptr));
}

bool detail::TimeCommandsAccess::handover_from_scenario(
    TimeCommands& commands, SimulationController& controller, const StopRequests& stops, SimTime at,
    const std::atomic<bool>& quit, RunSamples& samples, const std::function<void()>& before_state)
{
    TimeCommands::State& s = *commands.state_;
    {
        const std::lock_guard lock(s.mutex);
        if (s.detached || s.controller != &controller || s.time_locked || stops.count() > 0 || quit.load())
        {
            return false;
        }
        if (!controller.pause_for_handover())
        {
            return false;
        }
        if (stops.count() > 0 || quit.load())
        {
            return false;
        }
        ++s.time_epoch;
        s.paused = true;
        s.released = true;
        s.handed_over = true;
        s.handed_over_at_ms = std::chrono::duration_cast<std::chrono::milliseconds>(at.time_since_epoch()).count();
        samples.scenario_ends();
        if (before_state)
        {
            before_state();
        }
        controller.guard_from(std::nullopt);
        tell(s);
    }
    s.wait_signal->notify();
    return true;
}

detail::DynamicStateSnapshot detail::TimeCommandsAccess::inspect_for_dynamic(const TimeCommands& commands)
{
    const TimeCommands::State& s = *commands.state_;
    const std::lock_guard lock(s.mutex);
    DynamicStateSnapshot out;
    out.detached = s.detached;
    out.stop_requested = has_stop_request(s);
    out.holding = s.holding;
    out.end = s.end;
    out.step_ms = s.step_ms;
    if (!s.detached && s.controller != nullptr)
    {
        const TimeState t = s.controller->time_state();
        out.current_sim_ms = std::chrono::duration_cast<std::chrono::milliseconds>(t.now.time_since_epoch()).count();
    }
    return out;
}

void detail::TimeCommandsAccess::record_refused_command(TimeCommands& commands, Command& command,
                                                        std::string_view source)
{
    TimeCommands::State& s = *commands.state_;
    const std::lock_guard lock(s.mutex);
    command.time_epoch = s.time_epoch;
    if (s.on_command)
    {
        s.on_command(command, source);
    }
}

bool detail::TimeCommandsAccess::begin_dynamic_scenario(TimeCommands& commands, Command& accepted_cmd,
                                                        std::string_view source,
                                                        const std::function<void()>& on_accepted, Command& out_refused,
                                                        const std::function<bool()>& peer_op_busy)
{
    TimeCommands::State& s = *commands.state_;
    const std::lock_guard lock(s.mutex);
    if (s.detached || has_stop_request(s))
    {
        out_refused = accepted_cmd;
        out_refused.accepted = false;
        out_refused.pending = false;
        out_refused.reason = reason::kNotRunning;
        out_refused.message =
            s.detached
                ? "the simulation is not running" +
                      (s.end.empty() ? std::string(" (it is over, or it did not start):") : ": " + s.end + ";") +
                      " run_scenario works while the simulation is running"
                : std::string("the simulation is stopping: run_scenario is refused once a stop has been requested");
        out_refused.time_epoch = s.time_epoch;
        if (s.on_command)
        {
            s.on_command(out_refused, source);
        }
        return false;
    }
    if (peer_op_busy && peer_op_busy())
    {
        out_refused = accepted_cmd;
        out_refused.accepted = false;
        out_refused.pending = false;
        out_refused.reason = reason::kScenarioBusy;
        out_refused.message =
            "an individual participant start/stop operation is currently in progress: wait for it to finish before "
            "sending run_scenario";
        out_refused.time_epoch = s.time_epoch;
        if (s.on_command)
        {
            s.on_command(out_refused, source);
        }
        return false;
    }
    ++s.time_epoch;
    accepted_cmd.time_epoch = s.time_epoch;
    if (s.on_command)
    {
        s.on_command(accepted_cmd, source);
    }
    s.dynamic_scenario_running.store(true, std::memory_order_release);
    tell(s);
    if (on_accepted)
    {
        on_accepted();
    }
    return true;
}

void detail::TimeCommandsAccess::end_dynamic_scenario(TimeCommands& commands, const std::function<void()>& on_result)
{
    TimeCommands::State& s = *commands.state_;
    bool ended = false;
    {
        const std::lock_guard lock(s.mutex);
        if (on_result)
        {
            on_result();
        }
        if (s.dynamic_scenario_running.load(std::memory_order_relaxed))
        {
            // Ending a dynamic scenario re-enables writes without superseding an accepted time command.
            s.dynamic_scenario_running.store(false, std::memory_order_release);
            tell(s);
            ended = true;
        }
    }
    if (ended)
    {
        s.wait_signal->notify();
    }
}

bool detail::TimeCommandsAccess::dynamic_scenario_running(const TimeCommands& commands) noexcept
{
    return commands.state_->dynamic_scenario_running.load(std::memory_order_acquire);
}

std::uint64_t detail::TimeCommandsAccess::gate_wake_seq(const TimeCommands& commands) noexcept
{
    return commands.state_->wait_signal->gate_wake_seq.load(std::memory_order_acquire);
}

bool detail::TimeCommandsAccess::wait_gate_observer_settled(const TimeCommands& commands,
                                                            std::chrono::milliseconds timeout)
{
    const TimeCommands::State& s = *commands.state_;
    const std::lock_guard lock(s.mutex);
    if (s.detached || s.controller == nullptr)
    {
        return true;
    }
    return s.controller->wait_gate_observer_settled(timeout);
}

bool detail::TimeCommandsAccess::stop_requested(const TimeCommands& commands) noexcept
{
    return commands.state_->stop_requested.load(std::memory_order_acquire);
}

void detail::TimeCommandsAccess::set_gate_wake(TimeCommands& commands, std::function<void()> wake)
{
    TimeCommands::State::WaitSignal& signal = *commands.state_->wait_signal;
    const std::lock_guard lock(signal.wake_mutex);
    signal.extra_wake = std::move(wake);
}

void TimeCommands::set_on_change(OnChange on_change)
{
    State& s = *state_;
    const std::lock_guard lock(s.mutex);
    s.on_change = std::move(on_change);
}

void TimeCommands::look(const std::function<void(const TimeFacts& facts)>& f)
{
    State& s = *state_;
    const std::lock_guard lock(s.mutex);
    f(facts_of(s));
}

void TimeCommands::set_on_detach(std::function<void(const ControllerSnapshot& snapshot)> f)
{
    State& s = *state_;
    const std::lock_guard lock(s.mutex);
    s.on_detach = std::move(f);
}

namespace {

template <typename S> void detach_locked(S& s, std::string end, std::exception_ptr& error)
{
    const bool was_detached = s.detached;
    // How it ended, in the same step as `detached`: no refusal says that the simulation is
    // not running without saying how it ended (the first detach() says it for good).
    if (!was_detached)
    {
        ++s.time_epoch;
        s.end = std::move(end);
    }
    if (s.controller != nullptr)
    {
        static_cast<void>(facts_of(s)); // the gate's speed, for the facts from now on
        if (s.on_detach)
        {
            ControllerSnapshot snap = controller_snapshot_of(*s.controller, /*holding=*/false, /*ended=*/true);
            snap.time.time_epoch = s.time_epoch;
            detail::try_notify(error, [&] { s.on_detach(snap); });
        }
        s.controller->set_gate_observer({});
    }
    s.controller = nullptr;
    s.detached = true;
    s.holding = false;
    s.awaiting_running = false;
    if (!was_detached)
    {
        detail::try_notify(error, [&] { tell(s); });
    }
    // The lock never came (the configuration could not be read): the simulation does not
    // start, and the commands that waited are told so.
    answer_waiting(s);
}

} // namespace

bool detail::TimeCommandsAccess::try_detach_for_no_virtual_ecus(TimeCommands& commands,
                                                                std::exception_ptr& error)
{
    TimeCommands::State& s = *commands.state_;
    {
        const std::lock_guard lock(s.mutex);
        if (s.detached || s.dynamic_scenario_running.load(std::memory_order_relaxed) || has_stop_request(s))
        {
            return false;
        }
        detach_locked(s, "it ended because no virtual ECUs remained running", error);
    }
    s.cv.notify_all();
    s.wait_signal->notify();
    return true;
}

bool detail::TimeCommandsAccess::pause_for_zero_ecus(TimeCommands& commands, SimulationController& controller)
{
    TimeCommands::State& s = *commands.state_;
    {
        const std::lock_guard lock(s.mutex);
        if (s.detached || s.controller != &controller || s.time_locked || s.holding || has_stop_request(s))
        {
            return false;
        }
        const TimeState t = controller.time_state();
        const bool future_target = t.pause_target && *t.pause_target > t.now;
        const bool already_paused_or_pausing =
            t.paused || (s.paused && t.pause_next) || (t.pause_target && *t.pause_target <= t.now);
        if (already_paused_or_pausing && !future_target)
        {
            return false;
        }
        ++s.time_epoch;
        s.paused = true;
        controller.pause();
        tell(s);
    }
    s.wait_signal->notify();
    return true;
}

bool detail::TimeCommandsAccess::set_awaiting_running_locked(TimeCommands& commands, bool awaiting) noexcept
{
    TimeCommands::State& s = *commands.state_;
    const bool cleared = s.awaiting_running && !awaiting;
    s.awaiting_running = awaiting;
    return cleared;
}

void detail::TimeCommandsAccess::notify_wait_signal(TimeCommands& commands) noexcept
{
    commands.state_->wait_signal->notify();
}

void TimeCommands::detach(std::string end)
{
    State& s = *state_;
    // Even if the last observer fails, release the borrowed controller before the
    // runner destroys it and wake the callers that were waiting for this detach.
    std::exception_ptr error;
    {
        const std::lock_guard lock(s.mutex);
        detach_locked(s, std::move(end), error);
    }
    s.cv.notify_all();
    s.wait_signal->notify();
    if (error)
    {
        std::rethrow_exception(error);
    }
}

TimeCommands::Hold TimeCommands::hold_before_start(const std::function<bool()>& give_up, std::chrono::milliseconds poll,
                                                   const std::function<void()>& on_hold)
{
    State& s = *state_;
    std::uint64_t seen_wake = 0;
    {
        const std::lock_guard lock(s.mutex);
        if (s.detached)
        {
            return Hold::GaveUp;
        }
        if (!s.paused || s.released)
        {
            return Hold::None; // a command before the window let it go on: nothing to hold
        }
        s.holding = true;
        seen_wake = s.hold_wake_generation;
        tell(s);
    }
    s.wait_signal->notify();
    // However this ends (also by an exception), the run no longer holds.
    struct EndHold
    {
        State& s;
        ~EndHold() noexcept(false)
        {
            const std::lock_guard lock(s.mutex);
            s.holding = false;
            if (std::uncaught_exceptions() == 0)
            {
                tell(s);
            }
            else
            {
                try
                {
                    tell(s);
                }
                catch (...)
                {
                }
            }
        }
    } const end{s};
    if (on_hold)
    {
        on_hold();
    }
    while (true)
    {
        // Without the lock: it may take other locks (the window's, the runtime's).
        if (give_up && give_up())
        {
            const std::lock_guard lock(s.mutex);
            if (!s.holding)
            {
                return s.detached ? Hold::GaveUp : Hold::Released; // a command came just now
            }
            return Hold::GaveUp;
        }
        std::unique_lock lock(s.mutex);
        if (s.cv.wait_for(lock, poll, [&s, seen_wake] { return !s.holding || s.hold_wake_generation != seen_wake; }))
        {
            if (!s.holding)
            {
                return s.detached ? Hold::GaveUp : Hold::Released;
            }
            seen_wake = s.hold_wake_generation;
        }
    }
}

void TimeCommands::wake_hold()
{
    State& s = *state_;
    {
        const std::lock_guard lock(s.mutex);
        ++s.hold_wake_generation;
    }
    s.cv.notify_all();
}

std::optional<TimeChange> TimeCommands::first_time_change()
{
    State& s = *state_;
    const std::lock_guard lock(s.mutex);
    return s.first_change;
}

Allowed TimeCommands::allowed(Operation operation, Entry entry)
{
    State& s = *state_;
    const std::lock_guard lock(s.mutex);
    return runner::allowed(situation_of(s), entry, operation);
}

std::optional<Decision> TimeCommands::always_refused(Entry entry, Operation operation) const
{
    // Fixed since the constructor: no lock.
    return runner::always_refused(state_->scenario, entry, operation);
}

std::optional<Decision> TimeCommands::write_refusal() const
{
    const State& s = *state_;
    const std::lock_guard lock(s.mutex);
    const Decision d = decide(situation_of(s), Entry::ControlServer, Operation::Write, "write", nullptr);
    if (d.ok)
    {
        return std::nullopt;
    }
    return d;
}

void TimeCommands::set_time_lock(const config::TimeLock& lock)
{
    State& s = *state_;
    const std::lock_guard guard(s.mutex);
    if (s.lock_given)
    {
        return; // fixed for the run: commands have been decided with the first one
    }
    s.lock_given = true;
    s.time_locked = lock.locked;
    s.time_free = !lock.locked && !lock.because().empty();
    // The state first (what is taken from now on, if the lock changes it), then the commands
    // that waited for it.
    if (s.time_locked || s.time_free)
    {
        tell(s);
    }
    answer_waiting(s);
}

TimeCommands::Stage TimeCommands::inspect_time(const std::function<void(const TimeView& view)>& f)
{
    State& s = *state_;
    const std::lock_guard lock(s.mutex);
    if (s.detached)
    {
        return Stage::Detached;
    }
    if (s.controller == nullptr)
    {
        return Stage::SettingUp;
    }
    if (f)
    {
        TimeView view = time_view_of(*s.controller, s.holding);
        if (!s.holding && s.awaiting_running)
        {
            view.paused = false;
            view.running = false;
        }
        view.time_epoch = s.time_epoch;
        f(view);
    }
    return Stage::Attached;
}

std::uint64_t TimeCommands::time_epoch() const
{
    const State& s = *state_;
    const std::lock_guard lock(s.mutex);
    return s.time_epoch;
}

TimeCommands::Stage TimeCommands::inspect_participants(
    const std::function<void(const std::vector<std::pair<std::string, std::string>>& participants)>& f)
{
    State& s = *state_;
    const std::lock_guard lock(s.mutex);
    if (s.detached)
    {
        return Stage::Detached;
    }
    if (s.controller == nullptr)
    {
        return Stage::SettingUp;
    }
    if (f)
    {
        f(simulation_participants_of(*s.controller));
    }
    return Stage::Attached;
}

TimeCommands::Stage TimeCommands::inspect_left_participant(
    const std::function<void(const std::optional<LeftParticipant>& left)>& f)
{
    State& s = *state_;
    const std::lock_guard lock(s.mutex);
    if (s.detached)
    {
        return Stage::Detached;
    }
    if (s.controller == nullptr)
    {
        return Stage::SettingUp;
    }
    if (f)
    {
        f(left_participant_of(*s.controller));
    }
    return Stage::Attached;
}

std::optional<SimTime> TimeCommands::wait_paused(std::chrono::milliseconds timeout)
{
    State& s = *state_;
    State::WaitSignal& signal = *s.wait_signal;
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (true)
    {
        std::uint64_t generation = 0;
        {
            const std::lock_guard wlock(signal.mutex);
            generation = signal.generation;
        }
        {
            const std::lock_guard lock(s.mutex);
            if (s.detached)
            {
                return std::nullopt;
            }
            if (s.holding)
            {
                return SimTime{};
            }
            if (SimulationController* c = s.controller; c != nullptr && !s.awaiting_running)
            {
                // As SimulationController::wait_until_paused(), without waiting under the gate's lock.
                // A lifecycle that has ended will not stand still again: wait for detach() (or the
                // timeout) instead of returning early while !s.detached, so that whoever waits
                // sees the simulation over only once ended_refusal() says how.
                if (!(c->runtime().stop_requested() ||
                      (c->runtime().started() && has_finished(PeerStatus{c->runtime().state()}))))
                {
                    if (const TimeState t = c->time_state(); t.settled_paused())
                    {
                        return t.now;
                    }
                }
            }
        }
        if (std::chrono::steady_clock::now() >= deadline)
        {
            return std::nullopt;
        }
        std::unique_lock wlock(signal.mutex);
        signal.cv.wait_until(wlock, deadline, [&signal, generation] { return signal.generation != generation; });
    }
}

std::optional<Decision> TimeCommands::ended_refusal(std::string_view name) const
{
    const State& s = *state_;
    const std::lock_guard lock(s.mutex);
    if (!s.detached)
    {
        return std::nullopt;
    }
    // The row not-running answers every operation of a control server but a write: a wait for the
    // time, which is no command, gets the refusal of the time commands with its own name.
    return decide(situation_of(s), Entry::ControlServer, Operation::Unknown, name, nullptr);
}

} // namespace vehicle_sil::runner
