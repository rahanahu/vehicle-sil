// SPDX-License-Identifier: MIT
#include "run_watch.hpp"

#include "time_commands_internal.hpp"
#include "vehicle_sil/runner/detail/run_words.hpp"

#include "vehicle_sil/core/simulation_watch.hpp"

#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <iterator>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::runner::detail {

namespace {

namespace orch = SilKit::Services::Orchestration;

/// How a simulation that --timeout-ms ended ended, for the refusals of the time commands.
std::string timeout_clause(std::int64_t timeout_ms)
{
    return "it was aborted because it did not end within --timeout-ms (" + std::to_string(timeout_ms) + " ms)";
}

} // namespace

std::optional<ScenarioWatchWait::State> wait_scenario_watch(const ScenarioWatchWait& wait,
                                                           std::chrono::milliseconds timeout)
{
    const auto deadline = wait.now() + timeout;
    if (auto ended = wait.controller(std::chrono::milliseconds(0)))
    {
        return ended;
    }
    if (wait.scenario(timeout) && wait.stopping())
    {
        const auto remaining = deadline - wait.now();
        if (remaining > std::chrono::steady_clock::duration::zero())
        {
            return wait.controller(std::chrono::ceil<std::chrono::milliseconds>(remaining));
        }
    }
    return wait.controller(std::chrono::milliseconds(0));
}

std::string failure_clause(const OutcomeEnd& end, const std::vector<ParticipantRun>& participants,
                           const std::vector<RunOutside>& outside)
{
    std::string out = "it was aborted because participant '" + end.failed_participant + "' failed";
    const auto run = std::find_if(participants.begin(), participants.end(),
                                  [&end](const ParticipantRun& p) { return p.name == end.failed_participant; });
    if (run != participants.end() && stops_run(*run))
    {
        // A bridge that the run stopped itself, as the findings outside-device-shared and
        // connect-lost say it (run_assess.cpp): the bridge did not fail, its network did.
        const auto o = std::find_if(outside.begin(), outside.end(),
                                    [&run](const RunOutside& n) { return n.network == run->for_network; });
        if (o != outside.end() && o->link.shared_stop != OutsideLink::SharedStop::None)
        {
            return "it was aborted because the device of network '" + o->network + "' (" + o->target +
                   ") was also used by a vehicle-sil bridge that is not part of this run, and --strict does not keep a "
                   "run on a shared device";
        }
        if (o != outside.end() && !o->link.lost.empty())
        {
            return "it was aborted because the connection of network '" + o->network + "' to the real bus (" +
                   o->target + ") was lost: " + run->name + " reported " + o->link.lost;
        }
    }
    // As the finding participant-failed says it (run_assess.cpp): unconfirmed reaping reason
    // first when reaping failed, else the exit if it is known.
    if (run != participants.end() && run->reap_unconfirmed && !end.failure_reason.empty())
    {
        return out + ": " + end.failure_reason;
    }
    if (run != participants.end() && run->exit && ended_by_itself(*run))
    {
        return out + ": its process " + exit_text(*run->exit);
    }
    if (!end.failure_reason.empty())
    {
        return out + ": it " + end.failure_reason;
    }
    return out;
}

std::string start_failure_clause(const RunOutcome& outcome)
{
    const OutcomeEnd& end = outcome.end;
    const OutcomeStart& start = outcome.start;
    if (!start.before_start_error.empty())
    {
        return before_start_clause(start.before_start_error);
    }
    if (!end.failed_participant.empty())
    {
        std::string out = "it did not start because participant '" + end.failed_participant + "' failed";
        const auto run = std::find_if(outcome.participants.begin(), outcome.participants.end(),
                                      [&end](const ParticipantRun& p) { return p.name == end.failed_participant; });
        if (run != outcome.participants.end() && run->exit && ended_by_itself(*run))
        {
            out += ": its process " + exit_text(*run->exit);
        }
        return out;
    }
    if (!end.interrupted_by.empty())
    {
        return "it was " + end.stop_text() + " before it started";
    }
    if (start.timed_out_before_start)
    {
        return "it did not start within --timeout-ms" +
               (end.timeout_ms ? " (" + std::to_string(*end.timeout_ms) + " ms)" : std::string{}) +
               (start.timed_out_waiting_for.empty() ? std::string{} : ": " + start.timed_out_waiting_for);
    }
    if (start.timed_out)
    {
        return "it did not start: the required participants did not all join within " + std::to_string(start.timeout_ms) +
               " ms";
    }
    if (!start.error.empty())
    {
        return "it did not start: " + start.error;
    }
    return {};
}

std::string StandStill::look(std::int64_t now_ms, bool paused, std::optional<std::chrono::nanoseconds> overdue,
                             std::chrono::steady_clock::time_point wall)
{
    const auto stood_ms = [&](std::chrono::steady_clock::duration d) {
        return std::chrono::duration_cast<std::chrono::milliseconds>(d).count();
    };
    if (over_)
    {
        return {};
    }
    if (paused || now_ms != last_ms_)
    {
        std::string line;
        if (said_ > 0 && !paused)
        {
            line = "virtual time advances again: it stood still for " + std::to_string(stood_ms(wall - since_) / 1000) +
                   " s at t=" + std::to_string(last_ms_) + " ms";
        }
        last_ms_ = now_ms;
        since_ = wall;
        said_ = 0;
        return line;
    }
    const std::int64_t stood = overdue ? stood_ms(*overdue) : stood_ms(wall - since_);
    const std::size_t before = said_;
    while (said_ < std::size(kSayAfterMs) && stood >= kSayAfterMs[said_])
    {
        ++said_;
    }
    if (said_ == before)
    {
        return {};
    }
    return "virtual time has not advanced for " + std::to_string(stood / 1000) + " s (at t=" + std::to_string(now_ms) +
           " ms, not paused): a participant may have lost its network connection (on another computer), stand still "
           "in a debugger, or hang in a step; the run waits on (a run with --timeout-ms ends when that has passed)";
}

std::string StandStill::stopping(std::int64_t now_ms, std::chrono::steady_clock::time_point wall)
{
    std::string line;
    if (!over_ && said_ > 0 && now_ms != last_ms_)
    {
        line = look(now_ms, false, std::nullopt, wall);
    }
    over_ = true; // says no more
    return line;
}

void RunWatch::emit_live_can_taken(const RunCanRecorder::Taken& taken)
{
    const auto& can_networks = can_recorder_.can_networks();
    if (taken.has_drops())
    {
        std::vector<std::pair<std::string, std::uint64_t>> queue_dropped;
        std::vector<std::pair<std::string, std::uint64_t>> untimed_dropped;
        for (std::size_t i = 0; i < taken.queue_dropped.size() && i < can_networks.size(); ++i)
        {
            if (taken.queue_dropped[i] > 0)
            {
                queue_dropped.emplace_back(can_networks[i], taken.queue_dropped[i]);
            }
        }
        for (std::size_t i = 0; i < taken.untimed_dropped.size() && i < can_networks.size(); ++i)
        {
            if (taken.untimed_dropped[i] > 0)
            {
                untimed_dropped.emplace_back(can_networks[i], taken.untimed_dropped[i]);
            }
        }
        if (!queue_dropped.empty() || !untimed_dropped.empty())
        {
            out_.event([&](RunEvents& e) { e.can_dropped(queue_dropped, untimed_dropped); });
        }
    }
    const std::span<const CapturedCanFrame> all(taken.frames);
    for (std::size_t offset = 0; offset < all.size(); offset += RunCanRecorder::kDefaultLiveBatchFrames)
    {
        const std::size_t count = std::min(RunCanRecorder::kDefaultLiveBatchFrames, all.size() - offset);
        const auto batch = all.subspan(offset, count);
        out_.event([&](RunEvents& e) { e.can_batch(can_networks, batch); });
    }
}

void RunWatch::drain_live_can()
{
    const std::lock_guard lock(live_can_drain_mutex_);
    if (!ctx_.plan.live_can || !can_recorder_.live_recording())
    {
        return;
    }
    constexpr std::size_t kMaxBatchesPerPoll =
        RunCanRecorder::kLiveRingCapacity / RunCanRecorder::kDefaultLiveBatchFrames;
    for (std::size_t batch = 0; batch < kMaxBatchesPerPoll; ++batch)
    {
        const RunCanRecorder::Taken taken =
            can_recorder_.take_live(RunCanRecorder::kDefaultLiveBatchFrames);
        if (taken.empty())
        {
            break;
        }
        emit_live_can_taken(taken);
        if (taken.frames.size() < RunCanRecorder::kDefaultLiveBatchFrames)
        {
            break;
        }
    }
}

void RunWatch::finish_live_can()
{
    const std::lock_guard lock(live_can_drain_mutex_);
    if (!ctx_.plan.live_can || !can_recorder_.live_recording())
    {
        return;
    }
    const RunCanRecorder::Taken remaining = can_recorder_.take_live_and_end();
    emit_live_can_taken(remaining);
    out_.event([this](RunEvents& e) { e.can_status("ended", can_recorder_.can_networks()); });
}

void RunWatch::note_timing(SimulationController& controller)
{
    const TimeState s = controller.time_state();
    config::RunTiming& t = outcome_.timing;
    t.speed = s.speed;
    t.sim_ms = sim_ms(controller, s);
    t.paused_ms = std::chrono::duration_cast<std::chrono::milliseconds>(s.paused_for).count();
    t.wall_ms = std::chrono::duration_cast<std::chrono::milliseconds>(s.running_for).count() + t.paused_ms;
    t.paced_steps = s.paced_steps;
    t.late_steps = s.late_steps;
    t.max_late_ms = ceil_ms(s.max_lateness);
    t.slipped_ms = ceil_ms(s.slipped);
    t.late_ms = ceil_ms(s.current_lateness);
}

void RunWatch::close_peer_ops(std::exception_ptr& error)
{
    auto dropped = RunControlsAccess::close_peer_op_intake(ctx_.controls);
    auto dropped_private = scenario_.close_action_intake();
    auto handed = participants_.hand_over_active_peer_op(hub_);
    if ((handed.stop || handed.start) && std::exchange(active_peer_op_external_, false))
    {
        RunControlsAccess::finish_peer_op(ctx_.controls);
    }
    if (dropped.stop)
    {
        try_notify(error, [&] {
            notify_peer_stop_rejected(std::move(*dropped.stop), PeerStopRejection::NotRunning,
                                      "the simulation is stopping or has ended");
        });
    }
    if (dropped.start)
    {
        try_notify(error, [&] {
            notify_peer_start_rejected(std::move(*dropped.start), PeerStartRejection::NotRunning,
                                       "the simulation is stopping or has ended");
        });
    }
    if (dropped_private.stop)
    {
        try_notify(error, [&] {
            notify_peer_stop_rejected(std::move(*dropped_private.stop), PeerStopRejection::NotRunning,
                                      "the simulation is stopping or has ended");
        });
    }
    if (dropped_private.start)
    {
        try_notify(error, [&] {
            notify_peer_start_rejected(std::move(*dropped_private.start), PeerStartRejection::NotRunning,
                                       "the simulation is stopping or has ended");
        });
    }
    if (handed.stop && handed.stop->second)
    {
        try_notify(error, [&] { handed.stop->second(handed.stop->first); });
    }
    if (handed.start && handed.start->second)
    {
        try_notify(error, [&] { handed.start->second(handed.start->first); });
    }
}

void RunWatch::complete_peer_start(const RunParticipants::ActiveStartStep& step, SimulationController& controller)
{
    const PeerStartOutcome& result = *step.completed_outcome;
    const ParticipantRun& run = outcome_.participants[step.slot];
    std::exception_ptr error;
    if (result.reap_unconfirmed)
    {
        if (outcome_.end.failed_participant.empty())
        {
            outcome_.end.failed_participant = run.name;
            outcome_.end.failure_reason = result.detail;
        }
        try_notify(error, [&] {
            ctx_.commands.detach(failure_clause(outcome_.end, outcome_.participants, outcome_.outside));
        });
    }
    if (std::exchange(active_peer_op_external_, false))
    {
        RunControlsAccess::finish_peer_op(ctx_.controls);
    }

    if (result.completion == PeerStartCompletion::Started)
    {
        const SimTime confirmed = controller.runtime().now();
        if (ctx_.scenario != nullptr)
        {
            try_notify(error, [&] {
                out_.say("scenario confirmed start " + run.name + " ns=" + std::to_string(to_ns(confirmed)));
            });
        }
        if (ctx_.plan.record_events)
        {
            try_notify(error, [&] {
                samples_.record_ecu_event(run.name, {confirmed, control::EventLevel::Info,
                                                     "Runner: ECU start confirmed"});
            });
        }
        try_notify(error, [&] {
            out_.event([&run](RunEvents& e) {
                e.control_link(run.name, control_link_name(run.control),
                               std::optional<std::size_t>(run.control_variables), std::nullopt);
            });
        });
        try_notify(error, [&] { notes_.note_joined(controller, outcome_); });
    }
    else if (result.completion == PeerStartCompletion::Failed)
    {
        out_.take_reader_error(error);
        try_notify(error, [&] { out_.say(run.name + " mid-run start failed: " + result.detail); });
    }
    if (step.on_complete)
    {
        try_notify(error, [&] { step.on_complete(result); });
    }
    if (error)
    {
        std::rethrow_exception(error);
    }
}

bool RunWatch::complete_peer_stop(const RunParticipants::ActiveStopStep& step, SimulationController& controller)
{
    const PeerStopOutcome& result = *step.completed_outcome;
    const ParticipantRun& run = outcome_.participants[step.slot];
    std::exception_ptr error;
    bool detached_for_no_virtual_ecus = false;
    const SimTime confirmed = controller.runtime().now();
    if (ctx_.scenario != nullptr && result.completion == PeerStopCompletion::Stopped)
    {
        try_notify(error, [&] {
            out_.say("scenario confirmed stop " + run.name + " ns=" + std::to_string(to_ns(confirmed)));
        });
    }
    if (result.completion == PeerStopCompletion::Failed)
    {
        if (outcome_.end.failed_participant.empty())
        {
            outcome_.end.failed_participant = run.name;
            outcome_.end.failure_reason = result.detail;
        }
        try_notify(error, [&] {
            ctx_.commands.detach(failure_clause(outcome_.end, outcome_.participants, outcome_.outside));
        });
    }
    else if ((result.completion == PeerStopCompletion::Stopped ||
              result.completion == PeerStopCompletion::ForcedStop) &&
             ctx_.scenario == nullptr && !participants_.has_other_live_virtual_ecu(step.slot) &&
             ctx_.check.time_lock.locked)
    {
        detached_for_no_virtual_ecus =
            TimeCommandsAccess::try_detach_for_no_virtual_ecus(ctx_.commands, error);
    }
    if (std::exchange(active_peer_op_external_, false))
    {
        RunControlsAccess::finish_peer_stop(ctx_.controls);
    }

    // Publish only committed results. A failed observer cannot change a completion to HandedOver.
    if (ctx_.plan.record_events && (result.completion == PeerStopCompletion::Stopped ||
                                    result.completion == PeerStopCompletion::ForcedStop))
    {
        try_notify(error, [&] {
            const bool forced = result.completion == PeerStopCompletion::ForcedStop;
            samples_.record_ecu_event(run.name, {confirmed,
                                                forced ? control::EventLevel::Warning : control::EventLevel::Info,
                                                forced ? "Runner: forced ECU stop confirmed" : "Runner: ECU stop confirmed"});
        });
    }
    if (run.exit)
    {
        participants_.emit_child_exit(run, error);
    }
    else if (result.completion == PeerStopCompletion::ForcedStop)
    {
        out_.take_reader_error(error);
        try_notify(error, [&] { out_.say(run.name + " was ended by force (did not respond to individual stop)"); });
        try_notify(error, [&] { out_.event([&](RunEvents& e) { e.participant(run.name, ParticipantState::Killed); }); });
        try_notify(error, [&] { notes_.publish_findings(outcome_, false); });
    }
    else if (step.force_error)
    {
        try_notify(error, [&] {
            out_.say("cannot force-stop " + run.name + " (os error " + std::to_string(*step.force_error) + ")");
        });
    }
    if ((result.completion == PeerStopCompletion::Stopped ||
         result.completion == PeerStopCompletion::ForcedStop) &&
        !participants_.has_post_start_virtual_ecu() && !ctx_.check.time_lock.locked)
    {
        try_notify(error, [&] {
            static_cast<void>(TimeCommandsAccess::pause_for_zero_ecus(ctx_.commands, controller));
        });
    }
    if (step.on_complete)
    {
        try_notify(error, [&] { step.on_complete(result); });
    }
    if (error)
    {
        std::rethrow_exception(error);
    }
    return detached_for_no_virtual_ecus;
}

RunWatch::Watched RunWatch::watch(SimulationController& controller, control_silkit::HubTransport* transport)
{
    WatchOptions watch;
    watch.poll = ctx_.plan.poll;
    if (ctx_.plan.autonomous_batch_start)
    {
        // In autonomous batch-start mode, a required participant leaving SIL Kit never stops the
        // controller; treat any departure while Running as immediate failure (no 5 s coordinated grace).
        watch.leave_grace = std::chrono::milliseconds(0);
    }
    // A scenario that is over stops the simulation in order, as an interrupt does (which
    // comes first if both are there).
    // A required participant that has failed comes before the scenario, whichever is seen
    // first: a write to an ECU that has just gone fails its step, and the cause is the ECU.
    bool forScenario = false;
    bool forOptionalExit = false;
    bool detachedForNoVirtualEcus = false;
    bool processFailed = false;
    bool leftSimulationFailure = false;
    bool initialCheck = true;
    std::uint64_t seenGateWake = 0;
    // Core has already checked the obligation and Running at the observation
    // point. Preserve a positive result even when the wait predicate sees it
    // first and stop_at wins before the watch gets another turn.
    const auto record_left_failure = [&](const LeftParticipant& left) {
        if (outcome_.end.failed_participant.empty())
        {
            FailureCheck immediate(std::chrono::milliseconds(0));
            outcome_.end.failed_participant = left.name;
            outcome_.end.failure_reason = immediate.check(left, std::chrono::steady_clock::now())->reason;
            leftSimulationFailure = true;
        }
        processFailed = true;
    };
    const auto record_failed_peer = [&](const std::string& name) {
        const auto state = controller.runtime().peer_status(name).state;
        record_left_failure({name, state ? orch::to_string(*state) : std::string("unknown"),
                             state == orch::ParticipantState::Error});
    };
    const auto observe_left = [&] {
        auto left = FailureCheck::left_participant(controller);
        if (left && ctx_.plan.autonomous_batch_start)
        {
            record_left_failure(*left);
        }
        return left;
    };
    std::exception_ptr watch_exception;
    const auto departure_detail = [this] {
        const auto it = std::find_if(outcome_.participants.begin(), outcome_.participants.end(),
                                     [this](const ParticipantRun& p) {
                                         return p.name == outcome_.end.failed_participant;
                                     });
        const std::string prefix =
            (it == outcome_.participants.end() || it->required) ? "required participant '" : "participant '";
        return prefix + outcome_.end.failed_participant + "' already left the simulation";
    };
    const auto reject_after_departure = [&] {
        if (auto req = RunControlsAccess::take_pending_peer_stop(ctx_.controls))
        {
            RunControlsAccess::finish_peer_op(ctx_.controls);
            notify_peer_stop_rejected(std::move(*req), PeerStopRejection::PrecedingFault, departure_detail());
        }
        if (auto req = RunControlsAccess::take_pending_peer_start(ctx_.controls))
        {
            RunControlsAccess::finish_peer_op(ctx_.controls);
            notify_peer_start_rejected(std::move(*req), PeerStartRejection::PrecedingFault, departure_detail());
        }
    };
    // F can win before Shutdown is visible to wait_until_finished(). A later operator
    // Stop neither interrupts that end nor keeps waking the watch while it shuts down.
    const auto interrupt_pending = [this, &controller] {
        if (!ctx_.stop_requested())
        {
            return false;
        }
        const bool is_operator =
            ctx_.controls.stops().first() != 0
                ? stop_kind(ctx_.controls.stops().first()) == StopKind::Operator
                : TimeCommandsAccess::stop_requested(ctx_.commands);
        // The count can become visible here before the command thread reaches the same claim.
        return !ctx_.plan.autonomous_batch_start || !is_operator ||
               TimeCommandsAccess::cancel_stop_sync(controller);
    };
    watch.interrupted = [this, &forScenario, &forOptionalExit, &detachedForNoVirtualEcus, &processFailed,
                         &watch, &observe_left, &interrupt_pending, &watch_exception] {
        if (detachedForNoVirtualEcus)
        {
            if (processFailed || watch.failed() || observe_left())
            {
                return false;
            }
            forOptionalExit = true;
            return true;
        }
        if (interrupt_pending())
        {
            if (ctx_.plan.autonomous_batch_start && (watch.failed() || observe_left()))
            {
                return false; // do not erase a required participant failure observed just before Stop
            }
            if (start_.hold_timed_out() && watch.deadline &&
                (watch.clock ? watch.clock() : std::chrono::steady_clock::now()) >= *watch.deadline)
            {
                return false; // preserve --timeout-ms expiry that already ended the pre-start hold
            }
            if (scenario_.refused())
            {
                if (watch.failed() || observe_left())
                {
                    return false;
                }
                forScenario = true;
            }
            return true;
        }
        if (scenario_.over())
        {
            if (watch.failed() || observe_left())
            {
                return false; // the checks after this one decide a failure
            }
            forScenario = true;
            return true;
        }
        if (ctx_.plan.autonomous_batch_start && participants_.should_close_for_optional_exit() &&
            ctx_.scenario == nullptr && !TimeCommandsAccess::dynamic_scenario_running(ctx_.commands))
        {
            if (watch.failed() || observe_left())
            {
                return false;
            }
            if (TimeCommandsAccess::try_detach_for_no_virtual_ecus(ctx_.commands, watch_exception))
            {
                forOptionalExit = true;
                return true;
            }
            if (interrupt_pending())
            {
                return true;
            }
        }
        return false;
    };
    const auto controller_running = [&controller] {
        return !controller.runtime().stop_requested() &&
               controller.runtime().state() == orch::ParticipantState::Running;
    };
    const auto global_stop_claimed = [this] {
        return ctx_.controls.stops().requested() || TimeCommandsAccess::stop_requested(ctx_.commands);
    };
    // Both the regular scan and the last poll before acceptance use the same observation
    // point. Re-read the controller *after* polling (stop_at may have won), but before
    // publishing an exit: a slow or throwing observer cannot erase a known failure.
    const auto note_exit = [&](const ParticipantRun& run, std::exception_ptr& error,
                               std::optional<PeerStopRequest> request = {}, bool release_external_op = true) {
        const bool running = controller_running();
        bool fault_from_left_peer = false;
        std::optional<PeerStartRequest> start_request{};
        if (running && (stops_run(run) || (run.required && (ctx_.plan.autonomous_batch_start || failed_exit(run)))))
        {
            if (outcome_.end.failed_participant.empty())
            {
                outcome_.end.failed_participant = run.name;
            }
            processFailed = true;
            if (!request)
            {
                request = RunControlsAccess::take_pending_peer_stop(ctx_.controls);
            }
            if (!request)
            {
                start_request = RunControlsAccess::take_pending_peer_start(ctx_.controls);
            }
        }
        else if (running && ctx_.plan.autonomous_batch_start && !run.required && !stops_run(run))
        {
            const auto idx = static_cast<std::size_t>(&run - outcome_.participants.data());
            participants_.begin_optional_reap(idx, now_() + std::chrono::milliseconds(ctx_.plan.stop_timeout_ms));
            if (!processFailed && observe_left())
            {
                fault_from_left_peer = true;
                if (!request)
                {
                    request = RunControlsAccess::take_pending_peer_stop(ctx_.controls);
                }
                if (!request)
                {
                    start_request = RunControlsAccess::take_pending_peer_start(ctx_.controls);
                }
            }
        }
        if ((request && release_external_op) || start_request)
        {
            RunControlsAccess::finish_peer_op(ctx_.controls);
        }
        participants_.emit_child_exit(run, error);
        if (request)
        {
            try_notify(error, [&] {
                if (!running)
                {
                    notify_peer_stop_rejected(std::move(*request), PeerStopRejection::NotRunning,
                                              "global stop or run end arrived before individual stop acceptance");
                }
                else if (fault_from_left_peer)
                {
                    notify_peer_stop_rejected(std::move(*request), PeerStopRejection::PrecedingFault,
                                              departure_detail());
                }
                else
                {
                    const auto reason = processFailed ? PeerStopRejection::PrecedingFault
                                                      : PeerStopRejection::TargetNotRunning;
                    notify_peer_stop_rejected(std::move(*request), reason,
                                              "participant '" + run.name + "' already " + exit_text(*run.exit));
                }
            });
        }
        if (start_request)
        {
            try_notify(error, [&] {
                if (!running)
                {
                    notify_peer_start_rejected(std::move(*start_request), PeerStartRejection::NotRunning,
                                               "global stop or run end arrived before mid-run start acceptance");
                }
                else if (fault_from_left_peer)
                {
                    notify_peer_start_rejected(std::move(*start_request), PeerStartRejection::PrecedingFault,
                                               departure_detail());
                }
                else
                {
                    notify_peer_start_rejected(std::move(*start_request), PeerStartRejection::PrecedingFault,
                                               "participant '" + run.name + "' already " + exit_text(*run.exit));
                }
            });
        }
    };
    // Complete a pass even when an optional peer's notification failed. Already
    // observed exits and the active stop are excluded by poll_child_exit_now().
    const auto scan_children = [&](std::exception_ptr& error) {
        for (std::size_t i = 0; i < outcome_.participants.size() && !processFailed; ++i)
        {
            if (participants_.poll_child_exit_now(i))
            {
                note_exit(outcome_.participants[i], error);
            }
        }
    };
    const auto check_failures = [&] {
        if (processFailed)
        {
            if (leftSimulationFailure)
            {
                reject_after_departure();
            }
            return true; // seen in this round already
        }
        // Sample gate_wake_seq before note_time() so any gate stop during or after note_time()
        // wakes the next wait cycle immediately without lost wakeups.
        seenGateWake = TimeCommandsAccess::gate_wake_seq(ctx_.commands);
        // The events of what changed (here: the one look per poll the watch gives).
        // Drain live CAN before note_time() so CAN frames from steps < T_ns precede the
        // settled paused state event at T_ns.
        notes_.note_joined(controller, outcome_);
        drain_live_can();
        notes_.note_time(controller, TimeNote::Poll);
        const auto now = now_();
        out_.poll_output(now);
        recorder_.drain();
        const TimeState time = controller.time_state();
        // A required participant whose process failed, or a bridge of --connect whose process
        // ended, fails the run at once; a required one that exited
        // with 0 may have stopped the simulation (the controller sees that a moment later).
        // Once the simulation stops (stop_requested() or leaving Running), participants leave on
        // purpose: their exit codes are judged after it. Read after recorder_.drain() so a normal
        // stop_at_ms transition during drain/events is not judged under stale running == true.
        // (The time gate stands still in Running: a process that ends while the simulation is
        // paused fails the run as well.)
        const auto step_active_stop_while_stopping = [&](std::chrono::steady_clock::time_point wall_now) {
            if (ctx_.plan.autonomous_batch_start && hub_ != nullptr &&
                participants_.has_active_peer_stop() && !interrupt_pending() &&
                !controller.wait_until_finished(std::chrono::milliseconds(0)).has_value())
            {
                auto step = participants_.step_active_peer_stop(controller, *hub_, wall_now);
                if (step.completed_outcome)
                {
                    processFailed = step.completed_outcome->completion == PeerStopCompletion::Failed;
                    if (complete_peer_stop(step, controller))
                    {
                        detachedForNoVirtualEcus = true;
                    }
                    return processFailed;
                }
            }
            return false;
        };
        if (!controller_running())
        {
            // It moved again just before it stopped (a simulation that ends soon after).
            if (const std::string line = stand_still_.stopping(sim_ms(controller, time), now);
                !line.empty())
            {
                out_.say(line);
            }
            // While SIL Kit waits for all connected participants to reply during stop/shutdown,
            // an accepted individual stop whose target stopped responding still has to be reaped
            // at its deadline so its open socket cannot block shutdown indefinitely.
            return step_active_stop_while_stopping(now);
        }
        if (const std::string line = stand_still_.look(
                sim_ms(controller, time), time.paused,
                time.speed ? std::optional<std::chrono::nanoseconds>(time.current_lateness) : std::nullopt, now);
            !line.empty())
        {
            out_.say(line);
        }
        // A link or a bus that stays down is as good as a bridge that ended: the run is not connected.
        if (const auto lost = out_.outside_lost(now))
        {
            const ParticipantRun& run = outcome_.participants[lost->first];
            for (RunOutside& o : outcome_.outside)
            {
                if (o.network == run.for_network)
                {
                    o.link.lost = lost->second;
                }
            }
            outcome_.end.failed_participant = run.name;
            processFailed = true;
            return true;
        }
        // A device that a bridge outside this run uses too: told, and with --strict the run is
        // stopped once it has lasted (the first line of a --strict run has been looked at before the start).
        if (const auto shared = out_.outside_shared(now, participants_.own_bridges(),
                                                    ctx_.plan.strict ? std::optional(kOutsideSharedAfter) : std::nullopt))
        {
            const ParticipantRun& run = outcome_.participants[*shared];
            // Marked as OutsideState marks it (its summary replaces this at the end): the clause
            // of the abort says that the device was shared, not that the bridge failed.
            for (RunOutside& o : outcome_.outside)
            {
                if (o.network == run.for_network)
                {
                    o.link.shared_stop = OutsideLink::SharedStop::AfterDelay;
                }
            }
            outcome_.end.failed_participant = run.name;
            processFailed = true;
            return true;
        }
        std::exception_ptr exit_error;
        scan_children(exit_error);
        if (exit_error)
        {
            std::rethrow_exception(exit_error);
        }
        if (processFailed)
        {
            return true;
        }
        if (!controller_running())
        {
            return step_active_stop_while_stopping(now);
        }
        if (fault_sim_.active())
        {
            if (const auto fault_exit = fault_sim_.poll_exited())
            {
                outcome_.end.failed_participant = std::string(kFaultSimulatorName);
                outcome_.end.failure_reason = "its process " + exit_text(*fault_exit);
                processFailed = true;
                return true;
            }
        }
        if (ctx_.plan.autonomous_batch_start && hub_ != nullptr)
        {
            if (observe_left())
            {
                reject_after_departure();
                return true;
            }
            {
                std::exception_ptr reap_error;
                const auto reap_step = participants_.step_optional_child_reaps(controller, *hub_, now, reap_error);
                // One pass can reap several children before a different child fails cleanup.
                for (const auto slot : reap_step.reaped_post_start_abnormal)
                {
                    if (ctx_.plan.record_events && participants_.is_virtual_ecu(slot))
                    {
                        try_notify(reap_error, [&] {
                            const auto& peer = outcome_.participants[slot];
                            const char* text = failed_exit(peer) ? "Runner: ECU process failed"
                                : peer.optional_exit_warning == OptionalExitWarning::CleanShutdown
                                    ? "Runner: ECU exited unexpectedly"
                                    : "Runner: ECU exited without confirmed shutdown";
                            samples_.record_ecu_event(peer.name, {controller.runtime().now(), control::EventLevel::Warning, text});
                        });
                    }
                }
                if (reap_step.failure)
                {
                    if (outcome_.end.failed_participant.empty())
                    {
                        outcome_.end.failed_participant = reap_step.failure->participant;
                        outcome_.end.failure_reason = reap_step.failure->reason;
                    }
                    processFailed = true;
                    try_notify(reap_error, [&] { reject_after_departure(); });
                    if (reap_error)
                    {
                        std::rethrow_exception(reap_error);
                    }
                    return true;
                }
                if (!reap_step.reaped_post_start_abnormal.empty())
                {
                    try_notify(reap_error, [&] { notes_.publish_findings(outcome_, false); });
                }
                if (reap_error)
                {
                    std::rethrow_exception(reap_error);
                }
            }
            auto internal = ctx_.scenario != nullptr && ctx_.scenario->has_peer_actions && !participants_.has_active_peer_op()
                                ? scenario_.take_action()
                                : DroppedPeerOp{};
            const bool from_scenario = internal.start.has_value() || internal.stop.has_value();
            if (participants_.has_active_peer_stop())
            {
                if (!global_stop_claimed() && controller_running())
                {
                    auto step = participants_.step_active_peer_stop(controller, *hub_, now, global_stop_claimed);
                    if (step.completed_outcome)
                    {
                        processFailed = step.completed_outcome->completion == PeerStopCompletion::Failed;
                        if (complete_peer_stop(step, controller))
                        {
                            detachedForNoVirtualEcus = true;
                        }
                        return processFailed;
                    }
                    if (!step.failed_peer.empty())
                    {
                        // Another required peer failed right before individual completion commit:
                        // record that known fault immediately and leave active_op_ for HandedOver.
                        record_failed_peer(step.failed_peer);
                        return true;
                    }
                }
                else if (!controller_running())
                {
                    return step_active_stop_while_stopping(now);
                }
            }
            else if (participants_.has_active_peer_start())
            {
                if (!global_stop_claimed() && controller_running() && transport != nullptr)
                {
                    auto step =
                        participants_.step_active_peer_start(controller, *hub_, *transport, now, global_stop_claimed);
                    if (step.completed_outcome)
                    {
                        processFailed = step.completed_outcome->reap_unconfirmed;
                        complete_peer_start(step, controller);
                        return processFailed;
                    }
                    if (!step.failed_peer.empty())
                    {
                        record_failed_peer(step.failed_peer);
                        return true;
                    }
                }
            }
            else if (internal.stop || (!from_scenario && RunControlsAccess::has_pending_peer_stop(ctx_.controls)))
            {
                if (auto req = internal.stop ? std::move(internal.stop)
                                             : RunControlsAccess::take_pending_peer_stop(ctx_.controls))
                {
                    bool stop_op_finished = false;
                    bool stop_notified = false;
                    const auto finish_stop_op = [&] {
                        if (!stop_op_finished)
                        {
                            stop_op_finished = true;
                            if (!from_scenario)
                            {
                                RunControlsAccess::finish_peer_stop(ctx_.controls);
                            }
                        }
                    };
                    struct StopBeginUnwindGuard
                    {
                        RunControls& controls;
                        const RunParticipants& participants;
                        PeerStopRequest& req;
                        bool from_scenario;
                        bool& stop_op_finished;
                        bool& stop_notified;
                        bool& active_external;
                        bool disarmed = false;

                        ~StopBeginUnwindGuard() noexcept
                        {
                            if (disarmed)
                            {
                                return;
                            }
                            try
                            {
                                std::exception_ptr ignored;
                                if (participants.has_active_peer_stop())
                                {
                                    return;
                                }
                                active_external = false;
                                if (!stop_op_finished)
                                {
                                    stop_op_finished = true;
                                    if (!from_scenario)
                                    {
                                        RunControlsAccess::finish_peer_stop(controls);
                                    }
                                }
                                if (!stop_notified && (req.on_decision || req.on_complete))
                                {
                                    stop_notified = true;
                                    PeerStopRequest fallback = std::move(req);
                                    try_notify(ignored, [&] {
                                        notify_peer_stop_rejected(
                                            std::move(fallback), PeerStopRejection::NotRunning,
                                            "individual stop aborted by an internal or observer exception");
                                    });
                                }
                            }
                            catch (...)
                            {
                            }
                        }
                    } stop_unwind{ctx_.controls, participants_, *req, from_scenario,
                                  stop_op_finished, stop_notified, active_peer_op_external_};

                    if (from_scenario)
                    {
                        out_.say("scenario request stop " + req->participant + " ns=" +
                                 std::to_string(to_ns(controller.runtime().now())));
                    }
                    const auto reject_and_release = [&](PeerStopRejection code, std::string detail) {
                        stop_unwind.disarmed = true;
                        stop_notified = true;
                        finish_stop_op();
                        notify_peer_stop_rejected(std::move(*req), code, std::move(detail));
                    };
                    if (global_stop_claimed() || !controller_running())
                    {
                        reject_and_release(PeerStopRejection::NotRunning,
                                           "global stop or run end arrived before individual stop acceptance");
                    }
                    else if (!from_scenario &&
                             (ctx_.scenario != nullptr || TimeCommandsAccess::dynamic_scenario_running(ctx_.commands)))
                    {
                        reject_and_release(PeerStopRejection::ScenarioRunning,
                                           "cannot stop an individual participant while a scenario is running");
                    }
                    else
                    {
                        const auto slot = participants_.find_participant_index(req->participant);
                        if (!slot || !participants_.can_individually_stop(*slot))
                        {
                            reject_and_release(PeerStopRejection::UnknownParticipant,
                                               "participant '" + req->participant +
                                                   "' is not an active managed ECU in this run");
                        }
                        else
                        {
                            if (participants_.poll_child_exit_now(*slot))
                            {
                                stop_unwind.disarmed = true;
                                stop_notified = true;
                                stop_op_finished = true;
                                note_exit(outcome_.participants[*slot], exit_error, std::move(req), !from_scenario);
                                if (exit_error)
                                {
                                    std::rethrow_exception(exit_error);
                                }
                                return processFailed;
                            }
                            else if (from_scenario && !participants_.has_other_live_virtual_ecu(*slot))
                            {
                                reject_and_release(PeerStopRejection::PermissionDenied,
                                                   "scenario cannot stop the last live virtual ECU");
                            }
                            else if (!participants_.has_other_live_virtual_ecu(*slot) && ctx_.check.time_lock.locked &&
                                     !req->allow_run_end)
                            {
                                reject_and_release(
                                    PeerStopRejection::PermissionDenied,
                                    "stopping the last live virtual ECU under a time-locked run would end the run and "
                                    "requires admin role");
                            }
                            else
                            {
                                bool hub_matched = false;
                                bool child_incarnation_mismatch = false;
                                bool child_exited = false;
                                control::ConnectionId accepted_connection_id = 0;
                                std::string accepted_incarnation;
                                // Atomically bind Hub's connected target (connection_id + optional
                                // incarnation) and the managed child's incarnation/liveness to
                                // Core's obligation release under Hub::mutex_ ->
                                // (control_mutex_, peers_mutex_), keeping SIL Kit lifecycle queries,
                                // stdin closure, logging, and user callbacks strictly outside locks.
                                const std::optional<PeerStopAcceptResult> maybe_acc =
                                    controller.accept_individual_stop_guarded(
                                        req->participant,
                                        [&](const std::function<void()>& commit) {
                                            if (hub_ == nullptr)
                                            {
                                                return;
                                            }
                                            hub_matched = hub_->with_connected_peer(
                                                req->participant, req->connection_id, req->incarnation,
                                                [&](control::ConnectionId live_conn,
                                                    std::string_view live_incarnation,
                                                    std::uint64_t live_generation) {
                                                    const std::string_view active_inc =
                                                        participants_.active_incarnation(*slot);
                                                    // Managed children started mid-run always record
                                                    // a non-empty active_incarnation(slot). An empty
                                                    // active_inc applies only to a pre-start optional
                                                    // child whose Hub hello had not arrived by
                                                    // RunStart::note_control(); RunControl::shared_hub()
                                                    // registers every enabled participant for bounded
                                                    // incarnation-generation tracking across
                                                    // forget_peer(), so registered peers start at
                                                    // generation 1 (preserved across same-incarnation
                                                    // reconnects with or without forget_peer(), >= 2 on
                                                    // replacement or ABA), while unregistered peers
                                                    // report generation 0 (unknown, rejected safely).
                                                    if ((!active_inc.empty() && active_inc != live_incarnation) ||
                                                        (active_inc.empty() && live_generation != 1))
                                                    {
                                                        child_incarnation_mismatch = true;
                                                        return;
                                                    }
                                                    if (participants_.poll_child_exit_now(*slot))
                                                    {
                                                        child_exited = true;
                                                        return;
                                                    }
                                                    accepted_connection_id = live_conn;
                                                    accepted_incarnation.assign(live_incarnation);
                                                    commit();
                                                });
                                        },
                                        global_stop_claimed);
                                if (!maybe_acc)
                                {
                                    if (child_exited ||
                                        ((!hub_matched || child_incarnation_mismatch) &&
                                         participants_.poll_child_exit_now(*slot)))
                                    {
                                        stop_unwind.disarmed = true;
                                        stop_notified = true;
                                        stop_op_finished = true;
                                        note_exit(outcome_.participants[*slot], exit_error, std::move(req), !from_scenario);
                                        if (exit_error)
                                        {
                                            std::rethrow_exception(exit_error);
                                        }
                                        return processFailed;
                                    }
                                    if (const auto left = observe_left())
                                    {
                                        reject_and_release(PeerStopRejection::PrecedingFault,
                                                           "required participant '" + left->name +
                                                               "' already left the simulation");
                                        return true;
                                    }
                                    if (global_stop_claimed() || !controller_running())
                                    {
                                        reject_and_release(PeerStopRejection::NotRunning,
                                                           "the simulation is stopping or no longer Running");
                                    }
                                    else if (child_incarnation_mismatch)
                                    {
                                        reject_and_release(
                                            PeerStopRejection::ConnectionMismatch,
                                            "participant '" + req->participant +
                                                "' is connected on a different incarnation than the managed child");
                                    }
                                    else
                                    {
                                        reject_and_release(
                                            PeerStopRejection::ConnectionMismatch,
                                            "participant '" + req->participant +
                                                "' is not connected on the requested connection_id/incarnation");
                                    }
                                }
                                else if (maybe_acc->status == PeerStopAcceptStatus::Accepted)
                                {
                                    PeerStopDecision decision;
                                    decision.accepted = true;
                                    decision.rejection = PeerStopRejection::None;
                                    decision.participant = req->participant;
                                    decision.connection_id = accepted_connection_id;
                                    decision.incarnation = std::move(accepted_incarnation);
                                    active_peer_op_external_ = !from_scenario;
                                    const auto& accepted_decision = participants_.begin_individual_stop(
                                        *slot, std::move(decision),
                                        now + std::chrono::milliseconds(ctx_.plan.stop_timeout_ms),
                                        std::move(req->on_complete));
                                    stop_unwind.disarmed = true;
                                    stop_notified = true;
                                    std::exception_ptr error;
                                    try_notify(error, [&] {
                                        out_.say("stopping " + accepted_decision.participant + " (individual stop)");
                                    });
                                    if (req->on_decision)
                                    {
                                        try_notify(error, [&] { req->on_decision(accepted_decision); });
                                    }
                                    if (error)
                                    {
                                        std::rethrow_exception(error);
                                    }
                                }
                                else if (maybe_acc->status == PeerStopAcceptStatus::OtherRequiredFailed ||
                                         maybe_acc->status == PeerStopAcceptStatus::TargetAlreadyLeft)
                                {
                                    // Record known required peer departure immediately before
                                    // notifying user callbacks so stop_at or a throwing callback
                                    // cannot erase the already-observed fault.
                                    record_failed_peer(maybe_acc->failed_peer);
                                    reject_and_release(PeerStopRejection::PrecedingFault,
                                                       "required participant '" + maybe_acc->failed_peer +
                                                           "' already left the simulation");
                                    return true;
                                }
                                else if (maybe_acc->status == PeerStopAcceptStatus::ControllerNotRunning)
                                {
                                    reject_and_release(PeerStopRejection::NotRunning,
                                                       "the simulation is stopping or no longer Running");
                                }
                                else
                                {
                                    reject_and_release(PeerStopRejection::TargetNotRunning,
                                                       "participant '" + req->participant +
                                                           "' is not currently Running");
                                }
                            }
                        }
                    }
                }
            }
            else if (internal.start || (!from_scenario && RunControlsAccess::has_pending_peer_start(ctx_.controls)))
            {
                if (auto req = internal.start ? std::move(internal.start)
                                              : RunControlsAccess::take_pending_peer_start(ctx_.controls))
                {
                    bool peer_op_finished = false;
                    const auto finish_op = [&] {
                        if (!peer_op_finished)
                        {
                            peer_op_finished = true;
                            if (!from_scenario)
                            {
                                RunControlsAccess::finish_peer_op(ctx_.controls);
                            }
                        }
                    };
                    bool decision_notified = false;
                    struct StartBeginUnwindGuard
                    {
                        RunControls& controls;
                        const RunParticipants& participants;
                        PeerStartRequest& req;
                        bool from_scenario;
                        bool& peer_op_finished;
                        bool& decision_notified;
                        bool& active_external;
                        bool disarmed = false;

                        ~StartBeginUnwindGuard() noexcept
                        {
                            if (disarmed)
                            {
                                return;
                            }
                            try
                            {
                                std::exception_ptr ignored;
                                if (participants.has_active_peer_start())
                                {
                                    // Child and active_start_op_ are already committed: notify
                                    // the accepted decision here and let watch() -> close_peer_ops()
                                    // hand over active_start_op_ and release peer_op_busy_ if external.
                                    if (!decision_notified && req.on_decision)
                                    {
                                        decision_notified = true;
                                        PeerStartDecision dec;
                                        dec.accepted = true;
                                        dec.rejection = PeerStartRejection::None;
                                        dec.participant = req.participant;
                                        try_notify(ignored, [&] { req.on_decision(dec); });
                                    }
                                    return;
                                }
                                // Unwinding before active_start_op_ was armed: release
                                // peer_op_busy_ (only if external) and deliver rejection callbacks
                                // so neither the slot busy flag nor caller promises are ever lost.
                                active_external = false;
                                if (!peer_op_finished)
                                {
                                    peer_op_finished = true;
                                    if (!from_scenario)
                                    {
                                        RunControlsAccess::finish_peer_op(controls);
                                    }
                                }
                                if (req.on_decision || req.on_complete)
                                {
                                    PeerStartRequest fallback;
                                    fallback.participant = req.participant;
                                    if (!decision_notified)
                                    {
                                        decision_notified = true;
                                        fallback.on_decision = std::move(req.on_decision);
                                    }
                                    fallback.on_complete = std::move(req.on_complete);
                                    try_notify(ignored, [&] {
                                        notify_peer_start_rejected(
                                            std::move(fallback), PeerStartRejection::RevalidationFailed,
                                            "mid-run start aborted by an internal or observer exception");
                                    });
                                }
                            }
                            catch (...)
                            {
                            }
                        }
                    } unwind_guard{ctx_.controls, participants_, *req, from_scenario,
                                   peer_op_finished, decision_notified, active_peer_op_external_};

                    if (from_scenario)
                    {
                        out_.say("scenario request start " + req->participant + " ns=" +
                                 std::to_string(to_ns(controller.runtime().now())));
                    }
                    const auto reject_start = [&](PeerStartRejection code, std::string detail,
                                                  std::vector<config::Finding> findings = {}) {
                        unwind_guard.disarmed = true;
                        active_peer_op_external_ = false;
                        finish_op();
                        notify_peer_start_rejected(std::move(*req), code, std::move(detail), std::move(findings));
                    };
                    if (global_stop_claimed() || !controller_running())
                    {
                        reject_start(PeerStartRejection::NotRunning,
                                     "global stop or run end arrived before mid-run start acceptance");
                    }
                    else if (!from_scenario &&
                             (ctx_.scenario != nullptr || TimeCommandsAccess::dynamic_scenario_running(ctx_.commands)))
                    {
                        reject_start(PeerStartRejection::ScenarioRunning,
                                     "cannot start an individual participant while a scenario is running");
                    }
                    else if (transport == nullptr)
                    {
                        reject_start(PeerStartRejection::UnsupportedRun,
                                     "this run does not currently support mid-run individual peer start");
                    }
                    else
                    {
                        active_peer_op_external_ = !from_scenario;
                        auto began = participants_.begin_individual_start(
                            *req, controller, *hub_, *transport, notes_, recorder_, now, global_stop_claimed);
                        unwind_guard.disarmed = true;
                        if (!began.failed_peer.empty())
                        {
                            record_failed_peer(began.failed_peer);
                        }
                        if (began.rejection)
                        {
                            reject_start(*began.rejection, std::move(began.detail), std::move(began.findings));
                            if (!began.failed_peer.empty())
                            {
                                return true;
                            }
                        }
                        else if (began.immediate_outcome)
                        {
                            active_peer_op_external_ = false;
                            finish_op();
                            std::exception_ptr cb_err;
                            try_notify(cb_err, [&] {
                                out_.say(began.participant + " could not be started (mid-run): " +
                                         began.immediate_outcome->detail);
                            });
                            if (req->on_decision)
                            {
                                decision_notified = true;
                                try_notify(cb_err, [&] { req->on_decision(began.immediate_outcome->decision); });
                            }
                            if (req->on_complete)
                            {
                                try_notify(cb_err, [&] { req->on_complete(*began.immediate_outcome); });
                            }
                            if (cb_err)
                            {
                                std::rethrow_exception(cb_err);
                            }
                        }
                        else if (began.started_waiting && began.accepted_decision != nullptr)
                        {
                            if (req->on_decision)
                            {
                                decision_notified = true;
                                req->on_decision(*began.accepted_decision);
                            }
                        }
                    }
                }
            }
        }
        return false;
    };
    watch.failed = [&] {
        const bool failed = check_failures();
        // A notification can outlast both shutdown and the deadline. Keep any
        // recorded fault and let the next wait return confirmed Shutdown, but
        // only waive the timeout if shutdown itself was observed in time.
        if (ctx_.plan.autonomous_batch_start && (failed || watch.deadline) &&
            controller.runtime().state() == orch::ParticipantState::Shutdown &&
            controller.wait_until_finished(std::chrono::milliseconds(0)) == orch::ParticipantState::Shutdown)
        {
            if (watch.deadline && TimeCommandsAccess::shutdown_by(controller, *watch.deadline))
            {
                watch.deadline.reset();
            }
            return false;
        }
        return failed;
    };
    if (ctx_.plan.timeout)
    {
        watch.clock = [this] { return now_(); };
        // From the start, or from the hold before the first step (it counts as standing still).
        const std::int64_t held = start_.hold_began_ns();
        if (const std::int64_t heldMs = start_.hold_ms(); heldMs >= 0)
        {
            outcome_.start.held_before_start_ms = heldMs;
        }
        // With a participant started by hand: from when the launcher began to wait.
        watch.deadline = start_.manual_wait_began().value_or(
                             held >= 0 ? std::chrono::steady_clock::time_point(std::chrono::steady_clock::duration(held))
                                       : std::chrono::steady_clock::now()) +
                         *ctx_.plan.timeout;
        outcome_.end.timed_out_while_holding = start_.hold_timed_out();
    }
    watch.before_abort = [this, &leftSimulationFailure](const WatchResult& why) {
        std::string clause;
        if (why.end == WatchEnd::TimedOut)
        {
            out_.say("the simulation did not end within --timeout-ms (" + std::to_string(ctx_.plan.timeout->count()) +
                " ms): aborting it");
            clause = timeout_clause(ctx_.plan.timeout->count());
        }
        else
        {
            const std::string who = why.failure ? why.failure->participant : outcome_.end.failed_participant;
            const bool is_left = why.failure.has_value() || leftSimulationFailure;
            const std::string& left_reason = why.failure ? why.failure->reason : outcome_.end.failure_reason;
            // Who failed and why, as settle() keeps it.
            if (why.failure && outcome_.end.failed_participant.empty())
            {
                outcome_.end.failed_participant = why.failure->participant;
                outcome_.end.failure_reason = why.failure->reason;
            }
            notes_.note_failed(outcome_, who, is_left ? "left_simulation" : "process_ended");
            out_.say("participant '" + who + "' failed" +
                     (is_left && !left_reason.empty() ? ": it " + left_reason : std::string{}) +
                     "; aborting the simulation");
            clause = failure_clause(outcome_.end, outcome_.participants, outcome_.outside);
        }
        // The time commands end before the abort, which wakes whoever waits for the time: no call
        // sees the simulation over before the refusals say how it ended (settle()'s detach() then
        // changes nothing).
        ctx_.commands.detach(std::move(clause));
    };
    WatchTarget target;
    std::uint64_t completionGeneration = 0;
    bool stopping = false;
    struct StopWakeGuard
    {
        RunControls& controls;
        StopWakeGuard(RunControls& c, std::function<void()> wake) : controls(c)
        {
            controls.set_stop_wake(std::move(wake));
        }
        ~StopWakeGuard() { controls.set_stop_wake({}); }
        StopWakeGuard(const StopWakeGuard&) = delete;
        StopWakeGuard& operator=(const StopWakeGuard&) = delete;
    } const stopWake(ctx_.controls, [this, &controller] {
        controller.runtime().wake_waiters();
        scenario_.wake_waiters();
    });
    struct GateWakeGuard
    {
        TimeCommands& commands;
        GateWakeGuard(TimeCommands& c, std::function<void()> wake) : commands(c)
        {
            TimeCommandsAccess::set_gate_wake(commands, std::move(wake));
        }
        ~GateWakeGuard() { TimeCommandsAccess::set_gate_wake(commands, {}); }
        GateWakeGuard(const GateWakeGuard&) = delete;
        GateWakeGuard& operator=(const GateWakeGuard&) = delete;
    } const gateWake(ctx_.commands, [this, &controller] {
        controller.runtime().wake_waiters();
        scenario_.wake_waiters();
    });
    const ScenarioWatchWait wait{
        [&controller](std::chrono::milliseconds duration) { return controller.wait_until_finished(duration); },
        [this, &completionGeneration](std::chrono::milliseconds duration) {
            return scenario_.wait_for_completion(completionGeneration, duration);
        },
        [&controller] { return has_finished(PeerStatus{controller.runtime().state()}); },
        [] { return std::chrono::steady_clock::now(); },
    };
    target.wait_until_finished = [this, &controller, &wait, &stopping, &initialCheck,
                                  &seenGateWake, &interrupt_pending, &detachedForNoVirtualEcus, controller_running,
                                  &observe_left, global_stop_claimed](std::chrono::milliseconds timeout) {
        if (stopping)
        {
            return controller.wait_until_finished(timeout);
        }
        if (initialCheck)
        {
            // Perform one immediate non-blocking check after GateWakeGuard is installed so any
            // pause or live CAN that completed during RunStart (before RunWatch::watch() entered)
            // is observed at 0 ms without waiting for a poll interval.
            initialCheck = false;
            return controller.wait_until_finished(std::chrono::milliseconds(0));
        }
        const auto compute_op_wait_timeout = [&](std::chrono::milliseconds base_timeout, bool active_stop_during_stop,
                                                 bool optional_reaping,
                                                 std::optional<std::chrono::steady_clock::time_point> op_deadline) {
            std::chrono::milliseconds wait_timeout = base_timeout;
            if (!op_deadline)
            {
                return wait_timeout;
            }
            const bool confirming = participants_.active_peer_op_confirming() || optional_reaping;
            const auto now_wall = now_();
            if (now_wall >= *op_deadline)
            {
                return (active_stop_during_stop && confirming)
                           ? std::min(wait_timeout, std::chrono::milliseconds(25))
                           : std::chrono::milliseconds(0);
            }
            const auto rem = std::chrono::ceil<std::chrono::milliseconds>(*op_deadline - now_wall);
            wait_timeout = std::min(wait_timeout, std::max(rem, std::chrono::milliseconds(1)));
            if (confirming)
            {
                wait_timeout = std::min(wait_timeout, std::chrono::milliseconds(25));
            }
            return wait_timeout;
        };
        if (ctx_.scenario == nullptr)
        {
            std::chrono::milliseconds wait_timeout = timeout;
            const bool running = controller_running();
            // After natural stop wins, pending requests and optional exit checks wait for
            // handover, while an already accepted individual stop still enforces its reap
            // deadline if an unresponsive peer is blocking SIL Kit's shutdown barrier.
            const bool peer_ops = ctx_.plan.autonomous_batch_start && running;
            const bool active_stop_during_stop =
                ctx_.plan.autonomous_batch_start && hub_ != nullptr && !running &&
                participants_.has_active_peer_stop() && !interrupt_pending();
            std::optional<std::chrono::steady_clock::time_point> op_deadline = participants_.active_peer_op_deadline();
            const bool optional_reaping = peer_ops && participants_.earliest_optional_reap_deadline().has_value();
            if (peer_ops)
            {
                if (const auto opt_dl = participants_.earliest_optional_reap_deadline())
                {
                    op_deadline = op_deadline ? std::min(*op_deadline, *opt_dl) : *opt_dl;
                }
            }
            if ((peer_ops && !global_stop_claimed()) || active_stop_during_stop)
            {
                wait_timeout = compute_op_wait_timeout(timeout, active_stop_during_stop, optional_reaping, op_deadline);
            }
            return controller.wait_until_finished(wait_timeout, [this, &observe_left, &seenGateWake,
                                                                 &interrupt_pending, &detachedForNoVirtualEcus,
                                                                 peer_ops] {
                if (detachedForNoVirtualEcus || interrupt_pending() ||
                    TimeCommandsAccess::gate_wake_seq(ctx_.commands) != seenGateWake ||
                    (peer_ops && RunControlsAccess::has_pending_peer_op(ctx_.controls)) ||
                    (peer_ops && participants_.should_close_for_optional_exit() &&
                     !TimeCommandsAccess::dynamic_scenario_running(ctx_.commands)))
                {
                    return true;
                }
                if (const auto left = observe_left())
                {
                    return left->error || ctx_.plan.autonomous_batch_start;
                }
                return false;
            });
        }
        if (participants_.has_active_peer_op())
        {
            const bool running = controller_running();
            const bool active_stop_during_stop =
                ctx_.plan.autonomous_batch_start && hub_ != nullptr && !running &&
                participants_.has_active_peer_stop() && !interrupt_pending();
            std::chrono::milliseconds wait_timeout = timeout;
            if ((running && !global_stop_claimed()) || active_stop_during_stop)
            {
                wait_timeout = compute_op_wait_timeout(timeout, active_stop_during_stop, /*optional_reaping=*/false,
                                                       participants_.active_peer_op_deadline());
            }
            return controller.wait_until_finished(wait_timeout, [this, &observe_left, &seenGateWake,
                                                                 &interrupt_pending] {
                if (scenario_.over() || interrupt_pending() ||
                    TimeCommandsAccess::gate_wake_seq(ctx_.commands) != seenGateWake)
                {
                    return true;
                }
                if (const auto left = observe_left())
                {
                    return left->error || ctx_.plan.autonomous_batch_start;
                }
                return false;
            });
        }
        if (ctx_.stop_requested() || scenario_.over() || scenario_.has_pending_action() ||
            TimeCommandsAccess::gate_wake_seq(ctx_.commands) != seenGateWake)
        {
            return controller.wait_until_finished(std::chrono::milliseconds(0));
        }
        return wait_scenario_watch(wait, timeout);
    };
    target.left_participant = [&controller] { return FailureCheck::left_participant(controller); };
    target.stop = [this, &controller, &forScenario, &forOptionalExit, &stopping, &watch_exception](std::string_view reason) {
        stopping = true;
        std::string clause;
        if (forScenario)
        {
            clause = scenario_.refused() ? "it was stopped before its first step because the scenario was not begun"
                                         : "it was stopped because the scenario was over";
        }
        else if (forOptionalExit)
        {
            clause = "it ended because no virtual ECUs remained running";
        }
        else
        {
            if (outcome_.end.interrupted_by.empty())
            {
                try_notify(watch_exception, [&] { ctx_.note_interrupt(outcome_.end); });
            }
            clause = "it was " + outcome_.end.stop_text();
        }
        // End the time commands before stopping the controller so no waiting call sees the
        // simulation over before the refusals say how it ended (settle()'s detach() then changes
        // nothing).
        try_notify(watch_exception, [&] { ctx_.commands.detach(std::move(clause)); });
        controller.stop(forScenario      ? (scenario_.refused() ? std::string_view("the scenario was not begun")
                                                                : std::string_view("the scenario is over"))
                        : forOptionalExit ? std::string_view("no virtual ECUs remain running")
                                          : reason);
    };
    target.abort = [&controller] { controller.abort(); };
    WatchResult watched;
    try
    {
        watched = watch_simulation(target, watch);
        if (const std::string line =
                stand_still_.stopping(sim_ms(controller, controller.time_state()), std::chrono::steady_clock::now());
            !line.empty())
        {
            out_.say(line);
        }
    }
    catch (...)
    {
        if (!watch_exception)
        {
            watch_exception = std::current_exception();
        }
    }
    if (ctx_.plan.autonomous_batch_start && hub_ != nullptr)
    {
        // An earlier observer (including a reader) can fail before this poll's
        // process scan. Take the last nonblocking look before aborting the run.
        if (watch_exception && !processFailed && controller_running())
        {
            scan_children(watch_exception);
            if (!processFailed && observe_left())
            {
                try_notify(watch_exception, [&] { reject_after_departure(); });
            }
        }
        close_peer_ops(watch_exception);
    }
    if (watch_exception)
    {
        std::rethrow_exception(watch_exception);
    }
    return Watched{watched, forScenario, forOptionalExit};
}

int RunWatch::settle(SimulationController& controller, const Watched& over)
{
    const WatchResult& watched = over.result;
    const bool forScenario = over.for_scenario;
    const bool forOptionalExit = over.for_optional_exit;
    // Last time event, then end the time commands right away (before finishing the scenario,
    // recorder and samples), so no waiting call sees the simulation over without how it ended.
    notes_.note_time(controller, TimeNote::Last);
    // How it ended: in the outcome, in the launcher's line, and in the clause that the refusals of
    // the time commands give from now on. The line comes after the time commands have ended.
    std::string line;
    std::string clause;
    switch (watched.end)
    {
    case WatchEnd::Ended:
        if (watched.state == orch::ParticipantState::Shutdown)
        {
            outcome_.end.simulation = ctx_.plan.stop_at_ms && controller.wall_time_to_stop_at() ? SimulationEnd::ReachedStopAt
                                                                                           : SimulationEnd::Ended;
        }
        else
        {
            outcome_.end.simulation = SimulationEnd::Ended;
            outcome_.end.controller_state = watched.state ? orch::to_string(*watched.state) : std::string("unknown");
        }
        line = "the simulation ended";
        clause = outcome_.end.simulation == SimulationEnd::ReachedStopAt
                     ? "it reached stop_at_ms (" + std::to_string(*ctx_.plan.stop_at_ms) + " ms) and ended"
                 : outcome_.end.controller_state.empty()
                     ? std::string("it ended")
                     : "it ended in state " + outcome_.end.controller_state + " instead of shutting down";
        break;
    case WatchEnd::TimedOut:
        outcome_.end.simulation = SimulationEnd::Aborted;
        outcome_.end.timed_out = true;
        line = "the simulation was aborted: it did not end within --timeout-ms";
        clause = timeout_clause(ctx_.plan.timeout->count());
        break;
    case WatchEnd::Failed:
        outcome_.end.simulation = SimulationEnd::Aborted;
        if (watched.failure && outcome_.end.failed_participant.empty())
        {
            outcome_.end.failed_participant = watched.failure->participant;
            outcome_.end.failure_reason = watched.failure->reason;
        }
        line = "the simulation was aborted: participant '" + outcome_.end.failed_participant + "' failed";
        clause = failure_clause(outcome_.end, outcome_.participants, outcome_.outside);
        break;
    case WatchEnd::Interrupted:
        if (forScenario)
        {
            outcome_.end.simulation = SimulationEnd::Ended;
            outcome_.end.stopped_by_scenario = true;
            if (watched.state != orch::ParticipantState::Shutdown)
            {
                outcome_.end.controller_state = watched.state ? orch::to_string(*watched.state) : std::string("unknown");
            }
            line = scenario_.refused() ? "the scenario was not begun: the simulation was stopped before its first step"
                                       : "the scenario is over: the simulation was stopped";
            clause = scenario_.refused() ? "it was stopped before its first step because the scenario was not begun"
                                         : "it was stopped because the scenario was over";
            break;
        }
        if (forOptionalExit)
        {
            outcome_.end.simulation = SimulationEnd::Ended;
            outcome_.end.ended_without_virtual_ecus = true;
            if (watched.state != orch::ParticipantState::Shutdown)
            {
                outcome_.end.controller_state = watched.state ? orch::to_string(*watched.state) : std::string("unknown");
            }
            line = "the simulation ended: no virtual ECUs remained running";
            clause = "it ended because no virtual ECUs remained running";
            break;
        }
        outcome_.end.simulation = SimulationEnd::Interrupted;
        if (outcome_.end.interrupted_by.empty())
        {
            ctx_.note_interrupt(outcome_.end);
        }
        if (watched.state != orch::ParticipantState::Shutdown)
        {
            // Stopped, but the simulation did not shut down: an error, as when the scenario's end stopped it.
            outcome_.end.controller_state = watched.state ? orch::to_string(*watched.state) : std::string("unknown");
        }
        line = outcome_.end.stop_text() + ": the simulation was stopped";
        clause = "it was " + outcome_.end.stop_text();
        break;
    }
    // No time command from here on: the simulation is over, and their refusals say how it ended.
    ctx_.commands.detach(clause);
    // The commands' threads (standard input, a control server) noted it; none is accepted any more.
    outcome_.time_changed = ctx_.commands.first_time_change();
    // Teardown of the remaining children has not completed. A whole-run stop is not
    // confirmation of individual stops. Only report a failure attributed to an ECU.
    if (ctx_.plan.record_events && !outcome_.end.failed_participant.empty())
    {
        const auto slot = participants_.find_participant_index(outcome_.end.failed_participant);
        if (slot && !outcome_.participants[*slot].reap_unconfirmed &&
            participants_.is_virtual_ecu(*slot))
        {
            samples_.record_ecu_event(outcome_.end.failed_participant,
                                      {controller.runtime().now(), control::EventLevel::Error, "Runner: ECU failure confirmed"});
        }
    }
    scenario_.finish(controller, watched, forScenario, outcome_);
    recorder_.finish(controller, watched, outcome_);
    finish_live_can();
    note_timing(controller);
    // The run's end is known: what the participants' steps before it said of the networks. The
    // hub's tap goes with it.
    outcome_.traffic = samples_.finish(outcome_.timing.sim_ms);
    // An interrupt from here on comes while the launcher waits for the participants to end.
    const int interrupts_at_end = ctx_.interrupts();
    out_.say(line);
    return interrupts_at_end;
}

} // namespace vehicle_sil::runner::detail
