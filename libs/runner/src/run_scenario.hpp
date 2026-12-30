// SPDX-License-Identifier: MIT
//
// run --scenario, joined to the run: the scenario's engine (scenario_run.hpp) between the hub, the
// controller's time gate and the run's result. Internal.
#pragma once

#include "run_can_recorder.hpp"
#include "run_context.hpp"
#include "run_control.hpp"
#include "run_output.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/core/simulation_watch.hpp"
#include "vehicle_sil/scenario/can_log.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace vehicle_sil::runner::detail {

class DerivedPluginHost;
class RunScenarioCanBridge;
class ScenarioHubPort;

/// The scenario of a run. Every call but end() and over() is made only in a run with a scenario
/// (RunContext::scenario is not null), or does nothing without one (start(), finish()).
///
/// The threads. The start window's thread begins the scenario (begin(): the writes for 0) while
/// every participant waits before its first step. Then the scenario's thread (loop()) handles
/// each step of the controller in turn, while the time gate's guard holds that step: it gives the
/// engine the samples that have arrived (it takes them from the run's samples, RunSamples, whose
/// sink for the scenario is sample()) and lets it judge and write (ScenarioEngine::tick()), then
/// moves the guard on. The main thread watches the simulation as always; it stops it when the
/// scenario is over (over()), and finishes the scenario (finish()) after the scenario's thread
/// has ended.
///
/// The state, who touches it, and under which lock:
/// - The samples: RunSamples keeps them (run_samples.hpp: the hub's tap, its queue for the
///   scenario, its lock). The scenario gets those the hub takes after begin() has said so
///   (RunSamples::scenario_begins()), of the control agents that were there then; drain() takes
///   them (the scenario's thread; the main thread in finish(), after that thread has ended).
///   finish() and end() end that (RunSamples::scenario_ends()).
/// - port_, engine_: no lock; they go from thread to thread. begin() makes them on
///   the start window's thread. The main thread calls start() only after
///   SimulationController::start() has returned, and then the window's function does not run any
///   more; from start() until the thread is joined they are the scenario's thread's; after the
///   join (finish(), end()) the main thread's.
/// - quit_, over_: atomics (main says "end"; the scenario's thread says "the scenario is over").
/// - thread_error_ (error_mutex_): the scenario's thread writes it, finish() reads it. Nothing is
///   taken while the mutex is held.
/// - step_, thread_: the main thread only (step_ is set by prepare() before the controller
///   starts, so the window's thread only reads it).
/// The engine's callback for a step (note_step()) writes through the RunOutput, on the window's
/// thread (in begin()) and the scenario's thread: it takes the output's lock, with none of the
/// locks above held.
///
/// The RunOutcome is the main thread's: only start() and finish() get it.
class RunScenario
{
public:
    RunScenario(const RunContext& ctx, RunOutput& out, RunControl& control, RunSamples& samples,
                RunCanRecorder& can_recorder);
    ~RunScenario();

    /// `step`: the step of the launcher's controller. Main thread, in the setup (no controller
    /// thread yet).
    void prepare(std::chrono::milliseconds step) { step_ = step; }

    /// Loads and validates explicitly authorized derived variable plugins (when `--derived` is
    /// active) before starting the registry or any participant. Sets `outcome.setup` and returns
    /// false on authorization, load, or ABI failure (rolling back any partially loaded plugins).
    [[nodiscard]] bool prepare_derived(RunOutcome& outcome);

    /// In the start window (its thread): who is there, then the writes for 0. `cancelled` ends
    /// the wait of a write while the window lasts. A scenario that judges with every step
    /// (ScenarioSamples::EveryStep) does not begin if a participant whose values it reads sends
    /// them less often than its step (its hello's sample_period against the step of its
    /// --describe): no engine is made, start() says that the scenario is over, and finish() gives
    /// the outcome who it was (OutcomeScenario::not_observed).
    void begin(control_silkit::HubTransport& transport, const std::function<bool()>& cancelled);

    /// begin() refused to begin the scenario (an ECU sends the values it reads less often than its
    /// step): the run does not hold before the first step for it, and says so when it stops. The
    /// window's thread after begin(), the main thread after the controller's start (as engine_).
    [[nodiscard]] bool refused() const { return !not_observed_.empty(); }

    /// Main thread, after the start window has returned and before the scenario thread starts.
    void record_initial_starts(const std::vector<std::string>& names);

    /// The simulation runs: the static scenario's thread takes the steps from here. Main thread.
    void start(SimulationController& controller, RunOutcome& outcome);

    /// Starts the persistent dynamic scenario worker, registers the RunControls handler, enters
    /// Phase::Running, and releases the startup step-0 guard atomically under `dynamic_mutex_`
    /// (does nothing unless `ctx_.plan.allow_scenarios`). Main thread.
    void start_dynamic(SimulationController& controller, control_silkit::HubTransport& transport);

    /// The scenario's thread has found the scenario over (or has failed): stop the simulation.
    [[nodiscard]] bool over() const { return over_.load(); }

    /// Wait for a new completion notification, or the polling limit. The caller keeps its own
    /// generation so an already observed completion does not make later checks spin. The
    /// optional test probe runs under the completion mutex and must not wait or re-enter it.
    [[nodiscard]] bool wait_for_completion(std::uint64_t& generation, std::chrono::milliseconds timeout,
                                           const std::function<void()>& before_wait = {}) const;

    /// Wakes wait_for_completion() early (for non-signal stop requests while watching a scenario).
    /// Thread safe; must NOT be called from a signal handler.
    void wake_waiters();
    /// True while a private scenario peer action is waiting for RunWatch to consume it.
    [[nodiscard]] bool has_pending_action() const;
    /// Only the watch consumes this private slot. External requests never enter it.
    [[nodiscard]] DroppedPeerOp take_action();
    /// Closes private peer-action intake on shutdown/exception and returns any unconsumed request
    /// so the caller can invoke its rejection callbacks outside all locks.
    [[nodiscard]] DroppedPeerOp close_action_intake();

    /// The simulation is over (main thread): ends the scenario's thread and decides what is left.
    void finish(SimulationController& controller, const WatchResult& watched, bool for_scenario, RunOutcome& outcome);

    /// Whatever happened: no thread of the scenario is left, and no sample goes to it. Main
    /// thread; before the controller and the hub's transport go.
    void end();

    /// Deterministic CAN cutoff established when a static scenario ended cleanly (empty if cut short).
    [[nodiscard]] const std::optional<scenario::CanCutoff>& can_cutoff() const noexcept { return can_cutoff_; }
    /// True if a static scenario handed over via after_scenario: pause (post-handover live CAN stays).
    [[nodiscard]] bool can_handover() const noexcept { return can_handover_; }

private:
    struct BufferedEvent
    {
        std::string participant;
        control::Event event;
    };

    struct DynamicJob
    {
        std::uint64_t id = 0;
        scenario::ScenarioCheck check{};
    };

    enum class TickOutcome : std::uint8_t
    {
        Continue,
        Over,
        Aborted,
    };

    enum class ActionStatus : std::uint8_t
    {
        Succeeded,
        Failed,
        Cancelled,
    };

    struct ActionResult
    {
        ActionStatus status = ActionStatus::Failed;
        std::string detail{};
        control::PeerTarget started{};
    };

    void mark_over();
    void note_step(const scenario::ScenarioStepRun& step);
    void note_dynamic_step(std::uint64_t scenario_id, const scenario::ScenarioStepRun& step);
    /// Validates a restarted/late peer's Hub identity, positive virtual period, sample cadence,
    /// checked variable schema, and live variable indices. Returns empty string on success.
    [[nodiscard]] std::string validate_restarted_peer(std::size_t slot, const std::string& name,
                                                      const control::PeerInfo& peer,
                                                      const control::PeerTarget& expected) const;
    /// Delivers drained scenario samples, availability snapshots, and approved first-step metadata.
    void deliver_samples(RunSamples::ScenarioEvents& events);
    /// ScenarioPort::peer_action implementation (scenario thread, or main thread during finish()).
    [[nodiscard]] scenario::PeerActionResult peer_action(const scenario::ScenarioStep& step, bool submit);
    /// Records terminal peer action outcome from RunWatch callbacks (outside locks).
    void completed_action(ActionStatus status, std::string detail, control::PeerTarget started = {});
    /// Targeted virtual-time settle for `req` while `SimulationController` holds guard step `p`.
    /// Appends to `settled_participants_out` only those requested participants for which `Hub`
    /// guarantees step `p` cannot still emit an unobserved event.
    /// Returns false if the run was asked to stop or a participant failed during settling.
    [[nodiscard]] bool settle_for_tick(SimulationController& controller, const scenario::Scenario& sc, SimTime p,
                                       const scenario::ScenarioEngine::SettleRequest& req,
                                       std::vector<std::size_t>& settled_participants_out);
    /// Runs one controller step `p` through `ScenarioEngine`'s two-phase targeted-settle API.
    [[nodiscard]] TickOutcome run_engine_tick(SimulationController& controller, const scenario::Scenario& sc, SimTime p);
    /// Gives the engine the samples and peer disconnects (and the record any ECU events strictly
    /// before `before`, or all if `before` is empty) that have arrived since the last call.
    void drain(std::optional<SimTime> before);
    /// Drains post-settle control-agent samples/availability and settled participants' `<= p`
    /// disconnects without advancing CAN or structured ECU events past `< p`.
    void drain_settled(SimTime p, const std::vector<std::size_t>& settled_participants);
    /// Appends drained peer disconnects into pending_disconnects_ and delivers those with at < *before
    /// (or all pending disconnects if `before` is empty) to ScenarioEngine.
    void drain_disconnects(std::vector<RunSamples::DisconnectEvent> taken, std::optional<SimTime> before);
    /// Drains queued structured ECU events into pending_events_ and flushes events with time < *before
    /// (or all pending events if `before` is empty) into the TimelineRecord (if enabled).
    void drain_events(std::optional<SimTime> before);
    /// Populates the closed TimelineRecord's CAN preview once from CanRingLog at scenario close.
    void populate_can_preview(std::optional<scenario::CanCutoff> cutoff);
    void loop(SimulationController& controller);
    void dynamic_loop(SimulationController& controller);
    void run_dynamic_job(SimulationController& controller);
    void finish_dynamic_job(SimulationController& controller, DynamicScenarioResult res);
    void finish_dynamic(SimulationController& controller, const WatchResult& watched, RunOutcome& outcome);

    const RunContext& ctx_;
    RunOutput& out_;
    RunControl& control_;
    RunSamples& samples_;
    RunCanRecorder& can_recorder_;
    control_silkit::HubTransport* transport_ = nullptr;
    std::chrono::milliseconds step_{}; ///< the controller's step (prepare())
    /// Per participant of the configuration: its place among the scenario's participants (none:
    /// the scenario does not use it). Never written after the constructor (static) or rebuilt per
    /// dynamic scenario on the worker thread.
    std::vector<std::optional<std::size_t>> places_;
    /// Per participant of the configuration: its place among ScenarioEngine::extra_participants()
    /// (set in begin() before the scenario thread starts).
    std::vector<std::optional<std::size_t>> extra_places_;
    std::unique_ptr<ScenarioHubPort> port_;
    /// run --timeline: what the engine notes (made in begin(), before the engine). Touched as
    /// engine_ is: the engine fills it; finish() gives it to the outcome.
    std::shared_ptr<scenario::TimelineRecord> record_;
    /// Drained peer disconnects with at >= the current controller tick, held until a later tick so
    /// delivery at the `< p` virtual-time boundary matches ScenarioEngine::observe(p). Touched as engine_ is.
    std::vector<RunSamples::DisconnectEvent> pending_disconnects_;
    /// Drained ECU events with time >= the current controller tick, held until a later tick so the
    /// scenario's `< p` virtual-time boundary matches ScenarioEngine::observe(p). Touched as engine_ is.
    std::vector<BufferedEvent> pending_events_;
    std::optional<scenario::CanCutoff> can_cutoff_{};
    bool can_handover_ = false;
    bool can_preview_populated_ = false;
    bool uses_availability_ = false; ///< active scenario checks availability (gates AvailabilitySnapshot delivery)
    std::unique_ptr<RunScenarioCanBridge> can_bridge_; ///< touched as engine_ is (window/scenario/main)
    std::optional<SimTime> dynamic_origin_{};          ///< active dynamic scenario origin (worker/main)
    std::optional<SimTime> dynamic_tp_seeded_to_{};    ///< exclusive upper bound already seeded into can_bridge_
    std::unique_ptr<DerivedPluginHost> derived_host_;  ///< outlives engine_; destroyed in reverse load order
    std::unique_ptr<scenario::ScenarioEngine> engine_; ///< the window's thread, then the scenario's, then main
    /// begin() found these and made no engine (the scenario does not begin). Touched as engine_ is.
    std::vector<ScenarioNotObserved> not_observed_;
    std::thread thread_;
    std::atomic<bool> quit_{false}; ///< main: the simulation is over
    std::atomic<bool> over_{false}; ///< the scenario's thread: the scenario is over, stop the simulation
    mutable std::mutex completion_mutex_;
    mutable std::condition_variable completion_changed_;
    std::uint64_t completion_generation_ = 0; ///< guarded by completion_mutex_
    bool action_intake_closed_ = false;       ///< guarded by completion_mutex_
    DroppedPeerOp action_{};                  ///< guarded by completion_mutex_, at most one in flight
    std::optional<ActionResult> action_result_{}; ///< guarded by completion_mutex_
    std::string action_peer_{};               ///< scenario thread only (main thread after join)
    scenario::StepKind action_kind_ = scenario::StepKind::Set; ///< scenario thread only (main thread after join)
    std::optional<SimTime> current_tick_{};   ///< active tick virtual time on scenario thread (for post-commit drain)
    std::mutex error_mutex_;
    std::string thread_error_; ///< guarded by error_mutex_
    /// Dynamic scenario worker queue & results (used only when `ctx_.plan.allow_scenarios`).
    std::mutex queue_mutex_;
    std::condition_variable queue_cv_;
    std::optional<DynamicJob> queued_job_{};            ///< guarded by queue_mutex_
    std::optional<DynamicJob> active_job_{};            ///< worker thread while running, main thread in finish()
    std::vector<DynamicScenarioResult> dynamic_results_{}; ///< worker thread while running, main thread in finish()
};

} // namespace vehicle_sil::runner::detail
