// SPDX-License-Identifier: MIT
//
// What a run saw (RunOutcome), as a value in parts, and the pure functions that judge it
// (assess_run(), end_reason()). The run's result and its outputs: run.hpp. Internal; the
// behaviour and the output: docs/simulation-run.md.
#pragma once

#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/connection_id.hpp"
#include "vehicle_sil/scenario/scenario_result.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"
#include "vehicle_sil/runner/time_commands.hpp"
#include "vehicle_sil/config/time_plan.hpp"
#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/runner/traffic.hpp"
#include "vehicle_sil/process/process.hpp"

#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::scenario {
class TimelineRecord;
} // namespace vehicle_sil::scenario

namespace vehicle_sil::runner {

/// Fixed SIL Kit participant name used by the runner-managed CAN bus simulator.
inline constexpr std::string_view kFaultSimulatorName = "vehicle_sil_can_bus_simulator";

/// How a selective CAN fault rule ended in a run.
enum class FaultEndReason : std::uint8_t
{
    ScheduledEnd,
    Cleared,
    RunEnded,
    Aborted,
};

/// "scheduled_end", "cleared", "run_ended", or "aborted".
[[nodiscard]] const char* fault_end_reason_name(FaultEndReason reason) noexcept;
[[nodiscard]] std::optional<FaultEndReason> fault_end_reason_named(std::string_view name) noexcept;

/// Per-rule drop counters reported by the fault injector.
/// std::nullopt indicates the placement does not measure that counter (e.g., ecu_gate),
/// distinct from a measured 0.
struct FaultDropCounts
{
    std::optional<std::uint64_t> tx_canceled = 0;
    std::optional<std::uint64_t> rx_suppressed = 0;

    [[nodiscard]] bool measured() const noexcept
    {
        return tx_canceled.has_value() && rx_suppressed.has_value();
    }

    friend bool operator==(const FaultDropCounts&, const FaultDropCounts&) = default;
};

/// Per-rule selective CAN fault command and effective application telemetry for one run.
struct FaultRun
{
    std::size_t index = 0;
    std::string placement{"can_bus_simulator"};
    std::string network;
    NetworkKind network_kind = NetworkKind::Can;
    std::string participant;
    std::optional<std::string> controller{};
    config::CanFaultDirection direction = config::CanFaultDirection::Both;
    std::int64_t requested_start_ms = 0;
    std::optional<std::int64_t> requested_end_ms{};
    std::optional<double> effective_start_ms{};
    std::optional<double> effective_end_ms{};
    FaultEndReason end_reason = FaultEndReason::Aborted;
    FaultDropCounts drop_counts{};
    std::uint64_t matched_controllers = 0;
    /// True when populated from vehicle_sil_can_bus_simulator's --fault-report JSON; false on fallback.
    bool from_report = false;
    /// Declaring source provenance for findings (1-based line, declaring file or "" for simulation config).
    std::size_t line = 0;
    std::string file{};

    friend bool operator==(const FaultRun&, const FaultRun&) = default;
};

/// How the launcher asks a participant to stop, in messages: "SIGTERM" (POSIX) or "Ctrl+Break"
/// (Windows).
[[nodiscard]] std::string_view stop_request_name();

/// How far the simulation got.
enum class SimulationEnd
{
    NotStarted,    ///< it never ran
    ReachedStopAt, ///< it ran to stop_at_ms and shut down
    Ended,         ///< it ran and ended otherwise (a participant stopped it, or the launcher when the scenario was over)
    Aborted,       ///< it ran and a participant failed it: the launcher aborted it
    Interrupted,   ///< it ran and the launcher was interrupted: it stopped it
};

/// How and when a participant's process ended.
enum class Ending
{
    NotStarted,        ///< it could not be started (or the run ended before its turn, or it is disabled)
    ExitedBeforeStart, ///< it ended by itself before the simulation started
    Exited,            ///< it ended by itself while the simulation ran, or after it ended
    Stopped,           ///< it ended after the launcher asked it to stop
    Killed,            ///< the launcher ended it (with the processes it started)
};

/// Where a participant's control agent stood when the simulation started: whether the launcher's
/// hub can read and write its variables in this run (vehicle_sil/control_silkit/hub_transport.hpp).
enum class ControlLink
{
    None,            ///< nothing to connect: no variables (or describe: false, or not started), and no hello
    Connected,       ///< its agent said hello and receives the launcher's commands: its variables are the hub's
    NoHello,         ///< it describes variables and offers them (--describe's "control"), but its agent did not say hello before the start
    VersionMismatch, ///< it offers them in another version of the messages (ParticipantRun::control_version), by --describe or by its hello
    NotOffered,      ///< it describes variables and does not offer them (--no-control, an executable of an earlier vehicle-sil)
};

/// The name of a ControlLink in the result and in the events ("none", "connected", "no_hello",
/// "version_mismatch", "not_offered").
[[nodiscard]] const char* control_link_name(ControlLink link);

/// Unsolicited exit-0 classification for an optional managed participant while the simulation ran.
enum class OptionalExitWarning : std::uint8_t
{
    None,
    CleanShutdown,   ///< exited unexpectedly with code 0 after confirmed SIL Kit Shutdown
    WithoutShutdown, ///< exited with code 0 mid-run without confirmed SIL Kit Shutdown
};

/// Requested every-step sampling (`--sample-every-step`) was not satisfied by the connected
/// agent's reported PeerInfo `step` and `sample_period`.
struct SampleEveryStepMismatch
{
    SimDuration sample_period{}; ///< PeerInfo::sample_period (> 0)
    SimDuration step{};          ///< PeerInfo::step (0 if unspecified/real-time)

    friend bool operator==(const SampleEveryStepMismatch&, const SampleEveryStepMismatch&) = default;
};

/// What happened to one participant (in the order of the configuration).
struct ParticipantRun
{
    std::string name;
    bool required = true;
    bool describe = true;
    /// false: disabled (enabled: false, or --disable); it was not started (Ending::NotStarted).
    bool enabled = true;
    /// true: someone starts it (manual), not the launcher; it has no process here (Ending::NotStarted).
    bool manual = false;
    /// manual: it joined the simulation (the controller saw its lifecycle).
    bool manual_joined = false;
    /// The bridge that run started for --connect: the network it connects (the network of
    /// RunMember::outside); "" for a participant of the file. If it ends before the simulation is over,
    /// the run fails (connect-failed before the start, connect-lost after it).
    std::string for_network{};
    /// for_network: its last line that says why it failed (one that starts with "error:" or "FAIL"
    /// after its tag; detail::LastLine::failure()), once its output is read to the end; "" before,
    /// and if it wrote none (it was killed, say).
    std::string last_line{};
    /// for_network: its process had ended by itself when the watch found the simulation over (not
    /// aborted, not interrupted), before the launcher asked it to stop: the bus was not connected
    /// for the last moments of the run (connect-lost).
    bool ended_with_run = false;
    std::size_t line = 0; ///< its entry in the configuration file (a bridge's: its network's)
    /// Why it could not be started (Ending::NotStarted), or "".
    std::string start_error{};
    Ending ending = Ending::NotStarted;
    /// ExitedBeforeStart, Exited and Stopped: how. Empty for Killed and NotStarted.
    std::optional<process::ExitStatus> exit{};
    /// The start waited in vain for it to join (it had not connected to the registry).
    bool missing_at_start = false;
    /// It was still running stop_timeout_ms after the simulation ended, so the launcher stopped it
    /// (not when an interrupt cut the wait short).
    bool stopped_after_end = false;
    /// The launcher could not ask it to stop (Windows: no console) and ended it at once.
    bool stop_request_failed = false;
    /// A stop request cut short a wait of the launcher for it to end (the wait for it to end by
    /// itself, or the one after the launcher asked it to stop), and the launcher then asked it to
    /// stop or ended it: it was not given stop_timeout_ms for that. ended_by_force(), end_reason().
    bool end_cut_short = false;
    /// Processes it started were still running after it had ended; the launcher ended them.
    bool left_processes = false;
    /// After end_children() finished stopping/killing this participant, its main process was still
    /// not confirmed exited or processes in its process group / job object were still running.
    bool reap_unconfirmed = false;
    /// After Run teardown attempted final cleanup of a staged `--initial-inputs` temporary file for
    /// this participant, removal of the temporary file could still not be confirmed.
    bool initial_inputs_cleanup_unconfirmed = false;
    /// Ended via cooperative individual stop (dedicated stdin EOF -> exit 0 + SIL Kit Shutdown)
    /// rather than OS SIGTERM / Ctrl+Break.
    bool stopped_cooperatively = false;
    /// After individual stop acceptance, the child did not respond within stop_timeout_ms, was
    /// forcefully terminated, and full tree reaping + Hub/Monitor disconnect were confirmed.
    bool forced_individual_stop = false;
    /// Its log file (--log-dir) as shown, or "".
    std::string log{};
    ControlLink control = ControlLink::None;
    /// Connected: how many variables its agent offers (with those the ECU's run adds itself).
    std::size_t control_variables = 0;
    /// Connected: the mappings of its entry's variables that do not fit what its agent announced
    /// (control::PeerInfo::map_problems); they were not applied.
    std::vector<std::string> variable_map_problems{};
    /// Connected: set when every-step sampling (`--sample-every-step`) was requested for this
    /// participant, but PeerInfo reported `sample_period > 0 && (step <= 0 || sample_period > step)`.
    std::optional<SampleEveryStepMismatch> sample_every_step_mismatch{};
    /// NoHello: its hello did arrive, but its agent did not answer that it receives commands.
    bool control_hello_seen = false;
    /// VersionMismatch: the version of the messages its agent speaks.
    int control_version = 0;
    /// VersionMismatch: --describe said so (the check has the finding).
    bool control_version_described = false;
    /// Messages of its agent's steps that reached the launcher after the launcher's controller
    /// had begun a later step (HubTransportStats::late_messages): 0 for an agent that publishes
    /// within its steps.
    std::uint64_t control_late_messages = 0;
    /// Non-zero Hub ConnectionId confirmed at startup (before Phase::Running opens); never
    /// overwritten by later reconnects.
    control::ConnectionId startup_connection_id = 0;
    /// First live sample accepted on `startup_connection_id` (or observed before pre-commit exit).
    std::optional<control::Snapshot> initial_sample{};
    /// Total live samples accepted by the Hub for this participant during the run.
    std::uint64_t observed_samples = 0;
    /// Effective participant definition used to launch this participant.
    std::optional<config::ParticipantConfig> effective_participant{};
    /// Resolved working directory used to launch this participant (UTF-8).
    std::string working_directory{};
    /// Inspected virtual-time step period of this participant, when described.
    std::optional<SimDuration> step{};
    /// Optional managed participant unsolicited exit-0 warning classification while running.
    OptionalExitWarning optional_exit_warning = OptionalExitWarning::None;
};

/// What the launcher read of the state of a bridge of --connect while it ran and what it made of it
/// (RunOutside::link; detail::OutsideState): the last statistics line's counts, how long the link
/// or the bus was down, and why the launcher stopped the run for it. One member of RunOutside, so
/// that the fields of what is read from the bridge stay together.
struct OutsideLink
{
    /// Every key=N of the last statistics line, with the bridge's own keys; empty: none was read.
    std::map<std::string, std::uint64_t> counts{};
    /// "link=down" of the link line: how many times, and how long in all (a down that lasted to the
    /// end counts to the end).
    std::uint32_t down_count = 0;
    std::chrono::milliseconds down_total{};
    /// "bus=bus-off", the same.
    std::uint32_t bus_off_count = 0;
    std::chrono::milliseconds bus_off_total{};
    /// How long "bus=passive" lasted in all.
    std::chrono::milliseconds passive_total{};
    /// Why the launcher stopped the run while the bridge itself went on ("link down for 30 s"), or
    /// empty (OutsideState::lost()).
    std::string lost{};
    /// "device=" of the link line: the device the bridge opened, as the bridge names it (the same
    /// for the same device whatever --connect said), or empty.
    std::string device{};
    /// Other vehicle-sil bridges on the device that are not this run's (detail::foreign_sharing()):
    /// the most there were at once (0: none was seen), the process ids seen (Linux; the bridge
    /// reports them), and when the first was seen, in milliseconds from the start of the run.
    std::uint32_t shared_most = 0;
    std::vector<long> shared_peers{};
    std::optional<std::chrono::milliseconds> shared_first{};
    /// Whether the launcher stopped the run for it, and when: before it started, or after the
    /// sharing had lasted kOutsideSharedAfter (--strict only).
    enum class SharedStop { None, AtStart, AfterDelay };
    SharedStop shared_stop = SharedStop::None;
};

/// A network that the run connected to a real bus (--connect; the result's "outside").
struct RunOutside
{
    std::string network;
    std::string target;      ///< as --connect gave it
    std::string participant; ///< the bridge's name (bridge.<network>)
    /// The frames that the bridge sent to the bus, and those that came from a device there (not
    /// from this computer), from the last statistics line of the bridge that the launcher could
    /// read (detail::read_outside_counts()); empty: none could be read.
    std::optional<std::uint64_t> to_outside{};
    std::optional<std::uint64_t> from_outside{};
    /// The bridge's tool (bridge_tool(), NetworkOutside::tool): which counts its line has. Not in
    /// the outputs.
    std::string tool{};
    /// Resolved sharing scope from check_connections() (NetworkOutside::resolved_device), used to
    /// avoid duplicating pre-check shared-device warnings while keeping runtime alias detection.
    /// Not in the outputs.
    std::string resolved_device{};
    /// What was read of its link line and its counts, and made of them (see OutsideLink).
    OutsideLink link{};
    std::optional<std::string> virtual_target{};
};

/// Whether `run` is a participant that stops the run when it ends: a bridge that run started for
/// --connect (ParticipantRun::for_network).
namespace detail {
[[nodiscard]] inline bool stops_run(const ParticipantRun& run) { return !run.for_network.empty(); }
} // namespace detail

/// What the run could not set up before it started anything: the registry or the controller.
struct OutcomeSetup
{
    /// The registry or the controller could not be set up (nothing was started): why.
    std::string error{};
    /// Optional structured finding code for setup errors (empty defaults to "setup").
    std::string error_code{};
    /// Where the registry of the run listens, as its participants get it (with the port it took
    /// for port 0), or "" if none was started.
    std::string registry_uri{};
};

/// How the start went: the wait for the participants, the start of the simulation, and the
/// limits it kept to.
struct OutcomeStart
{
    /// The required participants did not all join within timeout_ms.
    bool timed_out = false;
    /// They all joined, but the controller could not start the simulation: why.
    std::string error{};
    /// RunObservers::before_start threw: the simulation had started, and the launcher aborted it. Why.
    std::string before_start_error{};
    /// How long the start waited at most for the required participants (the configuration's
    /// start_timeout_ms; not the run's --timeout, which is OutcomeEnd::timeout_ms).
    std::int64_t timeout_ms = 0;
    /// How long the start waited at most for the hello of the control agents.
    std::int64_t control_hello_timeout_ms = 0;
    /// With --timeout-ms: how long the run stood still before its first step (the hold of
    /// --start-paused with a control server) until a command let it go on, if it did; --timeout-ms
    /// counts from the beginning of the hold.
    std::optional<std::int64_t> held_before_start_ms{};
    /// OutcomeEnd::timed_out before the simulation started: a run that waits for a participant
    /// someone starts by hand, whose --timeout-ms counts from when the launcher began to wait for
    /// the participants.
    bool timed_out_before_start = false;
    /// timed_out_before_start: what the start still waited for ("Late (manual) has not joined", ...).
    std::string timed_out_waiting_for{};
    /// --timeout-ms counted from when the launcher began to wait for the participants (a run that
    /// waits for a participant someone starts by hand), not from the start.
    bool timeout_from_wait = false;
    /// Pre-spawn revalidation findings when an initial single-peer start was rejected right before spawn.
    std::vector<config::Finding> pre_spawn_findings{};
};

/// How the simulation ended and why: the part that tells the run's end (what ended it, who
/// failed, which limit passed).
struct OutcomeEnd
{
    SimulationEnd simulation = SimulationEnd::NotStarted;
    /// The simulation ended in this state instead of shutting down normally (SIL Kit's name), or "".
    std::string controller_state{};
    /// What asked first to stop the run ("SIGINT", "Ctrl+C", "stop command", "end of input", ...),
    /// or "" if nothing did.
    std::string interrupted_by{};
    /// The kind of what asked first (stop_kind() of the first stop request's source); set with
    /// interrupted_by. It decides between EndReason::Stopped and EndReason::Interrupted (end_reason()).
    std::optional<StopKind> interrupted_kind{};
    /// What asked, in words for people, by its kind: "by a stop request" (an operator), "because
    /// its input closed" or "because its output closed" (the supervisor went away), else "by a
    /// signal". What exactly asked is interrupted_by, for programs.
    [[nodiscard]] std::string stop_phrase() const
    {
        return interrupted_kind == StopKind::Operator ? "by a stop request"
               : interrupted_kind != StopKind::Supervisor ? "by a signal"
               : interrupted_by == stop_source_name(stop_source::kEndOfInput) ? "because its input closed"
                                                                              : "because its output closed";
    }
    /// How the launcher's lines and findings name it: "stopped by a stop request" for an operator,
    /// "interrupted (SIGINT)" for anything else.
    [[nodiscard]] std::string stop_text() const
    {
        return interrupted_kind == StopKind::Operator ? "stopped " + stop_phrase() : "interrupted (" + interrupted_by + ")";
    }
    /// The first stop request cut short the launcher's wait for the participants to end by
    /// themselves, after the simulation had ended (or had been aborted right after its start): an
    /// operator's stop then decides end_reason() only if it cut short the end of a required
    /// participant (ParticipantRun::end_cut_short).
    bool interrupted_while_ending = false;
    /// The simulation did not end within --timeout-ms of wall-clock time: the launcher aborted it.
    bool timed_out = false;
    /// --timeout-ms, if given.
    std::optional<std::int64_t> timeout_ms{};
    /// timed_out: --timeout-ms passed while the run stood still before the first step (the hold of
    /// --start-paused with a control server); the simulation was aborted right after it started.
    bool timed_out_while_holding = false;
    /// The participant whose failure ended the run (it ended, or the controller saw it leave), or "".
    std::string failed_participant{};
    /// Why the controller saw it fail (FailureCheck, without the name), or "" if the launcher saw
    /// its process end.
    std::string failure_reason{};
    std::int64_t stop_timeout_ms = 0;
    std::optional<std::int64_t> stop_at_ms{};
    /// The scenario was over (passed or failed) and the launcher stopped the simulation for it,
    /// at ScenarioRun::over_at (SimulationEnd::Ended).
    bool stopped_by_scenario = false;
    /// The launcher stopped the simulation automatically because no virtual ECUs remained running
    /// after an optional participant's unexpected exit without an active test (SimulationEnd::Ended).
    bool ended_without_virtual_ecus = false;
};

/// Snapshot of the launcher's Control Hub SIL Kit transport counters (HubTransport::stats()),
/// taken once right before the transport closes. Cumulative over the transport's lifetime.
struct ControlTransportStats
{
    std::uint64_t messages = 0;
    std::uint64_t bytes = 0;
    std::uint64_t handler_calls = 0;
    std::int64_t handler_time_ns = 0;
    std::int64_t max_handler_time_ns = 0;
    std::uint64_t hellos = 0;
    std::uint64_t last_words = 0;
    std::uint64_t late_messages = 0;
    std::uint64_t undecodable = 0;
    std::uint64_t unknown = 0;
    std::uint64_t refused_hellos = 0;
};

/// What the launcher's end of the control agents saw and dropped in the run (HubTransportStats):
/// hellos it did not take, messages it could not decode, messages that fit no agent it knows or
/// no schema, and the cumulative transport snapshot taken before the transport closed.
struct OutcomeControl
{
    std::uint64_t refused_hellos = 0;
    std::uint64_t undecodable = 0;
    std::uint64_t unknown = 0;
    /// Empty if the run ended before HubTransport was created and prepared.
    std::optional<ControlTransportStats> transport_stats{};
};

/// A participant whose values the scenario reads and that sends them less often than its step,
/// in a scenario that judges with every step (ScenarioSamples::EveryStep): found before the first
/// step, and the scenario did not begin (finding "scenario-not-observed").
struct ScenarioNotObserved
{
    std::string participant;
    SimDuration sample_period{}; ///< what its hello said (AgentOptions::sample_period)
    SimDuration step{};          ///< its step, as its --describe said it (ScenarioParticipant::step)
    /// It was started with --sample-every-step (RunMember::sample_every_step) and sends less often
    /// all the same; false: its executable does not say that it takes the argument.
    bool asked = false;
};

/// Result of one dynamically submitted scenario (`run_scenario` during a run with `allow_scenarios: true`).
struct DynamicScenarioResult
{
    std::uint64_t scenario_id = 0;
    scenario::ScenarioRun result{};
    std::vector<ScenarioNotObserved> not_observed{};
    std::string error{};
};

/// run --scenario, dynamic scenarios (allow_scenarios), and --timeline: what became of them.
struct OutcomeScenario
{
    /// What became of the static scenario (ScenarioStatus::NotRun if the simulation did not start).
    std::optional<scenario::ScenarioRun> result{};
    /// Whether this run allowed dynamic scenarios (`allow_scenarios: true`).
    bool allow_scenarios = false;
    /// Dynamic scenarios executed during the run, in submission order (`scenario_id` 1, 2, ...).
    std::vector<DynamicScenarioResult> dynamic_results{};
    /// Why the scenario did not begin although the simulation started: these participants' values
    /// cannot be judged with every step. The scenario is then Failed with no step run.
    std::vector<ScenarioNotObserved> not_observed{};
    /// The scenario's thread failed unexpectedly: why (the scenario is Incomplete).
    std::string error{};
    /// The timeline file as the user named it (RunHost::timeline), once it was opened; ""
    /// without one.
    std::string timeline{};
    /// What the scenario's engine noted for the timeline; null if the scenario did not begin.
    std::shared_ptr<const scenario::TimelineRecord> timeline_record{};
    /// Binary chunked CAN ring buffer of this run (--record-can); null when record_can is false.
    std::shared_ptr<const can_log::CanRingLog> can_log{};
    /// The timeline file could be opened, but not written when the run was over: why (finding
    /// "timeline-write"; the scenario's result stands). (A record that dropped points at its
    /// limits is the note "timeline-limit".)
    std::string timeline_error{};
};

/// How the launcher's own SIL Kit connection closed after the participants had ended.
struct OutcomeClose
{
    /// Set if the launcher's own SIL Kit connection (the hub's transport, the controller, the
    /// registry) had not closed when the launcher stopped waiting for it, after the participants
    /// had ended: how long it waited, in milliseconds (the limit: the controller's shutdown
    /// timeout and stop_timeout_ms, at least 5000 ms for the latter). A thread of the run is left
    /// closing it; it keeps the three and the run's hub, and uses nothing else of the run or of
    /// what the caller gave the run (its request, its observers): both may be destroyed. The result is complete.
    /// The caller ends the process without running the destructors of static objects (std::_Exit();
    /// Windows: TerminateProcess()) when it has written the result: the thread is inside SIL Kit.
    std::optional<std::int64_t> not_closed_ms{};
    /// not_closed_ms: one more interrupt ended the wait before its limit (the person asked for the
    /// end at once: no finding). false: the limit passed (finding "connection-not-closed").
    bool interrupted = false;
};

/// What a run saw, in parts: what was set up, how it started, how it ended, what the control
/// agents dropped, what became of the scenario, and how the connection closed; then what is not
/// part of one of them.
struct RunOutcome
{
    OutcomeSetup setup{};
    OutcomeStart start{};
    OutcomeEnd end{};
    OutcomeControl control{};
    OutcomeScenario scenario{};
    OutcomeClose close{};
    config::RunTiming timing{};
    /// In the order of the configuration, then the bridges that run started for --connect.
    std::vector<ParticipantRun> participants{};
    /// --connect: the networks connected to a real bus, in the order of the file's networks.
    std::vector<RunOutside> outside{};
    /// The first time command of the simulation that changed how its time goes (a pause, a step, a
    /// run_until, a speed other than 1), if any: TimeCommands::first_time_change() once the
    /// simulation is over. The notes outside-time-changed (a run that is connected outside, which
    /// accepts such a command only with --time-policy free) and unsynchronized-time-changed (a run
    /// with real_time_peers).
    std::optional<TimeChange> time_changed{};
    /// CheckReport::time_lock of the run: whether it kept to real time, and what connected it
    /// outside the simulation.
    config::TimeLock time_lock{};
    /// The participants of the file that ran in real time (detail::real_time_peers()).
    std::vector<std::string> real_time_peers{};
    /// What went over the networks; empty if the simulation did not start.
    std::optional<RunTraffic> traffic{};
    /// Per-rule selective CAN fault command and effective application telemetry, in rule order.
    /// Empty when the run declared no fault rules.
    std::vector<FaultRun> faults{};
    /// Managed vehicle_sil_can_bus_simulator exit status if it exited during the run (for failure diagnostics).
    std::optional<process::ExitStatus> fault_simulator_exit{};
    /// Managed vehicle_sil_can_bus_simulator did not join within start_timeout_ms.
    bool fault_simulator_missing = false;
    /// Managed vehicle_sil_can_bus_simulator was asked to stop by the launcher (SIGTERM / Ctrl+Break)
    /// while still running (mirrors ParticipantRun::ending == Ending::Stopped).
    bool fault_simulator_stopped = false;
    /// Managed vehicle_sil_can_bus_simulator had to be terminated by force during shutdown.
    bool fault_simulator_killed = false;
    /// After end_children() finished stopping/killing vehicle_sil_can_bus_simulator, its process
    /// or descendants were still not confirmed terminated.
    bool fault_simulator_reap_unconfirmed = false;
    /// Non-empty when the simulator ran but --fault-report was missing, unreadable, or malformed.
    std::string fault_simulator_report_error{};
    /// Last error line emitted by vehicle_sil_can_bus_simulator, if any (for failure diagnostics).
    std::string fault_simulator_last_line{};
};

/// Judges a run: the errors (they fail it), warnings and notes, each about the participant (with
/// its line) or the simulation, in sort_findings() order.
[[nodiscard]] std::vector<config::Finding> assess_run(const RunOutcome& outcome);

/// Why a run ended, whatever was found in it.
enum class EndReason
{
    Completed,   ///< it reached an end that was set: stop_at_ms, a participant ended it, the scenario was over
    Stopped,     ///< an operator stopped it (the stop command, the control server's Stop) before the simulation ended
    Interrupted, ///< a signal or a console event, or the program that ran the launcher went away
    Failed,      ///< it could not start or go on: a participant or a bridge failed, a time limit passed
    SetupFailed, ///< the registry or the controller could not be set up
};

/// Why `outcome` ended. Pure. The order: a set-up that failed; then what asked first to stop and
/// was noted (OutcomeEnd::interrupted_by), whatever came after it: anything but an operator,
/// Interrupted; an operator, Stopped, unless its stop came only while the launcher waited for the
/// participants to end and every required participant had ended by itself (it cut short only
/// the wait for the others); then how far the simulation got. A run whose scenario was over is
/// Completed. A stop request that comes at a moment the run does not note (after the launcher has
/// asked the participants to stop, while it waits for manual participants or closes its
/// connection) is not in interrupted_by and decides nothing.
[[nodiscard]] EndReason end_reason(const RunOutcome& outcome);

/// The participants that the launcher ended by force because a stop request (of anything: an
/// operator, a signal, a supervisor that went away) cut short a wait for them
/// (ParticipantRun::end_cut_short): the request was repeated, or came while the launcher waited
/// for them to end. They did not end when asked to (not those the launcher could not ask), and
/// are no error (whoever asked chose not to wait), whatever the result; the note
/// "ended-by-force" and the result's message name them. One killed after the full waits is not
/// among them.
[[nodiscard]] std::vector<std::string> ended_by_force(const RunOutcome& outcome);

/// "completed", "stopped", "interrupted", "failed" or "setup_failed": the member "end" of the result.
[[nodiscard]] const char* end_reason_name(EndReason reason) noexcept;

namespace detail {
/// The findings of assess_run(`outcome`) that are settled while the participants are still being
/// ended: whatever happens to them from here on, assess_run() of the final outcome has each of
/// these unchanged. (Left out: a participant that failed while its process still runs, whose
/// finding says how the process ended.) What `serve` / `serve --once` writes before the participants end.
[[nodiscard]] std::vector<config::Finding> settled_findings(const RunOutcome& outcome);
} // namespace detail

} // namespace vehicle_sil::runner
