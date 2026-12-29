// SPDX-License-Identifier: MIT
//
// The participants' processes of a run: starting them, seeing them end, ending them; and the
// participants someone starts by hand (manual), whose processes are not the launcher's. Internal.
#pragma once

#include "run_context.hpp"
#include "run_output.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/runner/detail/runner.hpp"

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <exception>
#include <filesystem>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#ifndef _WIN32
#include <sys/types.h>
#endif

namespace vehicle_sil::runner::detail {

class RunFaultSimulator;
class RunNotes;
class RunRecorder;

/// `path` without its "." parts ("dir/./engine" as "dir/engine"); ".." stays (it may cross a
/// symbolic link).
[[nodiscard]] std::filesystem::path without_dots(const std::filesystem::path& path);

/// Normalizes a participant executable path for spawning and reporting.
[[nodiscard]] std::filesystem::path normalize_participant_executable(const std::filesystem::path& path);

/// Formats a command line for human-readable diagnostic output.
[[nodiscard]] std::string command_text(const std::filesystem::path& executable,
                                       const std::vector<std::string>& arguments);

/// True iff `status` carries OS-level evidence of forced termination by this launcher:
/// POSIX `SIGKILL` (when `windows == false`) or Win32 `Process::kWindowsForceStopExitCode`
/// (when `windows == true`, never colliding with normal exit codes like `0`, `1`, or `130`).
[[nodiscard]] bool is_os_forced_exit(const process::ExitStatus& status,
                                     bool windows =
#ifdef _WIN32
                                         true
#else
                                         false
#endif
) noexcept;

/// Per-run 0700 directory for managed child participants' POSIX local-domain sockets
/// (`vsil-<16hex>.silkit`), cleaned up with fd-anchored checks once all children are reaped.
/// Empty no-op on Windows.
class RunSocketDir
{
public:
    RunSocketDir() = default;
    ~RunSocketDir();
    RunSocketDir(const RunSocketDir&) = delete;
    RunSocketDir& operator=(const RunSocketDir&) = delete;
    RunSocketDir(RunSocketDir&&) = delete;
    RunSocketDir& operator=(RunSocketDir&&) = delete;

    /// Lazily creates the per-run directory once (POSIX only). On failure, leaves path() empty so
    /// participants fall back to the system temporary directory.
    void ensure_created();

    /// Removes leftover `vsil-<16hex>.silkit` local-domain sockets inside the directory and removes
    /// the directory if empty. Safe to call more than once.
    void cleanup() noexcept;

    /// Absolute path of the created directory, or empty if none was created or after cleanup().
    [[nodiscard]] const std::string& path() const noexcept { return dir_; }

private:
    std::string dir_;
#ifndef _WIN32
    bool attempted_ = false;
    dev_t dev_ = 0;
    ino_t ino_ = 0;
#endif
};

/// Maximum number of concurrent participant processes started by one start_children() call on
/// platforms where child lifetime does not depend on the spawning thread (Windows Job Objects).
inline constexpr std::size_t kMaxStartConcurrency = 6;

/// Whether the host platform allows spawning long-lived participant processes on short-lived
/// worker threads. False on POSIX because Linux Process sets PR_SET_PDEATHSIG(SIGKILL), which fires
/// when the thread that called fork()/posix_spawn() exits rather than when the launcher exits.
inline constexpr bool kPlatformAllowsParallelProcessStart =
#ifdef _WIN32
    true;
#else
    false;
#endif

/// Number of workers for `task_count` runnable start tasks given `hardware_threads`
/// (typically std::thread::hardware_concurrency()). Returns `task_count` when `task_count <= 1`.
[[nodiscard]] std::size_t start_worker_count(std::size_t task_count, unsigned int hardware_threads) noexcept;

/// Per-participant gate between a newly started child's reader thread and RunOutput.
///
/// While participant processes start in parallel, each child's reader thread drains stdout and
/// stderr immediately so a verbose startup does not fill the OS pipe buffer (4 KiB by default on
/// Windows anonymous pipes). Up to `kMaxBufferedLines` early lines are buffered under `mutex_`
/// without taking RunOutput's lock; if more arrive before `participant_started` is emitted on the
/// main thread, the reader thread waits on `cv_` until `release()` or `abandon()`.
///
/// Lock order: the main thread holds RunOutput's lock (`RunOutput::Held`), emits
/// `participant_started`, calls `release()` (taking `mutex_` briefly), and replays the buffered
/// lines via `RunOutput::Held::on_line()` before releasing RunOutput's lock. The reader thread
/// always unlocks `mutex_` before calling `forward_` (`RunOutput::on_line()`).
class ChildOutputGate
{
public:
    static constexpr std::size_t kMaxBufferedLines = 64;
    using LineSink = std::function<void(std::string_view)>;

    explicit ChildOutputGate(LineSink forward, std::size_t max_buffered_lines = kMaxBufferedLines);
    ChildOutputGate(const ChildOutputGate&) = delete;
    ChildOutputGate& operator=(const ChildOutputGate&) = delete;

    /// Called by the child's reader thread for each line read from stdout or stderr.
    void on_line(std::string_view line);

    /// Marks `participant_started` as emitted, wakes any waiting reader thread, and returns lines
    /// buffered so far in arrival order. Call while holding RunOutput's lock so replayed lines
    /// precede any live line forwarded after wakeup.
    [[nodiscard]] std::vector<std::string> release();

    /// Discards buffered lines and wakes any waiting reader thread without forwarding further
    /// lines. No-op once `release()` has been called.
    void abandon() noexcept;

private:
    enum class State
    {
        Buffering,
        Released,
        Abandoned,
    };

    LineSink forward_;
    std::size_t max_buffered_lines_;
    std::mutex mutex_;
    std::condition_variable cv_;
    State state_ = State::Buffering;
    std::vector<std::string> early_lines_;
};

/// Precomputed launch specification for one managed participant in `start_children()`.
struct StartTask
{
    std::size_t participant_index = 0;
    bool stops_on_failure = false; ///< required || bridge
    bool cooperative_stop_stdin = false; ///< dedicated stdin pipe for autonomous managed ECU stop
    std::filesystem::path executable{};
    std::vector<std::string> arguments{};
    std::filesystem::path working_directory{};
    std::vector<std::pair<std::string, std::string>> environment{};
    std::shared_ptr<ChildOutputGate> gate{};
};

/// Result slot written by one worker in `run_start_tasks()`.
struct StartSlot
{
    long pid = 0;
    std::string start_error{};
    bool started = false;
    bool skipped = true;
};

/// Spawns `task` (`task_index` in `tasks`) and returns its PID, or throws `process::StartError`
/// when the child cannot be started.
using StartTaskSpawner = std::function<long(std::size_t task_index, const StartTask& task)>;

/// Executes `tasks` via `spawn`, writing each task's result into the matching `StartSlot`.
///
/// When `allow_parallel` is true and `tasks.size() > 1`, runs across at most `start_worker_count()`
/// workers (capped at `kMaxStartConcurrency`, or `min(max_workers_override, kMaxStartConcurrency)`
/// when `max_workers_override > 0`), using the calling thread as worker #0 and joining all worker
/// threads via RAII before returning. If a task with `stops_on_failure` throws `StartError`, sets
/// an atomic stop flag so unclaimed tasks stay `skipped = true`. On an unexpected non-`StartError`
/// exception, joins all workers and abandons every `task.gate` before rethrowing.
///
/// When `allow_parallel` is false or `tasks.size() <= 1`, executes sequentially on the calling
/// thread without spawning threads.
[[nodiscard]] std::vector<StartSlot> run_start_tasks(const std::vector<StartTask>& tasks,
                                                     const StartTaskSpawner& spawn,
                                                     bool allow_parallel,
                                                     std::size_t max_workers_override = 0);

/// The processes the launcher started, one per participant (none for a disabled one, for one
/// started by hand and for one that could not be started).
///
/// Threads and locks: the main thread owns `children_`, `gates_` and `outcome_`. On Windows,
/// `start_children()` spawns child processes across bounded worker threads (joined before
/// folding results); on POSIX, child processes are spawned on the main thread so Linux
/// `PR_SET_PDEATHSIG(SIGKILL)` stays tied to the main thread's lifetime. Each Process's reader
/// thread writes through its `ChildOutputGate`, which buffers early lines until the main thread
/// emits `participant_started` in configuration order under `RunOutput::hold()` and releases the
/// gate.
///
/// Lifetime: destroyed before the RunOutput (a Process ends its reader thread in its destructor):
/// the Runner declares it last.
class RunParticipants
{
public:
    /// `base`: the directory of the configuration file (the participants' working directory).
    RunParticipants(const RunContext& ctx, RunOutput& out, RunOutcome& outcome, std::filesystem::path base);
    ~RunParticipants();

    /// Participant `i` is part of this run: the launcher started its process, or someone starts it
    /// by hand (manual).
    [[nodiscard]] bool in_run(std::size_t i) const
    {
        return children_[i] != nullptr || (outcome_.participants[i].enabled && outcome_.participants[i].manual);
    }

    /// For OutsideState's count of the bridges outside this run: per participant, whether it is a
    /// bridge of --connect whose process runs now and its process id. Main thread.
    [[nodiscard]] std::vector<OutsideOwn> own_bridges() const;

    /// Which participants start_children() starts.
    enum class Which
    {
        Bridges, ///< the bridges of --connect (RunMember::outside)
        Others,  ///< the participants of the file
    };

    /// Starts the participants `which` in their order (for one started by hand: writes how to
    /// start it). false if a required one or a bridge could not be started.
    [[nodiscard]] bool start_children(const std::string& uri, Which which);

    /// Runs the participant startup pipeline using custom `spawn` and `claim` callbacks (used by
    /// `start_children()` and by OS-independent concurrency tests).
    [[nodiscard]] bool start_children_with(
        const std::string& uri, Which which, const StartTaskSpawner& spawn,
        const std::function<void(std::size_t task_index, std::size_t participant_index)>& claim,
        bool allow_parallel, std::size_t max_workers_override = 0);

    /// Notes the participants whose process has ended since the last look; returns the first
    /// required one or bridge (stops_run()) among them (or -1). With `bridges_only`, it looks at
    /// the bridges alone and leaves the others for a later look.
    int look_at_children(bool before_start, bool bridges_only = false);
    int look_at_children(bool before_start, bool bridges_only, std::exception_ptr& error);

    /// Runtime slot index for `name`, or nullopt if unknown.
    [[nodiscard]] std::optional<std::size_t> find_participant_index(std::string_view name) const;
    [[nodiscard]] bool is_virtual_ecu(std::size_t slot) const
    {
        // Slots appended after the fixed plan are always managed ECUs.
        return !stops_run(outcome_.participants[slot]) &&
               (slot >= ctx_.config.participants.size() ||
                ctx_.config.participants[slot].role == config::ParticipantRole::Ecu);
    }
    /// Sets the registry URI used for mid-run child spawns (also captured automatically by
    /// start_children_with() and falling back to outcome_.setup.registry_uri).
    void set_registry_uri(std::string uri) { registry_uri_ = std::move(uri); }
    /// Whether slot `i` currently owns a running or unreaped managed child process.
    [[nodiscard]] bool is_slot_active(std::size_t i) const noexcept;
    /// Whether slot `i` currently owns a managed autonomous standard ECU eligible for individual stop.
    [[nodiscard]] bool can_individually_stop(std::size_t i) const;
    /// Only returns true on the first observation. The owner of an active stop polls its own child.
    /// The watch must judge the recorded exit before reporting it.
    [[nodiscard]] bool poll_child_exit_now(std::size_t i);
    void emit_child_exit(const ParticipantRun& run, std::exception_ptr& error);
    void record_startup_incarnation(std::size_t i, std::string incarnation);
    /// Active incarnation bound to slot `i`'s current managed child, or empty if unknown/not active.
    [[nodiscard]] std::string_view active_incarnation(std::size_t i) const noexcept;
    void begin_optional_reap(std::size_t i, std::chrono::steady_clock::time_point deadline);

    struct OptionalReapFailure
    {
        std::string participant{};
        std::string reason{};
    };
    struct OptionalReapStep
    {
        std::optional<OptionalReapFailure> failure{};
        std::vector<std::size_t> reaped_post_start_abnormal{};
    };
    [[nodiscard]] OptionalReapStep step_optional_child_reaps(
        SimulationController& controller, control::Hub& hub, std::chrono::steady_clock::time_point now,
        std::exception_ptr& error);
    [[nodiscard]] std::optional<std::chrono::steady_clock::time_point> earliest_optional_reap_deadline() const noexcept;
    [[nodiscard]] bool has_active_virtual_ecu() const noexcept;
    [[nodiscard]] bool has_post_start_virtual_ecu() const noexcept;
    /// True iff any virtual ECU other than `excluding_slot` is currently live (excluding
    /// uncommitted mid-run starts and optional ECUs already exited / pending reap).
    [[nodiscard]] bool has_other_live_virtual_ecu(std::size_t excluding_slot) const noexcept;
    /// Enables thread-safe active occupant tracking for RPC peer control (idempotent).
    /// Must be called on the main thread before participants start.
    [[nodiscard]] std::shared_ptr<ActiveOccupantsTable> enable_active_occupants();
    /// Thread-safe snapshot table of active occupants managed by this RunParticipants (null unless enabled).
    [[nodiscard]] std::shared_ptr<ActiveOccupantsTable> active_occupants() const noexcept
    {
        return active_occupants_;
    }
    [[nodiscard]] bool should_close_for_optional_exit() const noexcept
    {
        return close_on_sole_optional_exit_ && !has_active_virtual_ecu();
    }

    /// Whether a single individual peer stop is currently in flight (not yet handed over).
    [[nodiscard]] bool has_active_peer_stop() const noexcept
    {
        return active_op_.has_value() && !active_op_->handed_over;
    }
    /// Whether a single individual mid-run peer start is currently in flight (not yet handed over).
    [[nodiscard]] bool has_active_peer_start() const noexcept
    {
        return active_start_op_.has_value() && !active_start_op_->handed_over;
    }
    /// Whether any single individual peer operation (Stop or Start) is currently in flight.
    [[nodiscard]] bool has_active_peer_op() const noexcept
    {
        return has_active_peer_stop() || has_active_peer_start();
    }
    /// Whether the active individual peer stop is already draining exit/reap/disconnect confirmation.
    [[nodiscard]] bool active_peer_stop_confirming() const noexcept
    {
        return active_op_.has_value() && !active_op_->handed_over &&
               (active_op_->forced_requested || active_op_->observed_exit.has_value());
    }
    /// Whether the active individual peer op (Stop or Start) needs bounded fast wakeup polling.
    [[nodiscard]] bool active_peer_op_confirming() const noexcept
    {
        return active_peer_stop_confirming() || has_active_peer_start();
    }
    /// Whether the active individual peer stop target's stdout/stderr pipes have reached clean EOF.
    [[nodiscard]] bool active_peer_stop_output_closed() const noexcept
    {
        return active_op_.has_value() && !active_op_->handed_over &&
               active_op_->slot < children_.size() && children_[active_op_->slot] &&
               children_[active_op_->slot]->output_closed();
    }
    /// Current deadline of the in-flight individual peer stop, if any.
    [[nodiscard]] std::optional<std::chrono::steady_clock::time_point> active_peer_stop_deadline() const noexcept;
    /// Current deadline of the in-flight individual peer operation (Stop or Start), if any.
    [[nodiscard]] std::optional<std::chrono::steady_clock::time_point> active_peer_op_deadline() const noexcept;

    /// Begins the single in-flight individual cooperative stop for fixed slot `slot`: commits
    /// `active_op_` ownership and closes only its dedicated stdin write-end before external output.
    /// Precondition: no active operation. The decision is borrowed until the next step or handover.
    const PeerStopDecision& begin_individual_stop(std::size_t slot, PeerStopDecision decision,
                                                 std::chrono::steady_clock::time_point deadline,
                                                 std::function<void(const PeerStopOutcome&)> on_complete);

    /// Whether a Hub PeerInfo `(connection_id, incarnation)` on slot `i` belongs to a rolled-back
    /// or handed-over uncommitted mid-run start attempt and must not be imported by note_late_maps().
    [[nodiscard]] bool is_uncommitted_mid_run_peer(std::size_t i, control::ConnectionId connection_id,
                                                   std::string_view incarnation) const noexcept;

    struct BeginStartResult
    {
        bool started_waiting = false;
        /// Non-empty when a preceding required peer failure was observed during pre-spawn checks.
        std::string failed_peer{};
        /// Set when rejected before spawn (zero spawns).
        std::optional<PeerStartRejection> rejection{};
        std::string detail{};
        std::vector<config::Finding> findings{};
        /// Set when pre-spawn succeeded, spawn itself failed, and no child is running.
        std::optional<PeerStartOutcome> immediate_outcome{};
        /// Borrowed decision when `started_waiting` is true (owned by `active_start_op_`).
        const PeerStartDecision* accepted_decision = nullptr;
        std::string participant{};
    };

    /// Validates, prepares, and spawns a single mid-run peer start on a defined standby or reaped
    /// slot without pausing surviving participants. Precondition: no active peer op.
    /// Leaves `request.on_decision` untouched and moves `request.on_complete` into
    /// `active_start_op_` only once the child is spawned and committed, so callers can recover
    /// callbacks cleanly on any pre-commit exception.
    [[nodiscard]] BeginStartResult begin_individual_start(
        PeerStartRequest& request, SimulationController& controller, control::Hub& hub,
        control_silkit::HubTransport& transport, RunNotes& notes, RunRecorder& recorder,
        std::chrono::steady_clock::time_point now,
        const std::function<bool()>& global_stop_pending = {});

    struct ActiveStartStep
    {
        // Another required peer failed before mid-run start commit; keep active_start_op_ for handover.
        std::string failed_peer{};
        // Terminal result owns the only completion callback; neither is retained in active_start_op_.
        std::size_t slot = 0;
        std::optional<PeerStartOutcome> completed_outcome{};
        std::function<void(const PeerStartOutcome&)> on_complete{};
    };

    /// Advances the in-flight mid-run peer start non-blockingly on one RunWatch tick.
    [[nodiscard]] ActiveStartStep step_active_peer_start(
        SimulationController& controller, control::Hub& hub, control_silkit::HubTransport& transport,
        std::chrono::steady_clock::time_point now, const std::function<bool()>& global_stop_pending = {});

    /// Hands over an in-flight mid-run peer start once when global Stop/end or a preceding fault
    /// arrives before confirmation.
    [[nodiscard]] std::optional<std::pair<PeerStartOutcome, std::function<void(const PeerStartOutcome&)>>>
    hand_over_active_peer_start(const control::Hub* hub = nullptr);

    struct HandedOverPeerOp
    {
        std::optional<std::pair<PeerStopOutcome, std::function<void(const PeerStopOutcome&)>>> stop{};
        std::optional<std::pair<PeerStartOutcome, std::function<void(const PeerStartOutcome&)>>> start{};
    };
    /// Hands over whichever single individual peer op (Stop or Start) is currently in flight.
    [[nodiscard]] HandedOverPeerOp hand_over_active_peer_op(const control::Hub* hub = nullptr);

    struct ActiveStopStep
    {
        // A different peer failed at the final check. Keep the active stop for handover.
        std::string failed_peer{};
        // A terminal result owns the only completion callback. Neither is retained in active_op_.
        std::size_t slot = 0;
        std::optional<PeerStopOutcome> completed_outcome{};
        std::function<void(const PeerStopOutcome&)> on_complete{};
        std::optional<int> force_error{};
    };
    /// Advances the in-flight individual stop non-blockingly on one RunWatch tick.
    [[nodiscard]] ActiveStopStep step_active_peer_stop(SimulationController& controller, control::Hub& hub,
                                                       std::chrono::steady_clock::time_point now,
                                                       const std::function<bool()>& global_stop_pending = {});

    /// Hands over an in-flight individual stop once when global Stop/end arrives before completion.
    [[nodiscard]] std::optional<std::pair<PeerStopOutcome, std::function<void(const PeerStopOutcome&)>>>
    hand_over_active_peer_stop();

    /// When the watch has found the simulation over (not aborted, not interrupted): notes the
    /// processes that have ended since the last look, and marks each bridge whose process has ended
    /// by itself (ParticipantRun::ended_with_run). The watch looks only every poll, and not once
    /// the simulation stops: a bridge that ended in that last moment is caught here, before the
    /// launcher asks the rest to stop.
    void note_bridges_ended_with_run();

    /// for_network: copies the line of each bridge's output that says most (RunOutput::last_line())
    /// and its last counts (RunOutput::take_counts(), which writes the last event "outside") into
    /// the result. After end_children(), which has read their output to the end, and before the
    /// result.
    void note_last_lines();

    /// After a start that failed: the first required participant or bridge whose process has ended; if one
    /// has left the simulation (`left`), waiting a moment for its process (SIL Kit may see the
    /// connection end before the process can be waited for). -1 if none ended.
    [[nodiscard]] int gone_process(bool left);
    [[nodiscard]] int gone_process(bool left, std::exception_ptr& error);

    /// Ensures the per-run POSIX socket directory exists (when the registry is local) and returns
    /// its path (empty on Windows or for network registries).
    [[nodiscard]] std::string ensure_socket_dir();

    /// Ends every participant (and any managed `fault_sim` child): after a simulation, first gives
    /// the required ones stop_timeout_ms to end by themselves; then asks the rest to stop, waits
    /// stop_timeout_ms, and ends what is left with the processes it started. `interrupts_at_end`:
    /// the stop requests that had come when the simulation had ended (one more cuts the first wait
    /// short).
    /// Keep the first observer error for the caller, including any from the watch.
    void end_children(bool ran, int interrupts_at_end, std::exception_ptr& error, RunFaultSimulator* fault_sim = nullptr);

    /// The participants someone started by hand: the launcher cannot end their processes. If the
    /// simulation did not start, they still wait for it: the controller aborts it, which ends them
    /// (an ecu_main executable). Then waits up to stop_timeout_ms for each that joined to leave
    /// the simulation, so that the registry and the controller stay until they have.
    void end_manual(SimulationController& controller, bool ran, int interrupts_at_end, std::exception_ptr& error);
    /// Attempts final removal of any remaining staged `--initial-inputs` temporary files and marks
    /// `ParticipantRun::initial_inputs_cleanup_unconfirmed` on any slot whose removal is still unconfirmed.
    void finalize_initial_input_cleanup() noexcept;

private:
    /// A participant someone starts by hand: the lines (or the event) with where and how to start it.
    void show_manual(const config::ParticipantConfig& p, const std::filesystem::path& executable,
                     const std::string& written_executable, const std::vector<std::string>& arguments,
                     const std::filesystem::path& workDir);
    [[nodiscard]] StartTask assemble_start_task(std::size_t i, std::vector<std::string> arguments,
                                                const std::filesystem::path& executable,
                                                const std::filesystem::path& participantWorkDir, bool bridge,
                                                const std::string& listen_value);
    [[nodiscard]] bool stage_initial_inputs(std::size_t slot, const std::vector<control::Write>& writes,
                                            const control::MappedSchema* mapped_schema, std::string& error_out);
    void cleanup_initial_input_file(std::size_t i) noexcept;
    void cleanup_all_initial_input_files() noexcept;
    [[nodiscard]] bool required_running(std::exception_ptr& error);
    /// Waits up to `timeout` until `done()` using bounded 1 -> 2 -> 4 -> 5 ms backoff; stops
    /// waiting once more than `interrupts_allowed` interrupts have come.
    template <class Done>
    Waited wait_until(std::chrono::milliseconds timeout, int interrupts_allowed, Done done);

    struct ActivePeerOp
    {
        std::size_t slot = 0;
        std::chrono::steady_clock::time_point deadline{};
        std::chrono::steady_clock::time_point force_deadline{};
        bool forced_requested = false;
        bool handed_over = false;
        std::optional<process::ExitStatus> observed_exit{};
        PeerStopDecision decision{};
        std::function<void(const PeerStopOutcome&)> on_complete{};
    };

    enum class PeerStartPhase
    {
        WaitingConfirm,
        ReapingFailed,
    };

    struct UncommittedMidRunPeer
    {
        control::ConnectionId connection_id = 0;
        std::string incarnation{};
    };

    struct SlotMetadata
    {
        std::string startup_incarnation{};
        /// Latest failed/handed-over uncommitted Hub identity (at most 1 per slot).
        std::optional<UncommittedMidRunPeer> uncommitted_mid_run_peer{};
        /// Prior Hub identity captured at handover or unconfirmed-reap failure to also exclude any
        /// late Hello arriving from an unreaped child before note_late_maps().
        std::optional<UncommittedMidRunPeer> handed_over_start_prior{};
        std::optional<std::chrono::steady_clock::time_point> optional_reap_deadline{};
    };

    struct ActivePeerStartOp
    {
        std::size_t slot = 0;
        PeerStartPhase phase = PeerStartPhase::WaitingConfirm;
        std::chrono::steady_clock::time_point deadline{};
        std::chrono::steady_clock::time_point graceful_deadline{};
        std::chrono::steady_clock::time_point reap_deadline{};
        bool force_requested = false;
        std::optional<int> force_stop_error{};
        bool handed_over = false;
        config::ParticipantConfig effective_participant{};
        std::string working_directory{};
        std::optional<SimDuration> step{};
        bool sample_every_step = false;
        control::ConnectionId prior_connection_id = 0;
        std::string prior_incarnation{};
        std::uint64_t prior_version_mismatches = 0;
        control::ConnectionId prior_hub_connection_id = 0;
        std::string prior_hub_incarnation{};
        std::optional<process::ExitStatus> observed_exit{};
        std::string failure_detail{};
        ParticipantRun saved_run{};
        PeerStartDecision decision{};
        std::function<void(const PeerStartOutcome&)> on_complete{};
    };

    void record_uncommitted_mid_run_peer(std::size_t slot, control::ConnectionId connection_id,
                                         std::string incarnation);
    void release_reaped_child(std::size_t slot);
    [[nodiscard]] static std::string_view missing_reap_reason(bool exit_ok, bool tree_ok, bool output_ok,
                                                              bool hub_ok) noexcept;
    static void restore_transient_run_state(ParticipantRun& run, const ParticipantRun& saved);
    static void reset_transient_run_state_for_start(ParticipantRun& run);

    const RunContext& ctx_;
    RunOutput& out_;
    RunOutcome& outcome_; ///< the main thread's
    std::filesystem::path base_;
    std::string registry_uri_;
    RunSocketDir socket_dir_; ///< before children_: destroyed after children_ are killed and reaped
    std::vector<std::filesystem::path> initial_input_files_;
    std::vector<SlotMetadata> slot_metadata_;
    bool close_on_sole_optional_exit_ = false;
    std::vector<std::shared_ptr<ChildOutputGate>> gates_; ///< before children_: outlives reader threads
    std::vector<std::unique_ptr<process::Process>> children_;
    std::shared_ptr<ActiveOccupantsTable> active_occupants_;
    std::optional<ActivePeerOp> active_op_{};             ///< at most 1 in-flight individual stop
    std::optional<ActivePeerStartOp> active_start_op_{};  ///< at most 1 in-flight individual start
};

} // namespace vehicle_sil::runner::detail
