// SPDX-License-Identifier: MIT
#include "vehicle_sil/runner/run_controls.hpp"

#include "run_context.hpp"
#include "time_commands_internal.hpp"

#include <algorithm>
#include <exception>
#include <utility>

namespace vehicle_sil::runner {

const char* phase_name(Phase phase)
{
    switch (phase)
    {
    case Phase::Checking: return "checking";
    case Phase::Starting: return "starting";
    case Phase::Waiting: return "waiting";
    case Phase::Running: return "running";
    case Phase::Stopping: return "stopping";
    case Phase::Ended: return "ended";
    }
    return "ended";
}

const char* pacing_name(Pacing pacing)
{
    switch (pacing)
    {
    case Pacing::NotPaced: return "not-paced";
    case Pacing::OnTime: return "on-time";
    case Pacing::Late: return "late";
    }
    return "not-paced";
}

namespace {

/// The answer for an operation that only a control server's client can send, in a run that has
/// no control server.
Allowed no_control_server(const char* what)
{
    Allowed out;
    out.ok = false;
    out.reason = reason::kNoControlServer;
    out.message = std::string("this run has no control server, and only a control server's client can ") + what;
    return out;
}

} // namespace

RunControls::RunControls(StopRequests& stops, bool start_paused, Observers observers, bool scenario,
                         bool allow_scenarios) :
  stops_(stops), time_(start_paused, observers.on_command, scenario, allow_scenarios),
  on_phase_(std::move(observers.on_phase)), on_state_(std::move(observers.on_state)), start_paused_(start_paused),
  scenario_(scenario), allow_scenarios_(allow_scenarios),
  has_command_observer_(static_cast<bool>(observers.on_command))
{
    // Before any other thread has this object.
    detail::TimeCommandsAccess::set_stops(time_, stops_);
    time_.set_on_change([this](const TimeFacts& facts) { tell(facts); });
}

RunControls::RunControls(StopRequests& stops, bool start_paused) :
  RunControls(stops, start_paused, Observers{}, false, false)
{
}

void RunControls::set_phase(Phase phase)
{
    if (phase == Phase::Ended)
    {
        // The one end of every run: the time commands end before the phase is told (the state
        // that says so, then the refusals of what still waited), also when nothing started.
        time_.detach();
    }
    // Constructed before time_.look() so notify_wait_signal() always runs after State::mutex is
    // released, even if an observer throws, whenever awaiting_running clears (true -> false).
    struct NotifyOnExit
    {
        TimeCommands& commands;
        bool notify = false;
        explicit NotifyOnExit(TimeCommands& c) noexcept : commands(c) {}
        ~NotifyOnExit() noexcept
        {
            if (notify)
            {
                detail::TimeCommandsAccess::notify_wait_signal(commands);
            }
        }
        NotifyOnExit(const NotifyOnExit&) = delete;
        NotifyOnExit& operator=(const NotifyOnExit&) = delete;
    } wake{time_};
    // The phase, its event and the state it makes, as one step under TimeCommands' mutex: a
    // command that another thread applies meanwhile is answered before the phase event or after
    // the state, never in between (the state of a phase follows its phase event).
    time_.look([this, phase, &wake](const TimeFacts& facts) {
        phase_.store(phase);
        if (phase == Phase::Waiting)
        {
            static_cast<void>(detail::TimeCommandsAccess::set_awaiting_running_locked(time_, true));
        }
        else if (phase == Phase::Running || phase == Phase::Stopping || phase == Phase::Ended)
        {
            if (detail::TimeCommandsAccess::set_awaiting_running_locked(time_, false))
            {
                wake.notify = true;
            }
        }
        if (phase == Phase::Stopping || phase == Phase::Ended)
        {
            peer_op_intake_open_ = false;
        }
        if (on_phase_)
        {
            on_phase_(phase);
        }
        tell(facts);
    });
}

RunState RunControls::compose(const TimeFacts& facts) const
{
    RunState out;
    out.phase = phase_.load();
    out.paused = facts.standing;
    out.paused_at_ms = facts.standing ? facts.standing_at_ms : std::nullopt;
    out.paused_at_ns = facts.standing ? facts.standing_at_ns : std::nullopt;
    out.time_epoch = facts.time_epoch;
    out.holding = facts.holding;
    out.speed = facts.speed;
    // Something to keep up with: the simulation runs and goes, at a speed that is a number. What
    // the watch saw last is older than these facts otherwise.
    const bool paced = out.phase == Phase::Running && facts.situation.stage == ControlStage::Attached && !facts.standing &&
                       facts.speed && *facts.speed;
    // The watch may have looked when there was nothing to keep up with: on time until it sees
    // otherwise.
    out.pacing = !paced ? Pacing::NotPaced : pacing_.load() == Pacing::Late ? Pacing::Late : Pacing::OnTime;
    out.stop_requests = std::clamp(stops_.count(), stop_level::kNone, stop_level::kForce);
    if (stops_.first() != 0)
    {
        out.stopped_by = stop_name_ ? stop_name_() : std::string("interrupt");
    }
    out.scenario = facts.situation.scenario;
    out.handed_over = facts.situation.handed_over;
    out.scenario_over_at_ms = facts.handed_over_at_ms;
    out.outside = outside_;
    const auto ask = [&facts](Operation o, Entry e) { return runner::allowed(facts.situation, e, o); };
    out.allowed.pause = ask(Operation::Pause, Entry::Stdin);
    out.allowed.resume = ask(Operation::Resume, Entry::Stdin);
    out.allowed.step = ask(Operation::Step, Entry::Stdin);
    out.allowed.run_until = ask(Operation::RunUntil, Entry::Stdin);
    out.allowed.speed = ask(Operation::Speed, Entry::Stdin);
    out.allowed.stop = ask(Operation::Stop, Entry::Stdin);
    // Standard input has no write: as the entry that has it answers, if the run has that entry.
    out.allowed.write =
        control_server_ ? ask(Operation::Write, Entry::ControlServer) : no_control_server("write a variable");
    return out;
}

void RunControls::tell(const TimeFacts& facts)
{
    const int stop_count = stops_.count();
    const bool new_stop = stop_count > notified_stops_;
    if (new_stop)
    {
        notified_stops_ = stop_count;
    }
    struct StopWakeOnExit
    {
        bool fire;
        const std::function<void()>& wake;
        ~StopWakeOnExit() noexcept(false)
        {
            if (!fire || !wake)
            {
                return;
            }
            if (std::uncaught_exceptions() == 0)
            {
                wake();
            }
            else
            {
                try
                {
                    wake();
                }
                catch (...)
                {
                }
            }
        }
    } const stop_wake{new_stop, on_stop_wake_};
    RunState now = compose(facts);
    now.rev = told_.rev;
    if (told_.rev == 0 || now != told_)
    {
        ++now.rev;
        told_ = std::move(now);
        if (on_state_)
        {
            if (told_.paused && told_.paused_at_ns.has_value() && before_paused_state_)
            {
                before_paused_state_();
            }
            on_state_(told_);
        }
    }
}

void RunControls::set_outside(std::vector<RunState::Outside> outside)
{
    time_.look([this, &outside](const TimeFacts& facts) {
        outside_ = std::move(outside);
        tell(facts);
    });
}

void RunControls::set_stop_wake(std::function<void()> wake)
{
    time_.look([this, &wake](const TimeFacts&) { on_stop_wake_ = std::move(wake); });
}

void RunControls::set_before_paused_state(std::function<void()> hook)
{
    time_.look([this, &hook](const TimeFacts&) { before_paused_state_ = std::move(hook); });
}

void RunControls::publish()
{
    struct WakeHoldOnExit
    {
        TimeCommands& time;
        bool wake = false;
        ~WakeHoldOnExit() noexcept
        {
            if (wake)
            {
                time.wake_hold();
            }
        }
    } wake_hold{time_};
    time_.look([this, &wake_hold](const TimeFacts& facts) {
        const int stop_count = stops_.count();
        if (facts.holding && stop_count > notified_hold_stops_)
        {
            notified_hold_stops_ = stop_count;
            wake_hold.wake = true;
        }
        tell(facts);
    });
}

void detail::RunControlsAccess::look_time(RunControls& controls, SimulationController& controller, bool publish_state,
                                          const std::function<void(const TimeState& gate)>& emit_time)
{
    struct WakeHoldOnExit
    {
        TimeCommands& time;
        bool wake = false;
        ~WakeHoldOnExit() noexcept
        {
            if (wake)
            {
                time.wake_hold();
            }
        }
    } wake_hold{controls.time_};
    TimeCommandsAccess::look_with_gate(controls.time_, controller, [&](const TimeState& gate, const TimeFacts& facts) {
        emit_time(gate);
        if (publish_state)
        {
            const int stop_count = controls.stops_.count();
            if (facts.holding && stop_count > controls.notified_hold_stops_)
            {
                controls.notified_hold_stops_ = stop_count;
                wake_hold.wake = true;
            }
            controls.tell(facts);
        }
    });
}

void detail::RunControlsAccess::open_peer_op_intake(RunControls& controls)
{
    controls.time_.look([&controls](const TimeFacts& facts) {
        const Phase p = controls.phase_.load();
        if (!facts.situation.stop_requested &&
            (p == Phase::Waiting || p == Phase::Running) && facts.situation.stage == ControlStage::Attached)
        {
            controls.peer_op_intake_open_ = true;
            controls.peer_op_disabled_reason_.clear();
        }
    });
}

void detail::RunControlsAccess::set_peer_op_disabled_reason(RunControls& controls, std::string reason)
{
    controls.time_.look([&controls, &reason](const TimeFacts&) {
        controls.peer_op_disabled_reason_ = std::move(reason);
    });
}

detail::DroppedPeerOp detail::RunControlsAccess::close_peer_op_intake(RunControls& controls)
{
    detail::DroppedPeerOp dropped;
    controls.time_.look([&controls, &dropped](const TimeFacts&) {
        controls.peer_op_intake_open_ = false;
        if (controls.pending_peer_stop_)
        {
            dropped.stop = std::move(controls.pending_peer_stop_);
            controls.pending_peer_stop_.reset();
            controls.peer_stop_pending_.store(false, std::memory_order_release);
            controls.peer_op_busy_ = false;
            controls.peer_op_busy_atomic_.store(false, std::memory_order_release);
        }
        if (controls.pending_peer_start_)
        {
            dropped.start = std::move(controls.pending_peer_start_);
            controls.pending_peer_start_.reset();
            controls.peer_start_pending_.store(false, std::memory_order_release);
            controls.peer_op_busy_ = false;
            controls.peer_op_busy_atomic_.store(false, std::memory_order_release);
        }
    });
    return dropped;
}

bool detail::RunControlsAccess::has_pending_peer_stop(const RunControls& controls) noexcept
{
    return controls.peer_stop_pending_.load(std::memory_order_acquire);
}

bool detail::RunControlsAccess::has_pending_peer_start(const RunControls& controls) noexcept
{
    return controls.peer_start_pending_.load(std::memory_order_acquire);
}

bool detail::RunControlsAccess::has_pending_peer_op(const RunControls& controls) noexcept
{
    return has_pending_peer_stop(controls) || has_pending_peer_start(controls);
}

std::optional<PeerStopRequest> detail::RunControlsAccess::take_pending_peer_stop(RunControls& controls)
{
    std::optional<PeerStopRequest> taken;
    controls.time_.look([&controls, &taken](const TimeFacts&) {
        if (controls.pending_peer_stop_)
        {
            taken = std::move(controls.pending_peer_stop_);
            controls.pending_peer_stop_.reset();
            controls.peer_stop_pending_.store(false, std::memory_order_release);
        }
    });
    return taken;
}

std::optional<PeerStartRequest> detail::RunControlsAccess::take_pending_peer_start(RunControls& controls)
{
    std::optional<PeerStartRequest> taken;
    controls.time_.look([&controls, &taken](const TimeFacts&) {
        if (controls.pending_peer_start_)
        {
            taken = std::move(controls.pending_peer_start_);
            controls.pending_peer_start_.reset();
            controls.peer_start_pending_.store(false, std::memory_order_release);
        }
    });
    return taken;
}

void detail::RunControlsAccess::finish_peer_op(RunControls& controls)
{
    controls.time_.look([&controls](const TimeFacts&) {
        controls.peer_op_busy_ = false;
        controls.peer_op_busy_atomic_.store(false, std::memory_order_release);
    });
}

void detail::notify_peer_stop_rejected(PeerStopRequest&& req, PeerStopRejection code, std::string detail)
{
    PeerStopDecision decision;
    decision.accepted = false;
    decision.rejection = code;
    decision.participant = std::move(req.participant);
    decision.connection_id = req.connection_id;
    decision.incarnation = std::move(req.incarnation);
    decision.detail = detail;
    std::exception_ptr first_error;
    if (req.on_decision)
    {
        try_notify(first_error, [&] { req.on_decision(decision); });
    }
    if (req.on_complete)
    {
        PeerStopOutcome out;
        out.completion = PeerStopCompletion::Rejected;
        out.decision = std::move(decision);
        out.detail = std::move(detail);
        try_notify(first_error, [&] { req.on_complete(out); });
    }
    if (first_error)
    {
        std::rethrow_exception(first_error);
    }
}

void detail::notify_peer_start_rejected(PeerStartRequest&& req, PeerStartRejection code, std::string detail,
                                        std::vector<config::Finding> findings)
{
    PeerStartDecision decision;
    decision.accepted = false;
    decision.rejection = code;
    decision.participant = std::move(req.participant);
    decision.detail = detail;
    decision.findings = std::move(findings);
    std::exception_ptr first_error;
    if (req.on_decision)
    {
        try_notify(first_error, [&] { req.on_decision(decision); });
    }
    if (req.on_complete)
    {
        PeerStartOutcome out;
        out.completion = PeerStartCompletion::Rejected;
        out.decision = std::move(decision);
        out.detail = std::move(detail);
        try_notify(first_error, [&] { req.on_complete(out); });
    }
    if (first_error)
    {
        std::rethrow_exception(first_error);
    }
}

PeerStopIntake RunControls::request_peer_stop(PeerStopRequest request)
{
    PeerStopIntake intake;

    time_.look([&](const TimeFacts& facts) {
        if (request.participant.empty() || request.connection_id == 0)
        {
            intake.rejection = PeerStopRejection::InvalidRequest;
            intake.detail = "individual stop requires a non-empty participant name and non-zero connection_id";
            return;
        }
        if (facts.situation.stop_requested ||
            phase_.load() != Phase::Running || facts.situation.stage != ControlStage::Attached)
        {
            intake.rejection = PeerStopRejection::NotRunning;
            intake.detail = "the simulation is not running or a global stop has already been requested";
            return;
        }
        if ((facts.situation.scenario && !facts.situation.handed_over) || facts.situation.dynamic_scenario_running)
        {
            intake.rejection = PeerStopRejection::ScenarioRunning;
            intake.detail = "cannot stop an individual participant while a scenario is running";
            return;
        }
        if (!peer_op_intake_open_)
        {
            intake.rejection = PeerStopRejection::UnsupportedRun;
            intake.detail = peer_op_disabled_reason_.empty()
                                ? std::string("this run does not accept individual peer stops")
                                : "this run does not accept individual peer stops: " + peer_op_disabled_reason_;
            return;
        }
        if (peer_op_busy_)
        {
            intake.rejection = PeerStopRejection::Busy;
            intake.detail = "another individual peer operation is already in progress";
            return;
        }
        pending_peer_stop_ = std::move(request);
        peer_op_busy_ = true;
        peer_op_busy_atomic_.store(true, std::memory_order_release);
        peer_stop_pending_.store(true, std::memory_order_release);
        intake.accepted_for_watch = true;
        if (on_stop_wake_)
        {
            on_stop_wake_();
        }
    });

    if (!intake.accepted_for_watch)
    {
        detail::notify_peer_stop_rejected(std::move(request), intake.rejection, intake.detail);
    }
    return intake;
}

PeerStartIntake RunControls::check_peer_start(const TimeFacts& facts) const
{
    if (facts.situation.stop_requested ||
        phase_.load() != Phase::Running || facts.situation.stage != ControlStage::Attached)
    {
        return {false, PeerStartRejection::NotRunning,
                "the simulation is not running or a global stop has already been requested"};
    }
    if ((facts.situation.scenario && !facts.situation.handed_over) || facts.situation.dynamic_scenario_running)
    {
        return {false, PeerStartRejection::ScenarioRunning,
                "cannot start an individual participant while a scenario is running"};
    }
    if (!peer_op_intake_open_)
    {
        return {false, PeerStartRejection::UnsupportedRun,
                peer_op_disabled_reason_.empty()
                    ? std::string("this run does not accept mid-run individual peer starts")
                    : "this run does not accept mid-run individual peer starts: " + peer_op_disabled_reason_};
    }
    if (peer_op_busy_)
    {
        return {false, PeerStartRejection::Busy, "another individual peer operation is already in progress"};
    }
    return {};
}

bool RunControls::peer_start_available()
{
    bool available = false;
    time_.look([&](const TimeFacts& facts) {
        const auto rejection = check_peer_start(facts).rejection;
        available = rejection == PeerStartRejection::None || rejection == PeerStartRejection::Busy;
    });
    return available;
}

PeerStartIntake RunControls::request_peer_start(PeerStartRequest request)
{
    PeerStartIntake intake;

    time_.look([&](const TimeFacts& facts) {
        if (request.participant.empty())
        {
            intake.rejection = PeerStartRejection::InvalidRequest;
            intake.detail = "individual start requires a non-empty participant name";
            return;
        }
        intake = check_peer_start(facts);
        if (intake.rejection != PeerStartRejection::None)
        {
            return;
        }
        pending_peer_start_ = std::move(request);
        peer_op_busy_ = true;
        peer_op_busy_atomic_.store(true, std::memory_order_release);
        peer_start_pending_.store(true, std::memory_order_release);
        intake.accepted_for_watch = true;
        if (on_stop_wake_)
        {
            on_stop_wake_();
        }
    });

    if (!intake.accepted_for_watch)
    {
        detail::notify_peer_start_rejected(std::move(request), intake.rejection, intake.detail);
    }
    return intake;
}

RunState RunControls::state()
{
    RunState out;
    time_.look([this, &out](const TimeFacts& facts) {
        out = compose(facts);
        out.rev = told_.rev;
    });
    return out;
}

void RunControls::set_dynamic_scenario_handler(DynamicScenarioHandler handler)
{
    const std::lock_guard lock(dynamic_mutex_);
    dynamic_handler_ = std::move(handler);
}

void RunControls::enter_running_with_dynamic_scenario(DynamicScenarioHandler handler,
                                                      const std::function<void()>& on_running)
{
    const std::lock_guard lock(dynamic_mutex_);
    dynamic_handler_ = std::move(handler);
    set_phase(Phase::Running);
    if (on_running)
    {
        on_running();
    }
}

void RunControls::clear_dynamic_scenario_handler()
{
    const std::lock_guard lock(dynamic_mutex_);
    dynamic_handler_.reset();
}

Command RunControls::submit_dynamic_scenario(const DynamicScenarioRequest& request, std::string_view source)
{
    const auto refuse = [this, &request, source](const char* code, std::string message) {
        Command out = Command::refused(code, std::move(message), "run_scenario", request.command_id);
        detail::TimeCommandsAccess::record_refused_command(time_, out, source);
        return out;
    };

    const std::lock_guard lock(dynamic_mutex_);
    if (!entry_of(source))
    {
        return refuse(reason::kUnknownSource,
                      "the command came from '" + std::string(source) +
                          "', which is no entry of a run's commands (stdin, control_server, api): it is refused");
    }
    if (!allow_scenarios_)
    {
        return refuse(reason::kScenariosNotAllowed,
                      "this run does not allow dynamic scenarios: start the run with allow_scenarios: true "
                      "(or --allow-scenarios)");
    }
    const detail::DynamicStateSnapshot snap = detail::TimeCommandsAccess::inspect_for_dynamic(time_);
    if (snap.detached || snap.stop_requested)
    {
        return refuse(
            reason::kNotRunning,
            snap.detached
                ? "the simulation is not running" +
                      (snap.end.empty() ? std::string(" (it is over, or it did not start):")
                                        : ": " + snap.end + ";") +
                      " run_scenario works while the simulation is running"
                : std::string("the simulation is stopping: run_scenario is refused once a stop has been requested"));
    }
    if (!dynamic_handler_)
    {
        if (snap.holding)
        {
            return refuse(reason::kNotSetUp,
                          "the simulation is held before its first step (--start-paused): resume it first so the "
                          "dynamic scenario can advance (a step leaves step-0 hold but keeps the simulation paused)");
        }
        return refuse(reason::kNotSetUp,
                      "the simulation is not running yet: wait for phase 'running' before sending run_scenario");
    }
    if (dynamic_scenario_active_)
    {
        return refuse(reason::kScenarioBusy,
                      "another dynamic scenario is already running: wait for scenario_result before sending another "
                      "run_scenario");
    }
    bool peer_busy = false;
    time_.look([&](const TimeFacts&) { peer_busy = peer_op_busy_; });
    if (peer_busy)
    {
        return refuse(reason::kScenarioBusy,
                      "an individual participant start/stop operation is currently in progress: wait for it to "
                      "finish before sending run_scenario");
    }
    const bool has_scenario = !request.scenario.empty();
    const bool has_yaml = !request.yaml.empty();
    if (has_scenario == has_yaml)
    {
        return refuse(reason::kInvalidArgument,
                      has_scenario ? "run_scenario accepts either 'scenario' or 'yaml', not both"
                                   : "run_scenario requires either 'scenario' (file path) or 'yaml' (inline YAML)");
    }
    PreparedDynamicScenario prepared;
    if (!dynamic_handler_->prepare)
    {
        prepared.error = "dynamic scenario preparation is not configured for this run";
    }
    else
    {
        try
        {
            prepared = dynamic_handler_->prepare(request, snap.step_ms, snap.current_sim_ms);
        }
        catch (const std::exception& e)
        {
            prepared.error = e.what();
        }
    }
    if (!prepared.error.empty() || !prepared.check || !prepared.check->scenario)
    {
        Command out = Command::refused(
            reason::kScenarioCheckFailed,
            prepared.error.empty() ? std::string("the dynamic scenario check failed") : std::move(prepared.error),
            "run_scenario", request.command_id);
        out.findings = std::move(prepared.findings);
        out.findings_file = std::move(prepared.findings_file);
        detail::TimeCommandsAccess::record_refused_command(time_, out, source);
        return out;
    }

    const std::uint64_t scenario_id = next_scenario_id_ + 1;
    Command accepted = Command::make("run_scenario", request.command_id);
    accepted.accepted = true;
    Command refused;
    const bool began = detail::TimeCommandsAccess::begin_dynamic_scenario(
        time_, accepted, source,
        [&] {
            if (dynamic_handler_->on_start)
            {
                dynamic_handler_->on_start(scenario_id, request.command_id, *prepared.check, prepared.findings);
            }
        },
        refused, [this] { return peer_op_busy_; });
    if (!began)
    {
        return refused;
    }
    next_scenario_id_ = scenario_id;
    dynamic_scenario_active_ = true;
    if (dynamic_handler_->enqueue)
    {
        dynamic_handler_->enqueue(scenario_id, std::move(*prepared.check));
    }
    return accepted;
}

void RunControls::complete_dynamic_scenario(const std::function<void()>& emit_result)
{
    const std::lock_guard lock(dynamic_mutex_);
    detail::TimeCommandsAccess::end_dynamic_scenario(time_, emit_result);
    dynamic_scenario_active_ = false;
}

} // namespace vehicle_sil::runner
