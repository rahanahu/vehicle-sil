// SPDX-License-Identifier: MIT
//
// The participants' processes of a run: starting them, seeing them end, ending them; and the
// participants someone starts by hand (manual), whose processes are not the launcher's. Internal.
#pragma once

#include "run_context.hpp"
#include "run_output.hpp"

#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/process/child_process.hpp"

#include <chrono>
#include <cstddef>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

#ifndef _WIN32
#include <sys/types.h>
#endif

namespace vehicle_sil::runner::detail {

class RunFaultSimulator;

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

/// The processes the launcher started, one per participant (none for a disabled one, for one
/// started by hand and for one that could not be started).
///
/// Threads and locks: the main thread only, for all of it (the processes, and the RunOutcome it
/// writes: each participant's exit, ending, start_error and what the end found). No lock of its
/// own. Each Process has a reader thread, which touches nothing here: it calls
/// RunOutput::on_line(). start_children() holds the output (RunOutput::hold()) while it makes a
/// process and writes its "started" event, so that the process's lines come after it.
///
/// Lifetime: destroyed before the RunOutput (a Process ends its reader thread in its destructor):
/// the Runner declares it last.
class RunParticipants
{
public:
    /// `base`: the directory of the configuration file (the participants' working directory).
    RunParticipants(const RunContext& ctx, RunOutput& out, RunOutcome& outcome, std::filesystem::path base);

    /// Participant `i` is part of this run: the launcher started its process, or someone starts it
    /// by hand (manual).
    [[nodiscard]] bool in_run(std::size_t i) const
    {
        return children_[i] != nullptr || (ctx_.config.participants[i].enabled && ctx_.config.participants[i].manual);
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

    /// Notes the participants whose process has ended since the last look; returns the first
    /// required one or bridge (stops_run()) among them (or -1). With `bridges_only`, it looks at
    /// the bridges alone and leaves the others for a later look.
    int look_at_children(bool before_start, bool bridges_only = false);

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

    /// Ensures the per-run POSIX socket directory exists (when the registry is local) and returns
    /// its path (empty on Windows or for network registries).
    [[nodiscard]] std::string ensure_socket_dir();

    /// Ends every participant (and any managed `fault_sim` child): after a simulation, first gives
    /// the required ones stop_timeout_ms to end by themselves; then asks the rest to stop, waits
    /// stop_timeout_ms, and ends what is left with the processes it started. `interrupts_at_end`:
    /// the stop requests that had come when the simulation had ended (one more cuts the first wait
    /// short).
    void end_children(bool ran, int interrupts_at_end, RunFaultSimulator* fault_sim = nullptr);

    /// The participants someone started by hand: the launcher cannot end their processes. If the
    /// simulation did not start, they still wait for it: the controller aborts it, which ends them
    /// (an ecu_main executable). Then waits up to stop_timeout_ms for each that joined to leave
    /// the simulation, so that the registry and the controller stay until they have.
    void end_manual(SimulationController& controller, bool ran, int interrupts_at_end);

private:
    /// A participant someone starts by hand: the lines (or the event) with where and how to start it.
    void show_manual(const config::ParticipantConfig& p, const std::filesystem::path& executable,
                     const std::string& written_executable, const std::vector<std::string>& arguments,
                     const std::filesystem::path& workDir);
    [[nodiscard]] bool any_running(bool required_only);
    /// Waits up to `timeout` until `done()` using bounded 1 -> 2 -> 4 -> 5 ms backoff; stops
    /// waiting once more than `interrupts_allowed` interrupts have come.
    template <class Done>
    Waited wait_until(std::chrono::milliseconds timeout, int interrupts_allowed, Done done);

    const RunContext& ctx_;
    RunOutput& out_;
    RunOutcome& outcome_; ///< the main thread's
    std::filesystem::path base_;
    RunSocketDir socket_dir_; ///< before children_: destroyed after children_ are killed and reaped
    std::vector<std::unique_ptr<process::Process>> children_;
};

} // namespace vehicle_sil::runner::detail
