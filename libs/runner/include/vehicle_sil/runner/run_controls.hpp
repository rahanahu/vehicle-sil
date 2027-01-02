// SPDX-License-Identifier: MIT
//
// The controls of a run: what can be asked of it from outside while it lasts (stop it, move its
// time) and where it stands (its phase), in one object that the run borrows (RunControls). Used by
// the run (run.hpp: RunLent::controls). Internal.
#pragma once

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/detail/individual_start.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/connection_id.hpp"
#include "vehicle_sil/control/variable_map.hpp"
#include "vehicle_sil/process/process.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"
#include "vehicle_sil/runner/time_commands.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"

#include <atomic>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::runner {

namespace detail {
struct RunControlsAccess;
} // namespace detail

/// The stages of a run, in this order (a run may skip some, never goes back).
enum class Phase
{
    Checking, ///< the check (--describe of each executable)
    Starting, ///< the registry, the controller, the participants' processes
    Waiting,  ///< for the required participants to join
    Running,  ///< the simulation runs
    Stopping, ///< the simulation has ended (or did not start): the participants are being ended
    Ended,    ///< every participant has ended; the result follows
};
[[nodiscard]] const char* phase_name(Phase phase);

/// Whether a run keeps up with the speed set for it.
enum class Pacing
{
    NotPaced, ///< nothing to keep up with: as fast as possible, standing still, or not running
    OnTime,   ///< it runs at the speed set
    Late,     ///< it is behind real time now, or was within the last seconds (PacingWatch of the run)
};
/// "not-paced", "on-time", "late".
[[nodiscard]] const char* pacing_name(Pacing pacing);

/// Where a run stands and what it takes now: the discrete facts only (no time that moves, no
/// number that grows), as the event "state" writes them (docs/simulation-events.md). The one
/// place that says so: a reader does not work it out from the other events.
struct RunState
{
    /// Counts the states that RunControls::publish() has told: 1, 2, ... A reader that sees a gap
    /// has skipped states (only the latest waits to be written), which loses nothing.
    std::uint64_t rev = 0;
    Phase phase = Phase::Checking;
    /// TimeFacts::standing.
    bool paused = false;
    /// Where it stands still (TimeFacts::standing_at_ms): empty while `paused` is false, and while
    /// the simulation has not come to a stand yet.
    std::optional<std::int64_t> paused_at_ms{};
    /// Exact nanosecond virtual time where it stands still (TimeFacts::standing_at_ns); empty
    /// whenever `paused_at_ms` is empty.
    std::optional<std::int64_t> paused_at_ns{};
    /// Monotonic epoch incremented on each accepted state-changing time/ownership command.
    std::uint64_t time_epoch = 0;
    /// The run waits in the hold before its first step.
    bool holding = false;
    /// The speed set (TimeFacts::speed): the outer empty, not known yet; the inner empty, max.
    std::optional<std::optional<double>> speed{};
    Pacing pacing = Pacing::NotPaced;
    /// The stop requests so far: 0, 1 (the run stops in order) or 2 (it does not wait for the
    /// participants; more requests than two say nothing more).
    int stop_requests = 0;
    /// What asked first (RunControls::set_stop_name(); the result's interrupted_by), or "".
    std::string stopped_by{};
    /// The run plays a scenario.
    bool scenario = false;
    /// The scenario passed and handed over to manual control at `scenario_over_at_ms`.
    bool handed_over = false;
    std::optional<std::int64_t> scenario_over_at_ms{};
    /// What the run takes now (runner::allowed()), each as from the entry that has the operation:
    /// pause, resume, step, run_until, speed and stop as from standard input; write as from a
    /// control server (standard input has none). In a run without a control server
    /// (RunControls::set_control_server()) nothing can send a write: refused, with
    /// reason::kNoControlServer.
    struct Operations
    {
        Allowed pause, resume, step, speed, run_until, stop, write;
        [[nodiscard]] bool operator==(const Operations&) const = default;
    } allowed{};
    /// What each bridge of --connect stands at (docs/simulation-events.md, "outside" of the state):
    /// facts that change in steps, in the order of the bridges in the plan. Empty without --connect.
    /// Set by RunControls::set_outside(); a number that keeps growing is not here (the event "outside").
    struct Outside
    {
        std::string network{};
        std::string target{};      ///< as --connect gave it
        std::string participant{}; ///< the bridge's name (bridge.<network>)
        /// "up", "down" or "unknown" as the bridge's link line says; empty: it has not said.
        std::string link{};
        /// "active", "passive", "bus-off" or "unknown"; empty: the bridge has no bus state (Ethernet) or has not said.
        std::string bus{};
        /// The bridge sent frames to the bus and nothing came from a device there for
        /// kOutsideNothingReceivedAfter (detail::sent_without_answer(): the note connect-nothing-received).
        bool nothing_received = false;
        /// "ok", "interrupted" (the link is down or the bus is off) or "degraded" (the rest);
        /// interrupted wins when both hold.
        std::string condition = "ok";
        /// Why it is not "ok", in the fixed order: link-down, bus-off, bus-errors, frames-dropped,
        /// loop-suspected, device-shared. Empty when ok.
        std::vector<std::string> reasons{};
        std::optional<std::string> virtual_target{};
        [[nodiscard]] bool operator==(const Outside&) const = default;
    };
    std::vector<Outside> outside{};

    [[nodiscard]] bool operator==(const RunState&) const = default;
};

/// A dynamic scenario submission (`run_scenario` command during a run with `allow_scenarios: true`).
struct DynamicScenarioRequest
{
    std::optional<std::int64_t> command_id{};
    /// Path to a scenario YAML file (resolved relative to the simulation config directory). Mutually exclusive with `yaml`.
    std::string scenario{};
    /// Inline scenario YAML document. Mutually exclusive with `scenario`.
    std::string yaml{};
    /// Selected case name (optional).
    std::string scenario_case{};
    /// Scenario parameter overrides (both typed `params` and string `cli_params`).
    std::vector<config::ParamValue> params{};
    /// Base directory for relative CSV / external file references (optional).
    std::string files_beside{};
};

/// Result of preparing and validating a `DynamicScenarioRequest` on the command thread.
struct PreparedDynamicScenario
{
    std::optional<scenario::ScenarioCheck> check{};
    std::string error{};
    std::vector<config::Finding> findings{};
    std::string findings_file{};
};

/// Why an internal individual peer-stop request was rejected at intake or acceptance.
enum class PeerStopRejection
{
    None,
    NotRunning,          ///< run is not in Phase::Running, detached, or global stop arrived first
    UnsupportedRun,      ///< run does not support individual managed peer stop
    Busy,                ///< another individual peer operation is already pending or in flight
    ScenarioRunning,     ///< a static or dynamic scenario is currently executing
    InvalidRequest,      ///< empty participant name or connection_id == 0
    UnknownParticipant,  ///< participant is not a managed running child of this run
    ConnectionMismatch,  ///< hub peer is not connected or connection_id / incarnation differs
    PrecedingFault,      ///< a required peer failed or departed before acceptance
    TargetNotRunning,    ///< target is not currently Running in SIL Kit or already exited
    PermissionDenied,    ///< caller lacks permission to end the run by stopping its last live virtual ECU
};

/// An intake refusal is final. Otherwise RunWatch checks the live connection and Core
/// settles acceptance against required peer failures and a global stop. The decision
/// identifies the target at that point, before its process has finished stopping.
struct PeerStopDecision
{
    bool accepted = false;
    PeerStopRejection rejection = PeerStopRejection::None;
    std::string participant{};
    control::ConnectionId connection_id = 0;
    std::string incarnation{};
    std::string detail{};
};

/// Both Stopped and ForcedStop require a reaped process tree, clean EOF and
/// delivery on stdout and stderr, and confirmed departure from the Hub and
/// SIL Kit monitor. The run can then continue with the remaining ECUs.
enum class PeerStopCompletion
{
    Rejected,    ///< the request was refused before the target's running obligation was lifted
    Stopped,     ///< the child cooperated, reached SIL Kit Shutdown and exited with code 0
    ForcedStop,  ///< the OS confirmed forced termination of an unresponsive child (one warning)
    HandedOver,  ///< global shutdown took over an accepted stop before individual completion
    Failed,      ///< an unexpected exit or missing confirmation fails the run
};

struct PeerStopOutcome
{
    PeerStopCompletion completion = PeerStopCompletion::Rejected;
    PeerStopDecision decision{};
    std::optional<process::ExitStatus> exit{};
    bool forced = false;
    bool reap_unconfirmed = false;
    std::string detail{};
};

/// Internal individual peer-stop request bound to this RunControls (Run), participant name,
/// existing Hub connection_id, and optional incarnation. The incarnation identifies
/// the same process across Hub reconnects, even if the connection_id changes.
struct PeerStopRequest
{
    std::string participant{};
    control::ConnectionId connection_id = 0;
    std::string incarnation{}; ///< when non-empty, must match Hub PeerInfo::incarnation
    /// True when the caller is allowed to end the run by stopping its last live virtual ECU
    /// under a time-locked run (defaults to true for internal C++ callers; ControlService sets
    /// this from Role::Admin).
    bool allow_run_end = true;
    /// Invoked once at the acceptance/rejection boundary without holding intake/PeerRecord locks.
    std::function<void(const PeerStopDecision&)> on_decision{};
    /// Invoked once when the operation finishes or is rejected/handed over without holding locks.
    std::function<void(const PeerStopOutcome&)> on_complete{};
};

/// Synchronous result of RunControls::request_peer_stop() intake (before RunWatch arbitrates).
struct PeerStopIntake
{
    bool accepted_for_watch = false;
    PeerStopRejection rejection = PeerStopRejection::None;
    std::string detail{};
};

/// Why an internal mid-run individual peer-start request was rejected before spawning.
enum class PeerStartRejection
{
    None,
    NotRunning,         ///< run is not in Phase::Running, detached, or global stop arrived first
    UnsupportedRun,     ///< run does not support mid-run individual peer start
    Busy,               ///< another individual peer operation is already pending or in flight
    ScenarioRunning,    ///< a static or dynamic scenario is currently executing
    InvalidRequest,     ///< empty participant name or invalid request payload
    UnknownParticipant, ///< participant is not a defined slot of this run
    AlreadyActive,      ///< participant slot already owns a running or unreaped child process
    UnsupportedTarget,  ///< target is manual, bridge, non-described, or lacks autonomous-late-join capability
    RevalidationFailed, ///< pre-spawn revalidation hook rejected the start
    PrecedingFault,     ///< a required peer failed or departed before acceptance
};

/// Result of pre-spawn revalidation hook on a mid-run PeerStartRequest.
struct PeerStartRevalidation
{
    bool ok = true;
    std::string detail{};
    std::vector<config::Finding> findings{};
};

/// Acceptance/rejection decision emitted once at the pre-spawn boundary of a mid-run peer start.
struct PeerStartDecision
{
    bool accepted = false;
    PeerStartRejection rejection = PeerStartRejection::None;
    std::string participant{};
    std::string detail{};
    std::vector<config::Finding> findings{};
};

/// Terminal outcome of an individual mid-run peer-start operation.
enum class PeerStartCompletion
{
    Rejected,   ///< refused before spawning (zero child spawns)
    Started,    ///< spawned, connected on Hub/transport, Running in SIL Kit, obligation committed
    HandedOver, ///< global shutdown or preceding required fault took over before confirmation
    /// Mid-run start failed: with `reap_unconfirmed == false` the failed child was locally reaped
    /// cleanly, surviving ECUs continue, and subsequent operations or retries remain valid; with
    /// `reap_unconfirmed == true` forced stop failed or child/disconnect reaping timed out without
    /// confirmation and the run itself is failing.
    Failed,
};

struct PeerStartOutcome
{
    PeerStartCompletion completion = PeerStartCompletion::Rejected;
    PeerStartDecision decision{};
    control::ConnectionId connection_id = 0;
    std::string incarnation{};
    std::optional<process::ExitStatus> exit{};
    /// True iff `completion == PeerStartCompletion::Failed` and forced stop failed or
    /// child/disconnect reaping timed out without confirmation (the run itself is failing).
    /// False when a failed mid-run start was locally reaped cleanly (surviving ECUs continue and
    /// subsequent operations or retries remain valid), and false for all non-Failed completions.
    bool reap_unconfirmed = false;
    std::string detail{};
};

/// Internal mid-run individual peer-start request for a defined ECU or an approved diagnostic.
struct PeerStartRequest
{
    std::string participant{};
    std::optional<config::detail::UnregisteredPeerOrigin> unregistered_origin{};
    std::optional<config::ParticipantConfig> effective_participant{};
    std::optional<config::ParticipantResult> result{};
    std::string working_directory{};
    std::optional<control::MappedSchema> mapped_variables{};
    std::vector<control::Write> initial_inputs{};
    std::optional<bool> sample_every_step{};
    /// Optional pre-spawn revalidation hook invoked on the watch thread before mutating slot or
    /// Hub state. Returning ok == false rejects with RevalidationFailed (zero spawns).
    std::function<PeerStartRevalidation()> before_spawn{};
    /// Invoked once at the acceptance/rejection boundary without holding intake/PeerRecord locks.
    std::function<void(const PeerStartDecision&)> on_decision{};
    /// Invoked once when the operation finishes or is rejected/handed over without holding locks.
    std::function<void(const PeerStartOutcome&)> on_complete{};
};

/// Synchronous result of RunControls::request_peer_start() intake (before RunWatch arbitrates).
struct PeerStartIntake
{
    bool accepted_for_watch = false;
    PeerStartRejection rejection = PeerStartRejection::None;
    std::string detail{};
};

/// The controls of one run: the stop requests (borrowed), the time commands and the phase.
/// Whoever asks something of the run from outside (the reader of standard input, the threads of a
/// control server) and the run itself meet here; nothing here knows the events or SIL Kit.
///
/// Lifetime: one object serves one run. Its time commands refuse everything once the run has
/// detached them, and nothing attaches them again, so a second run needs controls of its own; the
/// stop requests are the part that several runs share. The caller of run_file() makes it before
/// the run and keeps it for as long as any of its threads may use it (vehicle_sil_launch run:
/// never destroyed, as the reader of standard input uses it until the process ends). Without
/// RunLent::controls the run makes its own for that run.
///
/// The state (RunState) is put together here from its owners: the phase and the pacing (told by
/// the run), the stop requests, and the time commands' facts. publish() tells Observers::on_state
/// when it differs from the one told last. It is called by whatever changed something: the time
/// commands after each command, attach, detach and the hold (TimeCommands::OnChange), set_phase(),
/// and the run's watch on every look (which is how a stop request of a signal handler, which
/// must not call anything here, and the time gate's standing still or going on get into it).
///
/// Threads and locks: stops() and time() return the same objects for the whole lifetime, and each
/// keeps itself (StopRequests: atomics; TimeCommands: its mutex). phase() may be read from any
/// thread. set_phase() and set_pacing() are the run's alone, one call at a time. This object has
/// no mutex of its own: the state told last and its `rev` are touched only under TimeCommands'
/// mutex (in its OnChange and in the `f` of its look()), and `on_state` is called there, so the
/// states are told one at a time, each after the command event of the command that made it. The
/// order of the locks stays: TimeCommands' mutex, then the event stream's or the time gate's.
/// set_outside() takes TimeCommands' mutex too, and its caller (RunOutput) holds its own mutex then:
/// RunOutput's mutex, then TimeCommands' (see run.cpp, "The locks"). Nothing under TimeCommands'
/// mutex calls RunOutput, so the reverse order never happens.
/// set_phase() stores the phase, calls `on_phase` and tells the state under TimeCommands' mutex,
/// as one step (a command of another thread comes before or after all three). `on_command` is
/// called under the same mutex (TimeCommands::OnCommand).
///
/// What takes TimeCommands' mutex here (allowed(), publish(), state(), set_phase()) must not be
/// called from what runs under it: the observers `on_command` and `on_state`, the `accepted` of
/// TimeCommands::apply(), the `f` of TimeCommands::inspect_*() and look(), on_detach, and `on_phase`. Such a call
/// would wait for itself. Nor from a signal handler.
class RunControls
{
public:
    /// What is told of the controls, fixed when they are made. Either may be empty.
    struct Observers
    {
        /// Each time command as decided, before it is done: TimeCommands::OnCommand (the writer of
        /// the command events).
        TimeCommands::OnCommand on_command{};
        /// Each phase the run enters, on the run's thread, after phase() has it (the writer of the
        /// phase events), under TimeCommands' mutex: short, must not wait, must not call this
        /// object or its time commands (it may start a thread that does).
        std::function<void(Phase phase)> on_phase{};
        /// Each state that differs from the one told last (the writer of the state events), under
        /// TimeCommands' mutex: short, must not wait, must not call this object or its time
        /// commands.
        std::function<void(const RunState& state)> on_state{};
    };

    /// `stops`: the stop requests, the caller's; they must outlive this object. `start_paused`:
    /// run --start-paused (TimeCommands). Without `observers`: none. `scenario`: the run plays a
    /// static scenario (the rules: ControlSituation::scenario). `allow_scenarios`: the run accepts
    /// dynamic scenarios submitted via `run_scenario`. All are the run's (RunIntent::start_paused,
    /// RunIntent::scenario, RunIntent::allow_scenarios): run_file() refuses controls lent for a
    /// run whose request says otherwise.
    RunControls(StopRequests& stops, bool start_paused, Observers observers, bool scenario,
                bool allow_scenarios = false);
    /// Controls without observers, for a run that plays no scenario.
    explicit RunControls(StopRequests& stops, bool start_paused = false);
    RunControls(const RunControls&) = delete;
    RunControls& operator=(const RunControls&) = delete;

    /// What this object was made with: run --start-paused, static scenario, and dynamic scenarios.
    [[nodiscard]] bool start_paused() const noexcept { return start_paused_; }
    [[nodiscard]] bool scenario() const noexcept { return scenario_; }
    [[nodiscard]] bool allow_scenarios() const noexcept { return allow_scenarios_; }
    /// The stop requests this object was made with.
    [[nodiscard]] StopRequests& stops() noexcept { return stops_; }
    [[nodiscard]] const StopRequests& stops() const noexcept { return stops_; }
    /// The time commands of the run.
    [[nodiscard]] TimeCommands& time() noexcept { return time_; }

    /// Whether Observers::on_command / on_phase was given (run_file() needs both to be given when
    /// it also has an EventStream: the run does not write those events by itself then).
    [[nodiscard]] bool has_command_observer() const noexcept { return has_command_observer_; }
    [[nodiscard]] bool has_phase_observer() const noexcept { return static_cast<bool>(on_phase_); }
    [[nodiscard]] bool has_state_observer() const noexcept { return static_cast<bool>(on_state_); }
    /// Whether `operation` from `entry` would be taken now, and the range of its argument: the
    /// answer of the rules (control_rules.hpp) that the time commands decide each command with
    /// (TimeCommands::allowed()). Any thread, but not from what runs under TimeCommands' mutex
    /// (see above: it takes that mutex).
    [[nodiscard]] Allowed allowed(Operation operation, Entry entry) { return time_.allowed(operation, entry); }
    /// Whether `operation` from `entry` is refused for the whole run, and why
    /// (TimeCommands::always_refused()): a control server then refuses its clients' writes itself.
    [[nodiscard]] std::optional<Decision> always_refused(Entry entry, Operation operation) const
    {
        return time_.always_refused(entry, operation);
    }
    /// Live ControlServer write refusal (returns reason::kScenarioRunning while scenario plays
    /// before handover, or empty once handed over / not a scenario). Thread safe.
    [[nodiscard]] std::optional<Decision> write_refusal() const { return time_.write_refusal(); }
    /// Whether this run is connected outside the simulation and keeps to real time
    /// (TimeCommands::set_time_lock()): once, right after the configuration has been read. Until
    /// then the time commands wait undecided; this decides them, each with its command event.
    void set_time_lock(const config::TimeLock& lock) { time_.set_time_lock(lock); }

    /// The phase the run entered last; Phase::Checking before it has said any.
    [[nodiscard]] Phase phase() const noexcept { return phase_.load(); }
    /// The run enters `phase`: phase() has it from now on, then Observers::on_phase is called,
    /// then the state is told, all under TimeCommands' mutex. Phase::Ended first ends the time commands (TimeCommands::detach(), which
    /// does nothing more if the run has done it): a state says that no time command is taken, and
    /// each command that still waits for the time lock is refused with its command event, before
    /// the phase is told. So every run ends the same way, whether its simulation ran, did not
    /// start, or the run did not get past its check (docs/simulation-events.md).
    void set_phase(Phase phase);

    /// How the first stop request is called in the state (RunState::stopped_by): as the result's
    /// interrupted_by (RunObservers::interrupt_name). Without it: "interrupt". Called while the
    /// state is put together, under TimeCommands' mutex: short, no wait. Set before the run and
    /// before any other thread uses this object.
    void set_stop_name(std::function<std::string()> name) { stop_name_ = std::move(name); }
    /// Whether the run has a control server (RunHost::control, or RunLent::control_endpoint), for
    /// the state: without one, RunState::allowed refuses what only a control server's client can
    /// send (write). Not given: none. It changes no rule and no command's answer. Set before the
    /// run and before any other thread uses this object; run_file() refuses lent controls whose
    /// control_server() differs from the request.
    void set_control_server(bool present) noexcept { control_server_ = present; }
    [[nodiscard]] bool control_server() const noexcept { return control_server_; }
    /// The run's alone: whether it keeps up with its speed, as its watch saw it last. publish()
    /// tells it.
    void set_pacing(Pacing pacing) noexcept { pacing_.store(pacing); }
    /// The state of the bridges of --connect, as RunOutput has it now (RunState::outside): kept for
    /// state(), and publish() tells it if it differs from the last. Takes TimeCommands' mutex, so
    /// the caller may hold RunOutput's mutex but nothing that is taken under TimeCommands' mutex
    /// (not from what runs under it, see above). Any thread.
    void set_outside(std::vector<RunState::Outside> outside);
    /// Registers (or clears with an empty function) a short, non-blocking wake callback invoked
    /// under TimeCommands' mutex when a new stop request is observed via non-signal paths
    /// (TimeCommands::apply("stop") or publish()). Must not call back into RunControls or
    /// TimeCommands. Clearing it waits for any in-flight invocation to complete.
    void set_stop_wake(std::function<void()> wake);
    /// Registers (or clears with an empty function) a short, non-blocking hook invoked under
    /// TimeCommands' mutex immediately before `on_state_` emits a settled paused RunState
    /// (`state.paused && state.paused_at_ns.has_value()`). Must not call back into RunControls or
    /// TimeCommands. Clearing it waits for any in-flight invocation to complete.
    void set_before_paused_state(std::function<void()> hook);
    /// Puts the state together and, if it differs from the one told last (but for `rev`), counts
    /// `rev` up and tells Observers::on_state. Also wakes hold_before_start() and any registered
    /// stop wake if a new stop request has arrived. Any thread (not from what runs under
    /// TimeCommands' mutex, not from a signal handler). Cheap when nothing changed.
    void publish();
    /// The state as it is now, with the `rev` of the one told last (0: none yet). Any thread, as
    /// publish().
    [[nodiscard]] RunState state();

    /// Callbacks registered by RunScenario while the simulation is in Phase::Running (and cleared
    /// before shutdown) to prepare, announce, and enqueue dynamic scenarios.
    struct DynamicScenarioHandler
    {
        std::function<PreparedDynamicScenario(const DynamicScenarioRequest& request, std::int64_t step_ms,
                                              std::optional<std::int64_t> current_sim_ms)>
            prepare{};
        std::function<void(std::uint64_t scenario_id, std::optional<std::int64_t> command_id,
                           const scenario::ScenarioCheck& check, const std::vector<config::Finding>& findings)>
            on_start{};
        std::function<void(std::uint64_t scenario_id, scenario::ScenarioCheck check)> enqueue{};
    };
    void set_dynamic_scenario_handler(DynamicScenarioHandler handler);
    /// Registers `handler`, transitions to `Phase::Running`, and invokes `on_running` (if set)
    /// under `dynamic_mutex_` so no `run_scenario` can be accepted before `phase: "running"` or
    /// race with releasing the startup step-0 guard.
    void enter_running_with_dynamic_scenario(DynamicScenarioHandler handler,
                                             const std::function<void()>& on_running = {});
    void clear_dynamic_scenario_handler();
    /// Synchronously validates, prepares, accepts/refuses, and (if accepted) enqueues a dynamic
    /// scenario. Emits the `"command"` event (and on acceptance `"state"` + `"scenario_start"`).
    /// Thread safe; acquires `dynamic_mutex_` (outer to `TimeCommands::State::mutex`).
    Command submit_dynamic_scenario(const DynamicScenarioRequest& request, std::string_view source);
    /// Called by RunScenario when a dynamic scenario finishes (after releasing the time gate guard):
    /// invokes `emit_result()` (emitting `"scenario_result"`), clears `dynamic_scenario_running`,
    /// publishes `"state"`, and marks the run idle for the next `run_scenario`.
    void complete_dynamic_scenario(const std::function<void()>& emit_result);

    /// Internal intake for 1 individual peer-stop operation bound to this Run, participant name,
    /// and existing Hub connection_id (+ optional incarnation). Rejects concurrent/late requests
    /// immediately (no queue, no scheduled auto-run) and closes intake once global stop/end arrives.
    /// Never holds the intake lock during processing or callbacks. Thread safe.
    PeerStopIntake request_peer_stop(PeerStopRequest request);

    /// Internal intake for 1 mid-run individual peer-start operation sharing single-op serialization
    /// with request_peer_stop(). Rejects concurrent/late requests immediately (no queue) and closes
    /// intake once global stop/end arrives. Never holds the intake lock during callbacks. Thread safe.
    PeerStartIntake request_peer_start(PeerStartRequest request);

    /// Read-only run eligibility for discovery (running, attached, no scenario, intake open).
    /// Excludes transient peer_op_busy() so capabilities and accepted definitions stay visible
    /// while admission still serializes on check_peer_start().
    [[nodiscard]] bool peer_start_available();

    /// True while a single individual peer start or stop operation is pending or in flight.
    /// Lock-free atomic snapshot for fast pre-check before expensive preparation work.
    [[nodiscard]] bool peer_op_busy() const noexcept
    {
        return peer_op_busy_atomic_.load(std::memory_order_acquire);
    }

private:
    friend struct detail::RunControlsAccess;
    /// Shared by discovery and admission under TimeCommands' mutex.
    [[nodiscard]] PeerStartIntake check_peer_start(const TimeFacts& facts) const;
    /// The state of `facts`, the phase, the pacing and the stop requests, without `rev`. Under
    /// TimeCommands' mutex.
    [[nodiscard]] RunState compose(const TimeFacts& facts) const;
    /// compose(), and on_state if it differs from told_. Under TimeCommands' mutex.
    void tell(const TimeFacts& facts);

    StopRequests& stops_;
    TimeCommands time_;
    std::atomic<Phase> phase_{Phase::Checking};
    std::atomic<Pacing> pacing_{Pacing::NotPaced};
    const std::function<void(Phase phase)> on_phase_;
    const std::function<void(const RunState& state)> on_state_;
    std::function<std::string()> stop_name_{};
    bool control_server_ = false;
    const bool start_paused_;
    const bool scenario_;
    const bool allow_scenarios_;
    const bool has_command_observer_;
    /// The state told last (rev 0: none). Under TimeCommands' mutex.
    RunState told_{};
    /// set_outside(). Under TimeCommands' mutex.
    std::vector<RunState::Outside> outside_{};
    /// set_stop_wake(). Under TimeCommands' mutex.
    std::function<void()> on_stop_wake_{};
    /// set_before_paused_state(). Under TimeCommands' mutex.
    std::function<void()> before_paused_state_{};
    /// Highest stops_.count() already woken through tell(). Under TimeCommands' mutex.
    int notified_stops_ = 0;
    /// Highest stops_.count() already woken for hold_before_start() in publish(). Under TimeCommands' mutex.
    int notified_hold_stops_ = 0;
    /// Internal single-op individual peer Stop/Start intake (under TimeCommands' mutex; zero extra locks).
    bool peer_op_intake_open_ = false;
    std::string peer_op_disabled_reason_{};
    bool peer_op_busy_ = false;
    std::atomic<bool> peer_op_busy_atomic_{false};
    std::optional<PeerStopRequest> pending_peer_stop_{};
    std::optional<PeerStartRequest> pending_peer_start_{};
    std::atomic<bool> peer_stop_pending_{false};
    std::atomic<bool> peer_start_pending_{false};
    /// Dynamic scenario submission and completion serialization (outer to TimeCommands' mutex).
    mutable std::mutex dynamic_mutex_;
    std::optional<DynamicScenarioHandler> dynamic_handler_{};
    bool dynamic_scenario_active_ = false;
    std::uint64_t next_scenario_id_ = 0;
};

} // namespace vehicle_sil::runner
