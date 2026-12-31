// SPDX-License-Identifier: MIT
//
// System controller for a coordinated, virtual-time simulation (vehicle_sil::core).
#pragma once

#include "vehicle_sil/core/controller_snapshot.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/real_time_pacer.hpp"
#include "vehicle_sil/core/sim_time.hpp"

#include <silkit/services/orchestration/OrchestrationDatatypes.hpp>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace SilKit::Experimental::Services::Orchestration {
class ISystemController;
} // namespace SilKit::Experimental::Services::Orchestration

namespace vehicle_sil {

namespace runner::detail {
struct TimeCommandsAccess;
} // namespace runner::detail

/// Pausing, stepping and speed control of a coordinated virtual-time simulation (the time gate).
///
/// Pacing and lateness. With a speed, the gate ties virtual time to the wall clock, so that
/// something that runs in real time and does not wait (a device) can be attached. The numbers of
/// TimeState say how well that held; they are defined as follows.
///
/// - Base: a virtual time and the wall-clock time it stands for. It is taken at the first
///   controller step (not when the speed is set before the start), on resume, and when pacing
///   starts; a change of speed keeps the wall-clock time of the next step.
/// - Deadline of a controller step: the wall-clock time its start stands for,
///   base wall + (start - base virtual) / speed. No step begins before its deadline (the gate holds
///   the step before it back until then).
/// - A step begins when the gate has let the step before it go (from then on the participants
///   may run their steps that start up to its start) and the controller has learnt that every
///   participant has finished its steps that start before it. SIL Kit tells it when the
///   participant's thread is free: a participant that goes from one step straight into the next
///   is seen to have finished the first only after the second. A step is therefore never measured
///   as beginning earlier than the participants could begin theirs, but possibly later, by up to
///   the time one step of a participant takes; over a run, `slipped` is exact all the same (the
///   time the run took beyond the time at the speed).
/// - Lateness of a step: when it began, minus its deadline (never below 0). The gate's own late
///   wake-up is part of it: a device cannot tell it from a slow participant (the gate waits with a
///   precise timer instead; TimeState::max_gate_lateness shows what is left of it).
/// - A late step: lateness > late_tolerance. Lateness within the tolerance is made up for by
///   itself: the deadlines stay, and a step whose deadline has passed is not held back.
/// - Slip: a late step is not caught up with. Its start becomes the new base, so the steps after
///   it keep the speed, and all virtual time from then on comes later by its lateness, which is
///   added to TimeState::slipped. (Catching up would run the missed steps at once: periodic
///   messages would leave in a burst, which is further from real time than coming late.) One slow
///   step is therefore one late step, however long it took.
/// - What is counted: every step that began while a base was set, from the first one after the
///   base to the last one, including the step at stop_at. A step that has not begun although its
///   deadline has passed is counted with the lateness it has so far, as if the run ended now:
///   time_state() shows a stall while it lasts, and a run that ends in one (a stop, an abort, a
///   failed participant) keeps it. The numbers stop changing when a stop is requested or the
///   controller's lifecycle leaves Running. Time stood still (paused) is not counted: resume takes
///   a new base.
/// - As fast as possible (speed max): nothing is late, every step is due at once. A step that is
///   overdue when the speed becomes max keeps the lateness it has then and is counted with it
///   when it begins (once); the wall-clock time at max is not lateness. If a speed is set again
///   before it begins, its deadline is the time of that change minus the lateness it kept (this
///   is the one change of speed that moves a deadline: from none to one).
/// - Granularity: the gate aligns the starts of the controller's steps only. A participant's
///   step that starts between two of them at T runs when the gate lets the controller step before
///   it go, which is the deadline of the first controller step at or after T: up to
///   step - gcd(step, the participant's step) later than T, never earlier. A participant whose
///   step is a multiple of the controller's is not affected; use the greatest common divisor of
///   the participants' steps as `step` when a device is attached.
/// - Limit of the measurement: the controller learns that a participant's step has ended when
///   SIL Kit tells it, and a participant that goes straight into its next step tells it only
///   after that one. The lateness of a step can so be measured larger than it was, by up to the
///   real time one step of that participant takes, never smaller. A lateness measured above the
///   tolerance is a late step like any other: the base moves, and the slip is then real. With a
///   participant whose steps overrun, choose late_tolerance as what the device can wait plus
///   the real time one of its steps takes.
struct TimeControlOptions
{
    /// Step of the controller in the time synchronisation. The simulation can stand still only
    /// at multiples of it, and every step adds a round of synchronisation. Must be > 0.
    SimDuration step{std::chrono::milliseconds(10)};
    /// Stand still at T = 0 (after every participant's step at 0) until resume() or run_until().
    bool start_paused = false;
    /// Initial speed (simulation seconds per wall-clock second); empty: as fast as possible.
    std::optional<double> speed{};
    /// Pacing: a controller step that begins more than this after its deadline is late and makes
    /// the simulation slip (see above). Wall-clock time, whatever the speed and the step: small
    /// against the timeouts of a device, large against the jitter of the operating system's
    /// timers. Must not be negative.
    std::chrono::nanoseconds late_tolerance{std::chrono::milliseconds(10)};
};

/// A guarded positive-time step becomes observable once its scenario owner committed the tick.
[[nodiscard]] constexpr bool step_is_settled(SimTime now, bool step_guarded) noexcept
{
    return !step_guarded || now <= SimTime{};
}

/// Where the time gate stands, and how its pacing went (TimeControlOptions has the definitions).
/// See SimulationController::pause().
struct TimeState
{
    /// Start time of the controller's step that runs or ran last; SimTime{} before the first.
    SimTime now{};
    /// The simulation stands still at `now`: every synchronised participant has run (or is
    /// running) its steps that start at or before `now`, and runs none that starts after it.
    bool paused = false;
    /// Set by pause_at() or run_until(): the simulation stands still at the first controller
    /// step at or after it.
    std::optional<SimTime> pause_target{};
    std::optional<double> speed{};
    /// The controller steps that were measured against a deadline (a speed and a base were set),
    /// including one that is overdue now.
    std::uint64_t paced_steps = 0;
    /// The paced steps whose lateness was more than TimeControlOptions::late_tolerance: the number
    /// of slips.
    std::uint64_t late_steps = 0;
    /// The largest lateness of a paced step (also of one within the tolerance).
    std::chrono::nanoseconds max_lateness{0};
    /// The sum of the lateness of the late steps: how much later than at the speed asked for the
    /// simulation has come, in all (but for what is within the tolerance now).
    std::chrono::nanoseconds slipped{0};
    /// The lateness so far of the step that has not begun although its deadline has passed; 0 if
    /// there is none. It is counted in the four numbers above already.
    std::chrono::nanoseconds current_lateness{0};
    /// The largest time by which the gate itself let a paced step go after the step's deadline
    /// (the wake-up of its thread). It is part of the lateness of the step after; it tells the
    /// gate's timer from slow participants.
    std::chrono::nanoseconds max_gate_lateness{0};
    /// Wall-clock time the simulation has stood still (`paused`) in all, up to now.
    std::chrono::nanoseconds paused_for{0};
    /// Wall-clock time the simulation has run for: from the beginning of the first controller step
    /// to the beginning of the one at `now`, without the time it stood still; and on up to now
    /// while the next step is overdue (as fast as possible: whenever the gate holds nothing).
    /// It leaves out the start-up and the shutdown: now / running_for is the speed it ran at.
    std::chrono::nanoseconds running_for{0};
    /// true once the controller's first step has begun (TimeGate::begin_step()).
    bool stepped = false;
    /// true when pause() was called while no step was held; false once ended.
    bool pause_next = false;
    /// true while the current step entered begin_step() under guard_from() and awaits guard release.
    bool step_guarded = false;

    [[nodiscard]] bool settled_paused() const noexcept { return paused && step_is_settled(now, step_guarded); }
};

struct SimulationControllerOptions
{
    std::string participant_name = "SimulationController";
    std::string registry_uri = "silkit://localhost:8500";
    /// As ParticipantRuntimeOptions::participant_configuration.
    std::string participant_configuration = "{}";
    /// As ParticipantRuntimeOptions::listen_on_network.
    std::optional<bool> listen_on_network{};
    /// The participants (other than the controller) that must be present before the
    /// simulation starts. They must use LifecycleMode::Coordinated.
    std::vector<std::string> required_participants;
    /// If set, the controller joins the time synchronisation with a single step of this size
    /// and stops the simulation when virtual time reaches it. At that moment every other
    /// synchronised participant has finished all of its steps before `stop_at`. Must be > 0.
    std::optional<SimDuration> stop_at;
    /// If set, the controller joins the time synchronisation with TimeControlOptions::step and
    /// can pause, step and pace the simulation (pause(), run_until(), set_speed()). With stop_at
    /// as well, the controller stops at its first step at or after stop_at (instead of a step
    /// at stop_at itself).
    std::optional<TimeControlOptions> time_control;
    std::chrono::milliseconds shutdown_timeout{5000};
    /// When true, required_participants are still waited for before start and monitored by
    /// failed_participant(), while only this controller itself is passed to SIL Kit's
    /// SetWorkflowConfiguration() (for autonomous virtual-time participants coordinating their
    /// initial batch preparation through ParticipantRuntimeOptions::wait_for_controller_ready).
    /// Default (false): every required participant is included in the coordinated workflow.
    bool autonomous_participants = false;
};

/// What a start window function is given (SimulationController::set_start_window()).
class StartWindow
{
public:
    /// When SimulationController::start() gives up: return before it.
    [[nodiscard]] std::chrono::steady_clock::time_point deadline() const noexcept { return deadline_; }
    /// true once going on is pointless: a stop was requested, the controller's lifecycle has
    /// ended, or start() has given up. Look at it in every wait and return soon once it is true:
    /// start() waits for the function.
    [[nodiscard]] bool cancelled() const;

private:
    friend class SimulationController;
    StartWindow(std::chrono::steady_clock::time_point deadline, std::function<bool()> cancelled) :
      deadline_(deadline), cancelled_(std::move(cancelled))
    {
    }
    std::chrono::steady_clock::time_point deadline_;
    std::function<bool()> cancelled_;
};

/// Starts and stops a coordinated SIL Kit simulation.
///
/// The controller is itself a coordinated participant: it sets the workflow configuration
/// (the required participants plus itself) once every required participant has connected,
/// which makes all of them start together at virtual time 0. Stopping the controller's
/// lifecycle (stop(), or reaching stop_at) stops every coordinated participant.
///
/// A required participant that fails (a step handler exception, a crash or a lost connection)
/// goes to ParticipantState::Error and possibly on to Shutdown. SIL Kit does not end the
/// simulation then: virtual time simply stops advancing for everyone. Poll
/// failed_participant(), or FailureCheck (failure_check.hpp) for the policy the tools share, and
/// abort() in that case (vehicle_sil_sim_controller does).
///
/// Only one system controller may run per simulation.
class SimulationController
{
public:
    /// Connects to the registry. Throws SilKit::SilKitError on failure, std::invalid_argument
    /// for invalid options.
    explicit SimulationController(SimulationControllerOptions options);
    ~SimulationController();

    SimulationController(const SimulationController&) = delete;
    SimulationController& operator=(const SimulationController&) = delete;
    SimulationController(SimulationController&&) = delete;
    SimulationController& operator=(SimulationController&&) = delete;

    /// Waits until every required participant has connected, publishes the workflow
    /// configuration and waits until the simulation is Running.
    /// Throws std::runtime_error on timeout (naming every required participant that has not
    /// connected). `give_up`: as in ParticipantRuntime::start(), asked while it waits for the
    /// participants to connect and for Running (also during the start window, whose function is
    /// then told to give up and waited for as on a timeout). `timeout` kNoStartLimit: no limit
    /// but `give_up` (the window's StartWindow::deadline() is then the time_point that never
    /// comes: do not add to it or wait until it).
    void start(std::chrono::milliseconds timeout, const std::function<std::string()>& give_up = {});

    /// Sets a function for the window before the start: start() runs it, on a thread of the
    /// controller's (not SIL Kit's, not the caller's), when every required participant and the
    /// controller wait before their first step with their publish/subscribe services connected
    /// (ParticipantRuntime::set_communication_ready_handler_async()), and the simulation starts
    /// when it has returned. What it sends and receives through services of runtime() made before
    /// start() is exchanged with every participant before anyone's step at 0: a write that a
    /// participant accepts there takes effect in its first step.
    ///
    /// The window is part of the start: start()'s timeout covers it (StartWindow::deadline()), the
    /// start() of every participant waits for it, and nothing interrupts the function but itself
    /// (StartWindow::cancelled()). If it throws, the simulation starts all the same and start()
    /// throws std::runtime_error with its message afterwards. It is not called if the window never
    /// opens before start() gives up (a required participant did not get that far); a window that
    /// opens afterwards is completed without it, so that the participants do not stay before their
    /// first step and a stop still ends them in order. start() waits for the function before it
    /// returns or throws (after its timeout: until the function has seen cancelled()), so the
    /// function never runs once start() is over.
    /// Once, before start() (std::logic_error; std::invalid_argument for an empty function).
    void set_start_window(std::function<void(const StartWindow& window)> window);

    /// The required participants that have not connected yet (no lifecycle state seen), in the
    /// order of SimulationControllerOptions::required_participants. Once it is empty, start()
    /// only publishes the workflow configuration and waits for Running. Thread safe.
    [[nodiscard]] std::vector<std::string> missing_participants() const;

    /// Waits until the controller's lifecycle has ended. @returns its final state or nullopt.
    std::optional<SilKit::Services::Orchestration::ParticipantState> wait_until_finished(std::chrono::milliseconds timeout);

    /// Like wait_until_finished(timeout), and also returns nullopt early once `should_wake()`
    /// becomes true (woken promptly via runtime().wake_waiters()).
    std::optional<SilKit::Services::Orchestration::ParticipantState> wait_until_finished(
        std::chrono::milliseconds timeout, const std::function<bool()>& should_wake);

    /// Stops the simulation (all coordinated participants) and waits for the shutdown.
    void stop(std::string_view reason) noexcept;

    /// Aborts the simulation, for example when a participant hangs or failed. Never throws.
    void abort() noexcept;

    /// While the controller is Running and has not been asked to stop: the first monitored required
    /// participant that has left the simulation (Error, or a stopping or terminal state), if any.
    [[nodiscard]] std::optional<std::string> failed_participant() const;

    /// In autonomous_participants mode, atomically checks under `(control_mutex_, peers_mutex_)`
    /// that the controller is Running without stop/failure, no monitored required peer has already
    /// left, `participant` is Running, and `global_stop_pending` (when set) is false, then lifts
    /// `participant`'s required-running monitoring obligation once without restore. Returns the
    /// arbitration outcome without affecting other monitored peers.
    [[nodiscard]] PeerStopAcceptResult accept_individual_stop(
        const std::string& participant, const std::function<bool()>& global_stop_pending = {});

    /// In autonomous_participants mode, verifies controller lifecycle state outside any caller
    /// lock and invokes `with_gate(commit)` so callers holding an external lock (such as
    /// `control::Hub::mutex_`) can bind target-connection checks atomically with the
    /// `(control_mutex_, peers_mutex_)` commitment without calling SIL Kit APIs under that lock.
    /// Returns `std::nullopt` if `with_gate` does not invoke `commit`.
    [[nodiscard]] std::optional<PeerStopAcceptResult> accept_individual_stop_guarded(
        const std::string& participant,
        const std::function<void(const std::function<void()>& commit)>& with_gate,
        const std::function<bool()>& global_stop_pending = {});

    /// In autonomous_participants mode, orders individual stop completion right before committing
    /// `Stopped`/`ForcedStop` against controller stop/failure, other required peer departure, and
    /// `global_stop_pending` (when set) under `(control_mutex_, peers_mutex_)`.
    [[nodiscard]] PeerStopAcceptResult check_individual_stop_commit(
        const std::function<bool()>& global_stop_pending = {}) const;

    /// In autonomous_participants mode, atomically verifies under `(control_mutex_, peers_mutex_)`
    /// that the controller and `participant` are still Running without preceding required failure
    /// or global stop, then sets `participant`'s post-startup `must_stay_running` obligation.
    [[nodiscard]] PeerStopAcceptResult commit_startup_peer_obligation(
        const std::string& participant, bool must_stay_running,
        const std::function<bool()>& global_stop_pending = {},
        bool check_lifecycle_state = true);

    /// In autonomous_participants mode, verifies controller lifecycle state outside any caller
    /// lock and invokes `with_gate(commit)` so callers holding external locks (such as
    /// `HubTransport`'s handler lock and `Hub::mutex_`) can bind target readiness and liveness
    /// checks atomically with the `(control_mutex_, peers_mutex_)` startup obligation commit
    /// without calling SIL Kit APIs under those locks. Returns `ControllerNotRunning` before
    /// invoking `with_gate` if not in autonomous_participants mode or the controller lifecycle is
    /// not Running, and `std::nullopt` if `with_gate` is empty or does not invoke `commit`.
    /// Additional invocations of `commit` inside `with_gate` are no-ops.
    [[nodiscard]] std::optional<PeerStopAcceptResult> commit_startup_peer_obligation_guarded(
        const std::string& participant, bool must_stay_running,
        const std::function<void(const std::function<void()>& commit)>& with_gate,
        const std::function<bool()>& global_stop_pending = {});

    /// Whether `participant` is currently required to stay running by PeerRecord monitoring.
    [[nodiscard]] bool is_peer_required_running(const std::string& participant) const;

    /// Wall-clock time between the controller's step at T = 0 and its step at stop_at, i.e. how
    /// long the simulation took to advance by stop_at (with time_control: including the time it
    /// stood still and was paced; TimeState::running_for leaves the pauses out). Empty until
    /// stop_at has been reached.
    [[nodiscard]] std::optional<std::chrono::nanoseconds> wall_time_to_stop_at() const;

    /// With time_control, the time gate owns the runtime's StepHold: do not call
    /// set_step_hold() or release_step() through it.
    [[nodiscard]] ParticipantRuntime& runtime() noexcept { return *runtime_; }
    [[nodiscard]] const std::vector<std::string>& required_participants() const noexcept
    {
        return options_.required_participants;
    }
    /// Controller step size from TimeControlOptions::step; SimDuration::zero() without time_control.
    [[nodiscard]] SimDuration time_step() const noexcept
    {
        return options_.time_control ? options_.time_control->step : SimDuration::zero();
    }

    // Time gate (only with SimulationControllerOptions::time_control; otherwise each function
    // throws std::logic_error). The controller holds back the completion of one of its steps;
    // SIL Kit then lets no participant begin a step that starts after it (ParticipantRuntime::
    // set_step_hold()). The gate only decides where the simulation stands still and how fast it
    // goes: every participant runs the same steps with the same data as without it.
    // Only participants that take part in the time synchronisation are paused; participants in
    // real time (without virtual time) keep running; and the participants' steps between two
    // controller steps run in a burst, at the deadline of the later one (the gate paces per
    // controller step; TimeControlOptions, "Granularity"). The functions are
    // thread safe and do not wait, so they may also be called from a step of another
    // participant of the same process; wait_until_paused() waits and must not be (the
    // simulation cannot reach the pause while that step runs).

    /// Stands still at the controller step that is being held for pacing, or else at its next
    /// step. Ends a run_until(), step() or pause_at() whose time is still ahead: its target is
    /// gone at once, whether the simulation has not come to stand still yet or stands still
    /// already (a pause_at() ahead that was set while it stood still).
    void pause();
    /// Stands still at the first controller step at or after `t` (at the next one if `t` has
    /// passed). Replaces an earlier target.
    void pause_at(SimTime t);
    /// Runs on (clears the pause target as well).
    void resume();
    /// Runs until the first controller step at or after `t`, then stands still there. If the
    /// simulation stands still at or after `t`, it stays there.
    void run_until(SimTime t);
    /// run_until(now + d), with `now` of time_state() read under the same lock. Requires
    /// an actual settled pause (TimeState::settled_paused()) without a future pause target
    /// (`pause_target > now`), while the simulation is not stopping or finished (else throws
    /// std::logic_error without changing state). d > 0 (std::invalid_argument).
    void step(SimDuration d);
    /// Simulation seconds per wall-clock second within [RealTimePacer::kMinFactor, kMaxFactor]
    /// (std::invalid_argument), or empty for as fast as possible. Like
    /// VirtualTimeOptions::real_time_factor, it only holds steps back: it cannot make the
    /// slowest participant faster. Setting the same speed again has no effect; a step held for
    /// pacing keeps the part of its wait that has passed; between two steps the next one keeps its
    /// deadline (and the lateness it has), and the new speed counts from there. Pacing starts
    /// anew on resume.
    void set_speed(std::optional<double> speed);
    /// `paused` is false once the lifecycle has ended. The pacing numbers are as if the run ended
    /// now (they include a step that is overdue), and stay as they were when a stop was requested
    /// or the lifecycle left Running.
    [[nodiscard]] TimeState time_state() const;
    /// Waits until the simulation stands still, or the lifecycle ended, or the timeout expires.
    /// @returns the time at which it stands still, or nullopt (also once the lifecycle ended).
    std::optional<SimTime> wait_until_paused(std::chrono::milliseconds timeout);

    /// The guard: a second hold beside pause and pacing, for one owner that must do something
    /// between two steps of the controller at exact virtual times (vehicle_sil_launch's scenario).
    /// The controller's steps that start at or after `t` are held back (also one that is held now
    /// for pacing or a pause) until the guard is moved beyond them or cleared (empty). While the
    /// step at P is held, the simulation stands at P as in a pause (TimeState::paused is about
    /// pause only and stays false): every synchronised participant has run, or is running, its
    /// steps that start at or before P, and none runs a step that starts after P; so what the
    /// owner hands a participant now for a time after P is there before that participant's step
    /// at that time. The guard does not change the deadlines of the pacing: the time the owner
    /// takes beyond a step's deadline makes the next step late like a slow participant does (it is
    /// counted when that step begins: while the guard holds a step, time_state() shows no step as
    /// overdue, and a run that ends there has none). The
    /// step at or after stop_at is never held (the simulation stops there). Thread safe; does not
    /// wait. May be called before start(): the step at 0 is then held from the beginning.
    /// Clears/sets the guard at `t` (empty clears).
    void guard_from(std::optional<SimTime> t);
    /// Clears a startup step-0 guard when entering Running, rebasing unpaused step-0 pacing so
    /// pre-Running startup verification wall time is never counted as step lateness.
    void release_startup_guard();
    /// Atomically pauses the time gate while held by the guard (scenario-to-manual handover).
    /// @returns false if no time_control, stop requested, not Running, a required participant
    /// failed, or the gate is already ended / not held / not guarded.
    [[nodiscard]] bool pause_for_handover();
    /// Outcome of wait_guarded_result().
    struct GuardWaitResult
    {
        enum class Status
        {
            Guarded,  ///< a step is held for the guard (time is its start time)
            TimedOut, ///< timeout expired before a step was held
            Ended,    ///< a stop was requested or the lifecycle ended: no step will be held
        };
        Status status = Status::TimedOut;
        std::optional<SimTime> time{};
    };

    /// Waits until a step is held for the guard, or the lifecycle ended, or the timeout expires.
    /// @returns the start time of the held step, or nullopt (also once the lifecycle ended). Not
    /// from a step (see wait_until_paused()).
    std::optional<SimTime> wait_guarded(std::chrono::milliseconds timeout);
    /// Like wait_guarded(), distinguishing a timeout from the end of the simulation.
    GuardWaitResult wait_guarded_result(std::chrono::milliseconds timeout);

    /// Sets an observer called (without holding the gate's lock) whenever the time gate's state
    /// changes or ends. Must be short, must not call back into this controller, and must not throw.
    /// Pass an empty function to clear. Thread safe.
    void set_gate_observer(std::function<void()> observer);

    /// Sets a hook invoked before SIL Kit Stop/Abort is delivered to participants (stop_at reached,
    /// stop(), runtime().request_stop(), abort(), or lifecycle leaving Running). May be called
    /// more than once during shutdown (including from ~SimulationController()); the hook must be
    /// idempotent, short, must not call back into this controller, and must not throw. Clear with
    /// an empty function before destroying any object captured by reference. Thread safe.
    void set_before_stop(std::function<void()> hook);

private:
    friend struct runner::detail::TimeCommandsAccess;
    struct Gate;
    struct Window;
    /// Whether this controller uses the T + 1 ns stop-sync step for scheduled stop_at.
    [[nodiscard]] bool uses_stop_sync_step() const noexcept;
    /// Whether control commands must treat this controller as stopping (T + 1 ns mode active
    /// and published virtual time has reached stop_at).
    [[nodiscard]] bool stop_sync_cutoff_reached() const noexcept;
    /// Compete with F without stopping the runtime: RunWatch must still check required peers.
    /// False if the scheduled stop already won.
    bool cancel_stop_sync() noexcept;
    /// A final step can precede a blocked shutdown. Use the local lifecycle observation.
    [[nodiscard]] bool shutdown_by(std::chrono::steady_clock::time_point deadline) const
    {
        const std::lock_guard lock(runtime_->peers_mutex_);
        return runtime_->shutdown_at_ && *runtime_->shutdown_at_ <= deadline;
    }
    [[nodiscard]] Gate& gate() const;
    /// Waits until every gate observer wake scheduled at or before this call has finished running
    /// (or been superseded by a newer gate transition that notified observers). Thread safe.
    [[nodiscard]] bool wait_gate_observer_settled(std::chrono::milliseconds timeout) const;
    /// The thread of the start window: waits for the window, runs the function, completes.
    void run_window(std::chrono::steady_clock::time_point deadline);
    /// Tells the window's function to give up and waits for it (not for the thread).
    void cancel_window() noexcept;
    /// Ends the window's thread (the controller goes).
    void end_window() noexcept;
    /// The StepHold of the runtime (SIL Kit thread).
    bool hold_step(SimTime now, SimDuration step);
    void run_gate();
    /// The pacing numbers stop here (a stop was requested, or the lifecycle left Running).
    void end_gate() noexcept;
    void notify_before_stop() noexcept;

    SimulationControllerOptions options_;
    /// Only with time_control. Before runtime_, so that it outlives it: the runtime's handlers
    /// (the step, the hold, the stop observer) use it.
    std::unique_ptr<Gate> gate_;
    /// Only with set_start_window(). Before runtime_ as well: the runtime's handler uses it.
    std::unique_ptr<Window> window_;
    /// Before runtime_, so the stop observer can invoke it throughout runtime_'s lifetime.
    std::mutex before_stop_mutex_;
    std::function<void()> before_stop_;
    std::unique_ptr<ParticipantRuntime> runtime_;
    SilKit::Experimental::Services::Orchestration::ISystemController* system_controller_ = nullptr;
    std::atomic<std::int64_t> wall_start_ns_{-1};
    std::atomic<std::int64_t> wall_stop_ns_{ParticipantRuntime::kStopAtPending};
};

/// Extracts the observable time view of `controller`.
/// `holding`: the run is holding before its first step (stands still at 0 unless already finished).
/// `ended`: produces the final ended view (clamping `now` to `runtime().now()`, clearing paused/pause_target/running).
[[nodiscard]] TimeView time_view_of(SimulationController& controller, bool holding = false, bool ended = false);

/// Returns each required participant of `controller` and its SIL Kit lifecycle state ("" if not seen yet).
[[nodiscard]] std::vector<std::pair<std::string, std::string>> simulation_participants_of(SimulationController& controller);

/// The first required participant that has left the running simulation, with its state; empty if none.
[[nodiscard]] std::optional<LeftParticipant> left_participant_of(SimulationController& controller);

/// Re-reads connected participants' lifecycle statuses from SIL Kit for `controller`.
void refresh_peer_statuses(SimulationController& controller);

/// Extracts a complete snapshot of `controller` (time, participants, left_participant).
[[nodiscard]] ControllerSnapshot controller_snapshot_of(SimulationController& controller, bool holding = false,
                                                        bool ended = false);

} // namespace vehicle_sil
