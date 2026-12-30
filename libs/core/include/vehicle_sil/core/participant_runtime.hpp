// SPDX-License-Identifier: MIT
//
// RAII owner of one SIL Kit participant and its lifecycle (vehicle_sil::core).
#pragma once

#include "vehicle_sil/core/participant_configuration.hpp"
#include "vehicle_sil/core/real_time_pacer.hpp"
#include "vehicle_sil/core/sim_time.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/services/orchestration/OrchestrationDatatypes.hpp>
#include <silkit/services/orchestration/fwd_decl.hpp>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil {

/// ParticipantRuntime::start() timed out: the participant did not reach Running in time (in
/// Coordinated mode: no controller started the simulation, or a required participant is
/// missing).
class StartTimeoutError : public std::runtime_error
{
public:
    using std::runtime_error::runtime_error;
};

/// create_participant() (and so the ParticipantRuntime constructor) gave up: the registry still
/// refused the name as in use when the wait ran out. A SilKit::ProtocolError, so a handler of that
/// type or of std::exception gets it as well. The message is SIL Kit's, with the time waited and
/// what it may mean.
class NameInUseError : public SilKit::ProtocolError
{
public:
    using SilKit::ProtocolError::ProtocolError;
};

/// As the timeout of ParticipantRuntime::start() and SimulationController::start(): no limit of
/// its own; the caller's `give_up` decides when to stop waiting.
inline constexpr std::chrono::milliseconds kNoStartLimit = std::chrono::milliseconds::max();

/// How the participant's lifecycle is started and stopped.
enum class LifecycleMode
{
    /// Starts on its own, without a system controller (SIL Kit OperationMode::Autonomous).
    Autonomous,
    /// Starts and stops together with the other required participants, coordinated by a system
    /// controller (vehicle_sil::SimulationController). With virtual time, every coordinated
    /// participant starts at T = 0 (SIL Kit OperationMode::Coordinated).
    Coordinated,
};

/// Joins the SIL Kit virtual time synchronisation (ITimeSyncService).
struct VirtualTimeOptions
{
    /// Fixed step size of this participant. Participants may use different step sizes; SIL Kit
    /// lets a participant execute the step for time T only when every other synchronised
    /// participant has finished all its steps before T.
    SimDuration step{std::chrono::milliseconds(1)};

    /// Couples simulation time to the wall clock: simulation seconds per wall-clock second
    /// (1.0 real time, 4.0 four times faster, 0.5 half speed). Empty: as fast as possible.
    /// Implemented by holding each step (RealTimePacer), so it slows the whole simulation down
    /// to at most this speed; it cannot make a slower participant faster.
    std::optional<double> real_time_factor{};

    /// The step handler runs only for steps that start before `end`. Later steps still take
    /// part in the synchronisation (and in pacing), but do nothing. This makes the last handled
    /// step independent of when the system controller's stop reaches the participant. Empty:
    /// every step is handled.
    std::optional<SimTime> end{};
};

/// SilKit::CreateParticipant(), tried again for up to `name_in_use_wait` while the registry refuses
/// the name as in use ("A participant with the same name ... already exists"): the registry may not
/// yet have seen the end of an earlier participant with this name (a process restarted at once;
/// over a network it takes longer). After that, NameInUseError (a SilKit::ProtocolError) with SIL
/// Kit's message, the time waited and what it may mean. Tried again once, after a line on
/// std::cerr, when joining timed out waiting for replies from known participants (a participant
/// that had just ended may still be on the registry's list, see docs/dependencies.md); a second
/// such timeout is a SilKit::ProtocolError with SIL Kit's message and what it may mean. The join
/// retry does not extend `name_in_use_wait`. Other failures are thrown at once; a negative wait is
/// std::invalid_argument. ParticipantRuntime uses it; so can a program that makes its own SIL Kit
/// participants.
[[nodiscard]] std::unique_ptr<SilKit::IParticipant> create_participant(
    std::shared_ptr<SilKit::Config::IParticipantConfiguration> config, const std::string& name,
    const std::string& registry_uri, std::chrono::milliseconds name_in_use_wait);

struct ParticipantRuntimeOptions
{
    std::string participant_name;
    std::string registry_uri = "silkit://localhost:8500";
    /// SIL Kit participant configuration as YAML or JSON text (of a file:
    /// participant_configuration_from_file()). "{}": the defaults. Otherwise the participant
    /// is made with this one and vehicle-sil's defaults for what it leaves out; one that names
    /// another participant or registry, or asks for dynamic simulation steps, is
    /// std::invalid_argument in the constructor (merged_participant_configuration()).
    std::string participant_configuration = "{}";
    /// With the defaults: true listens on every address even when registry_uri is a loopback
    /// address, false does not, empty leaves it to kListenOnNetworkVariable
    /// (default_participant_configuration()).
    std::optional<bool> listen_on_network{};
    /// Upper bound for stop() and the destructor to wait for the lifecycle to shut down.
    std::chrono::milliseconds shutdown_timeout{5000};
    /// How long the constructor tries again while the registry refuses the name as in use ("A
    /// participant with the same name ... already exists"): the registry may not yet have seen the
    /// end of an earlier participant with this name (a process restarted at once). After that, the
    /// refusal is thrown with the time waited. Negative: std::invalid_argument.
    std::chrono::milliseconds name_in_use_wait{5000};
    LifecycleMode lifecycle_mode = LifecycleMode::Autonomous;
    /// Empty: no time synchronisation; the participant runs in wall-clock time.
    std::optional<VirtualTimeOptions> virtual_time{};
    /// Opt-in initial-batch preparation hold for Autonomous virtual-time participants: holds
    /// SIL Kit's asynchronous CommunicationReady until the named controller participant reaches
    /// ReadyToRun or Running, then completes once. Empty (default): disabled.
    /// Only valid with LifecycleMode::Autonomous and virtual_time set (std::invalid_argument otherwise).
    std::optional<std::string> wait_for_controller_ready{};
};

/// Called once per simulation step with the step's start time and size. It runs on a SIL Kit
/// thread and blocks the time synchronisation: virtual time does not advance until it returns,
/// and no other SIL Kit handler of this participant runs meanwhile. Messages it sends are
/// stamped with `now` and delivered when it returns.
using StepHandler = std::function<void(SimTime now, SimDuration step)>;

/// Decides, once per step after the step handler (and pacing), whether the participant holds
/// back the completion of the step: true holds it until ParticipantRuntime::release_step().
using StepHold = std::function<bool(SimTime now, SimDuration step)>;

/// What this participant currently knows about another participant.
struct PeerStatus
{
    /// Last lifecycle state the peer published. SIL Kit keeps the last status as history, so
    /// a participant that joins late still learns the current state of earlier participants.
    /// If a peer with a started lifecycle disconnects without shutting down, SIL Kit reports it
    /// as ParticipantState::Error ("Connection Lost").
    std::optional<SilKit::Services::Orchestration::ParticipantState> state;
};

/// true when the peer is running.
[[nodiscard]] bool is_running(const PeerStatus& status) noexcept;

/// true when the peer has left the simulation: it reached a stopping or terminal lifecycle state
/// (Stopping, Stopped, Error, ShuttingDown, Shutdown, Aborting), including a lost connection.
[[nodiscard]] bool has_finished(const PeerStatus& status) noexcept;

/// Result of arbitrating an individual cooperative stop against current PeerRecord monitoring
/// obligations under ParticipantRuntime::peers_mutex_.
enum class PeerStopAcceptStatus
{
    Accepted,             ///< target was Running, no required peer failed; target's must_stay_running cleared
    ControllerNotRunning, ///< controller is stopping, not Running, or not in autonomous_participants mode
    OtherRequiredFailed,  ///< another monitored required peer already finished (failed_peer names it)
    TargetAlreadyLeft,    ///< monitored required target already finished (failed_peer names it)
    TargetNotRunning,     ///< target is not currently Running
};

struct PeerStopAcceptResult
{
    PeerStopAcceptStatus status = PeerStopAcceptStatus::TargetNotRunning;
    std::string failed_peer{};
};

/// Owns a SIL Kit participant, its lifecycle and, optionally, its time synchronisation.
///
/// This class is protocol independent: it knows nothing about CAN, LIN or J1939. Bus controllers
/// are created by the caller through participant() (e.g. IParticipant::CreateCanController).
///
/// Usage: construct (connects to the registry), create the bus controllers the participant needs
/// through participant(), then call start(). Controllers created before start() have their
/// subscriptions acknowledged by connected peers once start() returns, so traffic sent after
/// start() is not lost to a late subscription.
///
/// With ParticipantRuntimeOptions::virtual_time, the participant joins the SIL Kit time
/// synchronisation with a fixed step. set_step_handler() must be called before start(). The
/// simulation logic then runs in the step handler; wait_until_finished() waits for the end of
/// the simulation. Exceptions thrown by the step handler are caught: the participant reports
/// a SIL Kit error and goes to Error, and step_error() returns the message. The same happens,
/// without the handler being called, when SIL Kit gives a step of another size than
/// VirtualTimeOptions::step (dynamic simulation steps, which the default configuration turns
/// off). Virtual time then
/// stops advancing for everyone until the system controller aborts or stops the simulation
/// (see SimulationController::failed_participant()).
///
/// The destructor stops the lifecycle and disconnects. Anything that holds a pointer to a
/// controller of this participant (e.g. vehicle_sil::can::SilKitCanPort, vehicle_sil::lin::LinMaster)
/// must be closed or destroyed first.
class SimulationController;

class ParticipantRuntime
{
public:
    /// Connects to the registry (see ParticipantRuntimeOptions::name_in_use_wait). Throws
    /// SilKit::SilKitError (or a subclass) on failure.
    explicit ParticipantRuntime(ParticipantRuntimeOptions options);
    ~ParticipantRuntime();

    ParticipantRuntime(const ParticipantRuntime&) = delete;
    ParticipantRuntime& operator=(const ParticipantRuntime&) = delete;
    ParticipantRuntime(ParticipantRuntime&&) = delete;
    ParticipantRuntime& operator=(ParticipantRuntime&&) = delete;

    [[nodiscard]] const std::string& name() const noexcept { return options_.participant_name; }
    [[nodiscard]] SilKit::IParticipant& participant() noexcept { return *participant_; }

    /// Sets the step handler. Only with virtual time, and only before start(); otherwise
    /// throws std::logic_error.
    void set_step_handler(StepHandler handler);

    /// Sets a handler that SIL Kit calls once, on its own thread, when this participant's
    /// subscriptions with all connected participants are established and before the first step.
    /// Use it for controller initialisation that the other participants must see, such as
    /// ILinController::Init(). Not called once stop() has returned (see stop()). Only before
    /// start(); otherwise throws std::logic_error.
    void set_communication_ready_handler(std::function<void()> handler);

    /// Adds a handler for the same moment: SIL Kit's CommunicationReady, on its own thread, before
    /// the first step. The added handlers run in the order added, before the one of
    /// set_communication_ready_handler() or set_communication_ready_handler_async() (which this
    /// does not replace, nor they it). For what each controller needs there, without one place
    /// that knows them all: `runtime.add_communication_ready_handler([&port] { port.start(); })`
    /// for a vehicle_sil::can::SilKitCanPort. What the handler uses must live until stop() has
    /// returned (or the ParticipantRuntime is destroyed): no handler is called after that, also
    /// when the lifecycle lives on (see stop()). An exception from an added handler is
    /// reported as a failure of the participant (report_failure(), "CommunicationReady handler
    /// failed: ..."); the handlers after it still run. Only before start(); otherwise throws
    /// std::logic_error.
    void add_communication_ready_handler(std::function<void()> handler);

    /// Like set_communication_ready_handler(), but the participant stays where the handler found
    /// it (CommunicationInitialized) after the handler has returned, until
    /// complete_communication_ready(). A Coordinated participant gets there when every required
    /// participant has: all of them then wait before their first step, their publish/subscribe
    /// services are connected, and this participant can exchange messages with them (the handler
    /// itself must return at once: SIL Kit delivers nothing while it runs). Nobody's first step
    /// runs before the completion, so start() of every participant waits for it: complete in
    /// every case, also when what the window was for failed. If the window would open once stop()
    /// has returned, the handler is not called and the runtime completes the window itself.
    /// Replaces set_communication_ready_handler(). Only before start(); otherwise throws
    /// std::logic_error.
    void set_communication_ready_handler_async(std::function<void()> handler);

    /// Lets the lifecycle go on after the handler of set_communication_ready_handler_async().
    /// Thread safe; not from within that handler (from the thread it woke instead).
    /// @returns false if there is nothing to complete: the handler has not been called (yet), or
    /// it was completed already.
    bool complete_communication_ready() noexcept;

    /// Sets an observer of the other participants' (and this one's) lifecycle states: called with
    /// the participant's name and its status whenever peer_status() of it changes, on the thread
    /// where that is learnt (the SIL Kit thread, or a thread that re-reads the statuses:
    /// wait_for_peer(), refresh_peer_statuses()), one call at a time, possibly again with the
    /// same state. It must be short, must not call into this runtime except peer_status(), and
    /// must not throw. Only before start(); otherwise throws std::logic_error.
    void set_peer_status_observer(std::function<void(const std::string& participant, const PeerStatus& status)> observer);

    /// Sets a StepHold. While this participant holds a step that starts at P, it does not
    /// announce its next step, so every other synchronised participant runs its steps that start
    /// at or before P and none that starts after P: the simulation stands still at P. Holding
    /// costs no thread: the SIL Kit thread stays free (statuses and a stop still arrive), and
    /// SIL Kit's health check does not time a held step.
    /// The hold runs on the SIL Kit thread, like the step handler; it must not call
    /// release_step() or stop() itself (request_stop() is fine). It is not called once a stop was requested, after a step handler
    /// failure, or once stop() has returned (stop() waits for a hold that is deciding); the step
    /// completes then. If it throws, the step completes. It is called for the steps at or after
    /// VirtualTimeOptions::end as well (they still take part in the synchronisation).
    /// Only with virtual time, and only before start(); otherwise throws std::logic_error.
    void set_step_hold(StepHold hold);

    /// Sets an observer of the end of this participant's run. It is called when a stop is
    /// requested (stop(), request_stop()) and when this participant's lifecycle is seen in a state
    /// after Running (has_finished()), on the thread where that happens (the SIL Kit thread too),
    /// possibly more than once, and one call at a time. It must not call into this runtime and
    /// must not throw. Only before start(); otherwise throws std::logic_error.
    void set_stop_observer(std::function<void()> observer);

    /// Completes the step that the StepHold held back; does nothing if none is held. Thread safe
    /// (not from within the StepHold). A stop does not need it: stop() and request_stop() end a
    /// simulation that stands still. Must not be called once the destructor has begun.
    void release_step() noexcept;

    /// Starts the lifecycle and waits until this participant is Running (or was: a short
    /// simulation may have ended already when it looks). When it returns, state() says Running
    /// or a later state, never one before Running. In Coordinated mode that requires the
    /// system controller and all other required participants.
    /// Throws StartTimeoutError (a std::runtime_error) on timeout, std::runtime_error if the
    /// lifecycle fails, std::logic_error if virtual time is used without a step handler.
    /// An Error that SIL Kit publishes for this participant before it begins to run is such a
    /// failure whatever the state is afterwards (SIL Kit may go on from it, see "Known upstream
    /// bugs" in docs/dependencies.md): start() throws, and the step handler is not called.
    /// `give_up`, if set, is asked while it waits (on the calling thread, every few milliseconds):
    /// a non-empty answer ends the wait at once with std::runtime_error that has the answer (for
    /// a required participant that has gone, which the lifecycle would wait for until the
    /// timeout, or for limits of the caller's own). An answer that comes when this participant
    /// has begun meanwhile (its first step or SIL Kit's starting handler has run) is not taken:
    /// the simulation did start, however it looks to the caller by now (a short one may be over),
    /// and start() returns as above. `timeout` kNoStartLimit: no limit but `give_up`.
    void start(std::chrono::milliseconds timeout, const std::function<std::string()>& give_up = {});

    /// Stops the lifecycle and waits (bounded by shutdown_timeout) for it to shut down.
    /// In Coordinated mode this stops the whole simulation. Once it returns, the step handler is
    /// not running and is never called again, so objects it uses may be destroyed; a handler
    /// that is running when stop() is called is waited for (without a bound), and no handler
    /// starts after that. The same holds for the CommunicationReady handlers (set, added and
    /// asynchronous): one that runs is waited for, and none is called once stop() has returned.
    /// That matters after a start that failed before Running (a timeout, `give_up`): SIL Kit takes
    /// no stop there, so the lifecycle lives on until the ParticipantRuntime is destroyed and gets
    /// to CommunicationReady if the participants it waited for come after all. It then goes on
    /// without the handlers (no controller is started; no step runs either) to where the stop
    /// reaches it. While stop() still waits for the shutdown, the handlers are called as usual.
    /// Safe to call more than once, but not from two threads at the same time; never throws. Must
    /// not be called from a SIL Kit handler, the CommunicationReady handlers among them: it would
    /// wait for itself (use request_stop() there).
    /// After a failure (of the step handler, or report_failure()), the stop goes to the lifecycle
    /// only once the participant is in Error, so that the others see the failure and not an
    /// ordinary stop. The wait for the Error and the wait for the shutdown share one
    /// shutdown_timeout; if the Error has not come by then, the stop goes out anyway. A stop or
    /// abort that another participant (the controller) gives first is not held back: the
    /// participant then may stop (Stopping, Stopped) before it is in Error, or never be in Error.
    /// After a start that failed by an Error before the participant began to run, the wait also
    /// ends once the lifecycle is in Shutdown: SIL Kit may then never complete the shutdown (see
    /// patch 0006 in docs/dependencies.md).
    void stop(std::string_view reason) noexcept;

    /// Asks the lifecycle to stop without waiting. Callable from any thread, including the step
    /// handler. In Coordinated mode this stops the whole simulation. Never throws. Pacing
    /// (real_time_factor) is off from then on. A request made before the lifecycle runs (before
    /// start(), or while it waits for the other participants) is kept and delivered when the
    /// lifecycle can take it: with virtual time at the first step (which then still runs; it needs
    /// every synchronised participant to have started its time), otherwise when start() sees
    /// Running. SIL Kit itself ignores a stop before Running. A request made while the step
    /// handler runs (from the handler too) is delivered when the handler has returned. In Error
    /// it is delivered at once; after a failure (see stop()) it is delivered only once the
    /// participant is in Error. A request that arrives before a failure (before the failing step
    /// handler started, before report_failure()) is an ordinary stop. Only the first reason is
    /// kept.
    void request_stop(std::string_view reason) noexcept;

    /// Waits until the lifecycle has shut down or is in Error, or the timeout expires.
    /// SIL Kit keeps a participant in Error until it is stopped; stop() (or the destructor)
    /// then shuts it down.
    /// @returns Shutdown or Error, or nullopt on timeout or if start() was never called.
    /// Thread safe against stop() on another thread.
    std::optional<SilKit::Services::Orchestration::ParticipantState> wait_until_finished(std::chrono::milliseconds timeout);

    /// Like wait_until_finished(timeout), and also returns nullopt early once `should_wake()`
    /// becomes true (woken promptly when another thread calls wake_waiters()). Checks finished
    /// state before `should_wake()`, so an already-finished lifecycle is still reported.
    /// `should_wake` is called without holding internal locks.
    std::optional<SilKit::Services::Orchestration::ParticipantState> wait_until_finished(
        std::chrono::milliseconds timeout, const std::function<bool()>& should_wake);

    /// Wakes threads blocked in wait_until_finished(timeout, should_wake). Thread safe;
    /// must NOT be called from a signal handler or console control handler (takes a mutex).
    void wake_waiters() noexcept;

    [[nodiscard]] bool uses_virtual_time() const noexcept { return time_sync_ != nullptr; }

    /// Fixed virtual-time step size when uses_virtual_time() is true; SimDuration::zero() otherwise.
    [[nodiscard]] SimDuration virtual_time_step() const noexcept
    {
        return options_.virtual_time ? options_.virtual_time->step : SimDuration::zero();
    }

    /// Start time of the step that is running or ran last; SimTime{} before the first step.
    [[nodiscard]] SimTime now() const noexcept { return SimTime{SimDuration{now_ns_.load(std::memory_order_acquire)}}; }

    /// Number of steps whose handler completed without an exception (steps at or after
    /// VirtualTimeOptions::end are not counted).
    [[nodiscard]] std::uint64_t steps_completed() const noexcept { return steps_completed_.load(std::memory_order_acquire); }

    /// Atomically claims first-arrival stop ownership only if the lifecycle has not finished and
    /// no prior stop request or failure has been recorded. Used by autonomous managed children to
    /// arbitrate cooperative shutdown (controller end or dedicated stdin EOF) against concurrent
    /// self-stop, direct SIGTERM, or failure without a check-then-stop gap.
    [[nodiscard]] bool try_claim_stop(std::string_view reason) noexcept;

    /// true once request_stop() has been called, or stop() after start(). Thread safe.
    [[nodiscard]] bool stop_requested() const;

    /// True if this runtime recorded a local failure, including report_failure()
    /// outside the step handler. A controller abort alone does not set it.
    [[nodiscard]] bool has_failed() const;

    /// Message of the exception that the step handler threw, empty if none.
    [[nodiscard]] std::string step_error() const;

    /// Reports a failure of this participant found outside the step handler (a real-time
    /// driver's step, for example): the lifecycle goes to Error, as after a failed step handler
    /// (SIL Kit does not end the simulation; the system controller has to abort it), and stop()
    /// and request_stop() wait for that Error. Only the first failure (this or the step
    /// handler's) is reported. Callable from any thread, but not once the destructor has begun.
    /// Before start() it does nothing (SIL Kit would ignore the error). In a CommunicationReady
    /// handler and after it, the failure is reported at once, also when start() is not yet back
    /// from starting the lifecycle (SIL Kit calls the handler only after the lifecycle was
    /// started). Any other call made while start() is starting the lifecycle is kept, and
    /// reported by start() or when SIL Kit calls the CommunicationReady handler, whichever comes
    /// first.
    /// Never throws.
    /// step_error() does not change.
    void report_failure(std::string_view reason) noexcept;

    /// true once start() has been called (whether or not it succeeded). Thread safe.
    [[nodiscard]] bool started() const noexcept { return lifecycle_started_.load(std::memory_order_acquire); }

    [[nodiscard]] SilKit::Services::Orchestration::ParticipantState state() const;

    [[nodiscard]] PeerStatus peer_status(const std::string& participant_name) const;
    /// This runtime's virtual time at the first Running observation since the last status clear.
    /// A short run can already have reached Shutdown when the startup result is recorded.
    [[nodiscard]] std::optional<SimTime> peer_first_running(const std::string& participant_name) const;
    /// Whether SIL Kit's system monitor currently reports `participant_name` as connected.
    [[nodiscard]] bool is_peer_connected(const std::string& participant_name) const noexcept;
    /// Positive confirmation that `participant_name` is disconnected from SIL Kit: returns true
    /// iff `monitor_` is valid, `IsParticipantConnected(participant_name)` succeeds without
    /// throwing and returns false, AND the tracked `PeerStatus` is not Running. Any null monitor
    /// or query exception returns false (unconfirmed).
    [[nodiscard]] bool is_peer_disconnected_confirmed(const std::string& participant_name) const noexcept;
    /// Clears stale terminal peer status for `participant_name` before spawning a new generation
    /// with the same name. Strict precondition: caller MUST invoke ONLY after OS child reaping and
    /// `is_peer_disconnected_confirmed(participant_name)` have succeeded, and strictly BEFORE
    /// spawning the next generation (never from inside `is_peer_disconnected_confirmed()`).
    /// Snapshots `PeerRecord` under `peers_mutex_`, queries SIL Kit disconnect confirmation
    /// outside `peers_mutex_`, and re-validates under `peers_mutex_` before clearing. Refuses
    /// empty, self, non-terminal/active, monitor-connected, concurrently updated, or
    /// still-required (`must_stay_running`) peers without touching any other peer's state or
    /// obligations; resets only that name's status, Running observation and entry time, bumps
    /// `peer_generation_`, and notifies `peers_cv_` when non-empty state was cleared. Returns true
    /// if cleared, already empty, or absent.
    [[nodiscard]] bool clear_disconnected_peer_status(const std::string& participant_name);
    /// The names of the participants peer_status() knows a state of (this one's too), in order.
    [[nodiscard]] std::vector<std::string> peer_names() const;

    /// A generation of the observed peer states. Read before checking the states, then pass it
    /// to wait_for_peer_change() so a change during the check cannot be missed. Thread safe.
    [[nodiscard]] std::uint64_t peer_generation() const;
    /// Wait until a peer state changes since `generation`, or until `deadline`. Thread safe;
    /// must not be called from a SIL Kit handler. The caller must recheck its own conditions.
    bool wait_for_peer_change(std::uint64_t generation, std::chrono::steady_clock::time_point deadline) const;

    /// Re-reads the statuses SIL Kit's system monitor knows, so that peer_status() also reports
    /// one whose notification was missed (see resync_peers()). Thread safe (callers take turns,
    /// also with wait_for_peer()). Must not be called from a SIL Kit handler.
    void refresh_peer_statuses() { resync_peers(); }
    /// Blocks until `predicate(peer_status(name))` holds or the timeout expires.
    /// While waiting it periodically re-reads the statuses SIL Kit knows (see resync_peers()).
    /// Must not be called from a SIL Kit handler.
    /// @returns true if the predicate holds.
    bool wait_for_peer(const std::string& participant_name,
                       const std::function<bool(const PeerStatus&)>& predicate,
                       std::chrono::milliseconds timeout);

private:
    friend class SimulationController;
    /// The controller's stop_at slot is open until either F records T's wall time or
    /// the launcher reserves the end for an accepted Stop. Neither negative value is a time.
    static constexpr std::int64_t kStopAtPending = -1;
    static constexpr std::int64_t kStopAtCancelled = -2;
    /// Claims the first stop reason under control_mutex_. When `reject_if_failed` is true, also
    /// returns false if a failure has already been reported. When `wall_stop_ns` is non-null and
    /// still pending, this call claims the stop and stores `stop_wall_ns` into `*wall_stop_ns` under control_mutex_
    /// so concurrent abort()/stop() callers observe a consistent claim-and-timestamp pair.
    bool claim_stop_reason(std::string_view reason, bool reject_if_failed,
                           std::atomic<std::int64_t>* wall_stop_ns = nullptr,
                           std::int64_t stop_wall_ns = -1) noexcept;
    /// Controller-only (called from the F = T + 1 ns stop-sync callback under step_gate_):
    /// claims a scheduled stop only if lifecycle is Running and no prior stop, abort, or failure
    /// occurred, stores `stop_wall_ns` into `wall_stop_ns` under control_mutex_, then notifies
    /// observers and delivers stop outside control_mutex_.
    bool request_scheduled_stop(std::string_view reason, std::atomic<std::int64_t>& wall_stop_ns,
                                std::int64_t stop_wall_ns) noexcept;
    /// Controller-only (called from SimulationController::abort() before AbortSimulation()):
    /// synchronously marks stop delivered and claims the stop slot so a concurrent F = T + 1 ns
    /// stop-sync callback cannot claim a scheduled stop or send a competing lifecycle Stop().
    void mark_aborted() noexcept;
    /// Gives a requested stop to the lifecycle once it can take it (Running, Paused, Error). A
    /// request waits for the first step with virtual time unless `now`. After a failure, `now`
    /// waits for the Error until `deadline`; otherwise it keeps the request.
    void deliver_stop(bool now, std::chrono::steady_clock::time_point deadline = {}) noexcept;
    /// @param replayed true for statuses re-read by resync_peers(): they never overwrite a newer one.
    void on_status(const SilKit::Services::Orchestration::ParticipantStatus& status, bool replayed);
    /// Member wrapper for SIL Kit's asynchronous simulation step handler so re-registration inside
    /// the step handler never dereferences captures of a destroyed lambda on return.
    void run_async_step(std::chrono::nanoseconds now, std::chrono::nanoseconds duration);
    /// Controller-only (called before start() when T == d > 1 ns): installs an initial H = 1 ns
    /// async step handler that runs logical step (0, d) once before switching to the H = 1 ns
    /// internal start-sync step.
    void arm_initial_start_sync_step();
    /// Controller-only (called from step 0 when T == d > 1 ns on SIL Kit's I/O thread):
    /// re-registers the async step handler with duration T - 1 ns so the internal H = 1 ns sync
    /// step arms the existing T / F = T + 1 ns stop-sync handler and completes H once without
    /// entering on_step().
    void arm_start_sync_step(SimTime stop_at, std::function<void(std::int64_t)> on_sync_step);
    /// Handles H = 1 ns under step_gate_ without invoking on_step(), arming the existing T / F
    /// stop-sync handler and completing H once.
    void on_start_sync_step(SimTime stop_at, std::function<void(std::int64_t)> on_sync_step) noexcept;
    /// Controller-only (called from step T - d on SIL Kit's I/O thread): re-registers the async
    /// step handler with 1 ns duration so step T runs with logical step size and F = T + 1 ns
    /// invokes `on_sync_step` with T's entry steady_clock timestamp without completing F.
    void arm_stop_sync_step(SimTime stop_at, std::function<void(std::int64_t)> on_sync_step);
    /// Handles F = T + 1 ns under step_gate_ without invoking on_step() or completing the step.
    void on_stop_sync_step(std::int64_t stop_wall_ns,
                           const std::function<void(std::int64_t)>& callback) noexcept;
    /// Routes an unexpected timestamp, duration, or callback order in the armed stop-sync handler
    /// to the existing step-failure path.
    void fail_unexpected_stop_sync_step(std::chrono::nanoseconds raw_now, std::chrono::nanoseconds raw_duration,
                                        std::chrono::nanoseconds expected_now,
                                        std::chrono::nanoseconds expected_duration, bool unexpected_order) noexcept;
    /// @returns true to complete the step now, false if the StepHold holds it.
    bool on_step(std::chrono::nanoseconds now, std::chrono::nanoseconds duration);
    /// Runs the step handler; on an exception records step_error_, reports a SIL Kit error and
    /// returns false.
    bool run_step_handler(SimTime now, SimDuration step);
    /// Records step_error_ and reports a SIL Kit error (once). Only from the step.
    void fail_step(std::string error);
    /// Sleeps until `deadline` unless a stop is requested first.
    void pace_until(std::chrono::steady_clock::time_point deadline);
    /// Re-reads the current status of every connected participant from the system monitor.
    /// Works around a SIL Kit v5.0.8 race in which a status received while
    /// AddParticipantStatusHandler() is registering the handler is never delivered to it.
    /// One caller at a time (resync_mutex_).
    void resync_peers();
    std::mutex resync_mutex_; ///< guards the adding and removing of status handlers in resync_peers()

    /// Controller-only: sets/queries the current required-running monitoring obligation on
    /// `PeerRecord` under `peers_mutex_`.
    void set_peer_must_stay_running(const std::string& participant_name, bool required);
    [[nodiscard]] bool is_peer_must_stay_running(const std::string& participant_name) const;
    /// Controller-only: returns the first peer with `must_stay_running && has_finished(status)`
    /// under a single `peers_mutex_` lock, checking `preferred_order` first.
    [[nodiscard]] std::optional<std::string> first_finished_required_peer(
        const std::vector<std::string>& preferred_order) const;
    /// Controller-only: under `(control_mutex_, peers_mutex_)` (fixed lock order, no nested
    /// re-locking, no I/O or callbacks), verifies controller is Running without stop/failure, no
    /// monitored required peer finished, `target` is Running, and finally `global_stop_pending`
    /// (when set) is false, then clears `target`'s `must_stay_running` once without restore.
    [[nodiscard]] PeerStopAcceptResult accept_individual_stop(
        const std::string& target, const std::vector<std::string>& preferred_order,
        const std::function<bool()>& global_stop_pending = {});
    /// Controller-only: verifies `lifecycle_->State() == Running` outside any caller lock, then
    /// invokes `with_gate(commit)` so a caller holding an external lock (such as `Hub::mutex_`)
    /// can serialize target-connection and child-state checks around the atomic
    /// `(control_mutex_, peers_mutex_)` commitment without calling SIL Kit APIs under that lock.
    /// Returns `ControllerNotRunning` before invoking `with_gate` if the lifecycle is not Running,
    /// and `std::nullopt` if `with_gate` is empty or does not invoke `commit`.
    [[nodiscard]] std::optional<PeerStopAcceptResult> accept_individual_stop_guarded(
        const std::string& target, const std::vector<std::string>& preferred_order,
        const std::function<void(const std::function<void()>& commit)>& with_gate,
        const std::function<bool()>& global_stop_pending = {});
    /// Controller-only: under `(control_mutex_, peers_mutex_)`, orders individual stop completion
    /// right before committing `Stopped`/`ForcedStop` against controller stop/failure, other
    /// required peer departure, and finally `global_stop_pending` (when set).
    [[nodiscard]] PeerStopAcceptResult check_individual_stop_commit(
        const std::vector<std::string>& preferred_order,
        const std::function<bool()>& global_stop_pending = {}) const;
    /// Controller-only: under `(control_mutex_, peers_mutex_)`, verifies the controller and
    /// `target` are still Running without preceding required failure or global stop, then sets
    /// `target`'s post-startup `must_stay_running` monitoring obligation atomically.
    [[nodiscard]] PeerStopAcceptResult commit_startup_peer_obligation(
        const std::string& target, bool must_stay_running,
        const std::vector<std::string>& preferred_order,
        const std::function<bool()>& global_stop_pending = {},
        bool check_lifecycle_state = true);
    /// Controller-only: verifies `lifecycle_->State() == Running` outside any caller lock, then
    /// invokes `with_gate(commit)` so a caller holding external locks (such as `HubTransport`'s
    /// handler lock and `Hub::mutex_`) can serialize target readiness and liveness checks around
    /// the atomic `(control_mutex_, peers_mutex_)` obligation commit without invoking SIL Kit APIs
    /// under those locks. Returns `ControllerNotRunning` before invoking `with_gate` if the
    /// lifecycle is not Running, and `std::nullopt` if `with_gate` is empty or does not invoke
    /// `commit`. Additional invocations of `commit` inside `with_gate` are no-ops.
    [[nodiscard]] std::optional<PeerStopAcceptResult> commit_startup_peer_obligation_guarded(
        const std::string& target, bool must_stay_running,
        const std::vector<std::string>& preferred_order,
        const std::function<void(const std::function<void()>& commit)>& with_gate,
        const std::function<bool()>& global_stop_pending = {});

    struct PeerRecord
    {
        PeerStatus status;
        std::chrono::system_clock::time_point enter_time{};
        bool must_stay_running = false;
        std::optional<SimTime> first_running{};
    };

    [[nodiscard]] std::optional<SilKit::Services::Orchestration::ParticipantState> final_state() const;
    void set_final_state(SilKit::Services::Orchestration::ParticipantState state); // the first one stays
    /// Caller must hold `peers_mutex_`.
    [[nodiscard]] std::optional<std::string> first_finished_required_peer_locked(
        const std::vector<std::string>& preferred_order) const;
    /// Single commitment point under `(control_mutex_, peers_mutex_)` (caller checks
    /// `lifecycle_->State()` outside any external lock when required).
    [[nodiscard]] PeerStopAcceptResult commit_peer_obligation_change(
        const std::string& target, bool must_stay_running, const std::vector<std::string>& preferred_order,
        const std::function<bool()>& global_stop_pending);

    ParticipantRuntimeOptions options_;
    std::unique_ptr<SilKit::IParticipant> participant_;
    SilKit::Services::Orchestration::ILifecycleService* lifecycle_ = nullptr;
    SilKit::Services::Orchestration::ISystemMonitor* monitor_ = nullptr;
    SilKit::Services::Orchestration::ITimeSyncService* time_sync_ = nullptr;
    // Assigned once by start(); stop() and wait_until_finished() may run on two threads, so
    // each uses its own copy (shared_future) and final_state_ is guarded.
    std::optional<std::shared_future<SilKit::Services::Orchestration::ParticipantState>> lifecycle_done_;
    mutable std::mutex final_mutex_;
    std::optional<SilKit::Services::Orchestration::ParticipantState> final_state_; // guarded by final_mutex_
    bool stopped_ = false;

    StepHandler step_handler_;
    StepHold step_hold_;
    /// Runs added_communication_ready_ (the SIL Kit thread).
    void run_added_communication_ready();
    /// Completes an open CommunicationReady handler once when CallerCompleted (or Open when forced
    /// on pre-start cancellation/stop). Returns true if CommunicationReady is Completed.
    bool try_complete_communication_ready(bool force) noexcept;
    /// Disables steps, requests immediate stop upon Running, and releases any pending initial-batch
    /// CommunicationReady hold after a pre-start cancellation or timeout.
    void cancel_controller_hold() noexcept;
    /// From here on report_failure() gives a failure to SIL Kit at once; one kept until now is
    /// reported. Called by start() after StartLifecycle(), and at the head of SIL Kit's
    /// CommunicationReady handler: SIL Kit calls that only after StartLifecycle(), possibly before
    /// start() is back from it, and a failure kept until then could come after the end of a short
    /// run, where SIL Kit drops it.
    void open_error_reporting() noexcept;
    std::vector<std::function<void()>> added_communication_ready_; ///< add_communication_ready_handler()
    std::function<void()> communication_ready_; ///< set_communication_ready_handler[_async]()
    bool communication_ready_is_async_ = false; ///< set before start(): caller expects complete_communication_ready()
    mutable std::mutex communication_ready_mutex_; ///< guards communication_ready_state_
    enum class CommunicationReady
    {
        NotCalled,       ///< the asynchronous handler has not been called
        Open,            ///< it was called and awaits caller/controller completion
        CallerCompleted, ///< caller completed (or no caller async handler); awaits controller readiness
        Completed,
    } communication_ready_state_ = CommunicationReady::NotCalled;
    std::mutex peer_observer_mutex_; ///< guards peer_observer_; held while it is called
    std::function<void(const std::string&, const PeerStatus&)> peer_observer_;
    std::mutex stop_observer_mutex_; ///< guards stop_observer_; held while it is called
    std::function<void()> stop_observer_;
    void notify_stop_observer() noexcept;
    std::mutex hold_mutex_; ///< guards held_; held while the StepHold decides
    bool held_ = false;     ///< a step is held and not yet completed
    bool hold_disabled_ = false; ///< guarded by hold_mutex_; set by stop()
    std::optional<RealTimePacer> pacer_; // only touched by the step handler thread
    std::atomic<std::int64_t> now_ns_{0};
    std::atomic<std::uint64_t> steps_completed_{0};
    std::atomic<bool> step_entered_{false};
    /// The step handler runs, until its error (if any) is reported: a stop request waits.
    std::atomic<bool> handler_running_{false};
    std::atomic<bool> starting_entered_{false}; ///< without virtual time: SIL Kit's starting handler ran
    /// SIL Kit published Running for this participant (on_status()): proves the start succeeded
    /// even if the simulation was aborted or stopped before the first step ran and before start()
    /// polled again.
    std::atomic<bool> running_entered_{false};
    /// SIL Kit published Error for this participant before it began to run (none of the flags
    /// above was set). start() goes by this and not by the state alone: a SIL Kit without
    /// patches/sil-kit/0006 can leave Error again (see "Known upstream bugs" in
    /// docs/dependencies.md), and the state then looks like a start.
    std::atomic<bool> failed_before_start_{false};
    std::atomic<bool> lifecycle_started_{false}; // set by start() just before StartLifecycle()

    std::mutex communication_ready_gate_;      // held while the CommunicationReady handlers run
    bool communication_ready_disabled_ = false; // guarded by communication_ready_gate_; set by stop()
    std::mutex step_gate_;                     // held while the step handler runs
    std::atomic<bool> steps_disabled_{false};  // written under step_gate_ by stop()/cancel_controller_hold()
    mutable std::mutex control_mutex_; // guards stop_requested_, and writes of step_error_ (only the step thread writes it)
    std::condition_variable stop_cv_;
    bool stop_requested_ = false;
    std::string stop_reason_;                // guarded by control_mutex_; the first request's
    std::atomic<bool> stop_delivered_{false}; // Stop() was given to the lifecycle (or it ends anyway)
    std::string step_error_;
    /// Guarded by control_mutex_; a failure was reported: ReportError() is queued (both happen
    /// under the lock).
    bool failed_ = false;
    /// Guarded by control_mutex_; report_failure() gives a failure to SIL Kit at once: start() is
    /// past StartLifecycle(), or SIL Kit has called the CommunicationReady handler.
    bool error_reportable_ = false;
    /// guarded by control_mutex_; a failure reported while start() was in StartLifecycle()
    std::optional<std::string> early_failure_;

    mutable std::mutex peers_mutex_;
    mutable std::condition_variable peers_cv_;
    std::uint64_t peer_generation_ = 0; // guarded by peers_mutex_
    std::uint64_t wake_generation_ = 0; // guarded by peers_mutex_; bumped by wake_waiters()
    std::map<std::string, PeerRecord, std::less<>> peers_;
    // Local lifecycle only. PeerRecord::enter_time uses a different, adjustable clock.
    std::optional<std::chrono::steady_clock::time_point> shutdown_at_; // guarded by peers_mutex_
};

} // namespace vehicle_sil
