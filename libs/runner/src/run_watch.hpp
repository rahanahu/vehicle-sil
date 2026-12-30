// SPDX-License-Identifier: MIT
//
// The watch of a run's simulation while it runs: a stop request, a participant that failed,
// --timeout-ms, the scenario's end; and, called after it, what is settled when it is over.
// Internal.
#pragma once

#include <chrono>
#include <functional>

#include "run_context.hpp"
#include "run_faults.hpp"
#include "run_notes.hpp"
#include "run_output.hpp"
#include "run_participants.hpp"
#include "run_recorder.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "run_scenario.hpp"
#include "run_start.hpp"

#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/core/simulation_watch.hpp"

#include <mutex>

namespace vehicle_sil::runner::detail {

// The scenario notification only wakes the existing watch. Keeping the wait operations
// explicit lets tests fix the ordering of controller completion and scenario notification.
struct ScenarioWatchWait
{
    using State = SilKit::Services::Orchestration::ParticipantState;
    std::function<std::optional<State>(std::chrono::milliseconds)> controller;
    std::function<bool(std::chrono::milliseconds)> scenario;
    std::function<bool()> stopping;
    std::function<std::chrono::steady_clock::time_point()> now;
};

[[nodiscard]] std::optional<ScenarioWatchWait::State> wait_scenario_watch(
    const ScenarioWatchWait& wait, std::chrono::milliseconds timeout);

/// How a simulation that a participant failed ended, for the refusals of the time commands from
/// then on (TimeCommands::detach()): "it was aborted because participant 'Bms' failed: " and why,
/// as `end`, the participant's ParticipantRun and its network's RunOutside know it now. A bridge of
/// --connect that the run stopped itself: its device was shared with a bridge outside the run
/// (--strict; OutsideLink::shared_stop), or its link or bus stayed down (OutsideLink::lost). Else
/// its process ended by itself ("its process exited with code 1"), else what the controller saw
/// (OutcomeEnd::failure_reason), else nothing more.
[[nodiscard]] std::string failure_clause(const OutcomeEnd& end, const std::vector<ParticipantRun>& participants,
                                         const std::vector<RunOutside>& outside);

/// How a run whose simulation did not get to run ended, for the same refusals: what was to be done
/// before the start failed, a participant that failed before it, a stop request or --timeout-ms
/// before it, or why the controller could not start it; empty if none of these is known.
[[nodiscard]] std::string start_failure_clause(const RunOutcome& outcome);

/// Watches the simulation from its start to its end (watch()), then settles what is known when it
/// is over (settle(), which the run calls right after).
///
/// Threads and locks: watch() and settle() run on the main thread; drain_live_can() and
/// finish_live_can() serialize live CAN draining across the main thread and RunControls'
/// before_paused_state_ callback under live_can_drain_mutex_, and no other state is kept beyond StandStill. What it reads of
/// other threads is atomic (RunScenario::over(), the hold's times of RunStart) or the
/// controller's. settle() ends the time commands (TimeCommands::detach()) once the simulation is
/// over, and asks the run's samples (RunSamples, which keeps itself) for the traffic of the result.
class RunWatch
{
public:
    RunWatch(const RunContext& ctx, RunOutput& out, RunNotes& notes, RunSamples& samples, RunScenario& scenario,
             RunRecorder& recorder, RunCanRecorder& can_recorder, const RunStart& start, RunParticipants& participants,
             RunFaultSimulator& fault_sim, RunOutcome& outcome,
             std::function<std::chrono::steady_clock::time_point()> now = {},
             control::Hub* hub = nullptr) :
      ctx_(ctx), out_(out), notes_(notes), samples_(samples), scenario_(scenario), recorder_(recorder),
      can_recorder_(can_recorder), start_(start), participants_(participants), fault_sim_(fault_sim), outcome_(outcome),
      now_(now ? std::move(now) : [] { return std::chrono::steady_clock::now(); }), hub_(hub)
    {
    }

    /// How the watch ended.
    struct Watched
    {
        WatchResult result;
        bool for_scenario = false;      ///< the scenario was over: the watch stopped the simulation for it
        bool for_optional_exit = false; ///< no virtual ECUs remain running (sole optional exit or time-locked final ECU stop)
    };

    /// Watches until the simulation is over (stopping or aborting it if it has to).
    [[nodiscard]] Watched watch(SimulationController& controller,
                                control_silkit::HubTransport* transport = nullptr);

    /// Drain once on leaving the watch, or on an early exit between opening intake and watching.
    void close_peer_ops(std::exception_ptr& error);
    void close_peer_stops(std::exception_ptr& error) { close_peer_ops(error); }

    /// The simulation that `over` watched is over: ends the scenario, notes its timing and
    /// traffic, ends the time commands, and notes in the outcome how it ended. Returns the stop
    /// requests that had come when it had ended (one from then on comes while the participants
    /// end).
    [[nodiscard]] int settle(SimulationController& controller, const Watched& over);

    /// Drains any pending live CAN frames/drops and emits them as events. Thread safe:
    /// serialized by `live_can_drain_mutex_` so concurrent calls from RunWatch and
    /// RunControls::set_before_paused_state() never emit a settled paused `state` event ahead
    /// of frames already taken from RunCanRecorder.
    void drain_live_can();

    /// Flushes any remaining live CAN frames/drops and emits can_status("ended", ...) if live
    /// recording had started. Safe to call if live recording never started or already ended.
    void finish_live_can();

private:
    [[nodiscard]] bool complete_peer_stop(const RunParticipants::ActiveStopStep& step, SimulationController& controller);
    void complete_peer_start(const RunParticipants::ActiveStartStep& step, SimulationController& controller);
    /// The simulation is over: how its time went. The gate's numbers stopped when the run ended
    /// (a stop, an abort, stop_at_ms), so the shutdown is not in them.
    void note_timing(SimulationController& controller);
    void emit_live_can_taken(const RunCanRecorder::Taken& taken);

    const RunContext& ctx_;
    RunOutput& out_;
    RunNotes& notes_;
    RunSamples& samples_;
    RunScenario& scenario_;
    RunRecorder& recorder_;
    RunCanRecorder& can_recorder_;
    const RunStart& start_;
    RunParticipants& participants_;
    RunFaultSimulator& fault_sim_;
    RunOutcome& outcome_; ///< the main thread's
    std::function<std::chrono::steady_clock::time_point()> now_;
    control::Hub* hub_ = nullptr;
    /// True iff the currently active peer op in `participants_` reserved RunControls' external intake.
    bool active_peer_op_external_ = false;
    StandStill stand_still_;
    /// Serializes `{ take_live() + EventStream emit }` across RunWatch and TimeCommands/RunControls
    /// pre-state drain callbacks (order: [optional TimeCommands::State::mutex] ->
    /// live_can_drain_mutex_ -> { RunCanRecorder::*, EventStream::mutex }).
    std::mutex live_can_drain_mutex_;
};

} // namespace vehicle_sil::runner::detail
