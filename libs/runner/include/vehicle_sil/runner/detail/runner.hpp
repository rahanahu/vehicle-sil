// SPDX-License-Identifier: MIT
//
// One run from its setup to the end of its participants (Runner), as run_file() drives it: its two
// stages and what its caller reads of it. Internal: in detail/ only because run_file() is on the
// other side of the run's boundary. The parts of the run, its threads and what it has of SIL Kit
// are behind a pointer (RunnerImpl, src/runner_impl.hpp of the runner, beside run.cpp),
// so that this header reaches no SIL Kit header, no header of the controller (core's
// simulation_controller.hpp) and none of the run's private headers. The parts and the threads:
// the comment at the top of run.cpp.
#pragma once

#include "vehicle_sil/config/detail/individual_start.hpp"
#include "vehicle_sil/runner/run_controls.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/runner/run_outcome.hpp"
#include "vehicle_sil/runner/run_plan.hpp"

#include <cstddef>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace vehicle_sil::control {
class Hub;
} // namespace vehicle_sil::control

namespace vehicle_sil::runner::detail {

/// What run_file() did between the two stages of a Runner (prepare(), then run()): whether it
/// started a control server (RunHost::control), and how that went. As made: none.
struct ControlServerStart
{
    std::optional<ControlServerInfo> listening; ///< the server listens there
    std::optional<std::string> error;           ///< it could not be started: why (what its start threw)
};

/// Thread-safe leaf-locked table of active run occupants (running, starting, or stopping) keyed
/// by fixed participant slot index. Owned via shared_ptr by RunParticipants so mid-run preparation
/// and pre-spawn revalidation can snapshot occupants safely even after Runner destruction.
class ActiveOccupantsTable
{
public:
    explicit ActiveOccupantsTable(std::size_t slot_count = 0) : slots_(slot_count) {}
    ActiveOccupantsTable(const ActiveOccupantsTable&) = delete;
    ActiveOccupantsTable& operator=(const ActiveOccupantsTable&) = delete;

    /// Only the watch thread publishes a new name, once it has passed all rejection points.
    /// Unlike active occupancy the accepted definition survives reaping and spawn failures.
    void remember(config::detail::UnregisteredPeerOrigin origin)
    {
        const std::lock_guard lock(mutex_);
        origins_.push_back(std::move(origin));
    }

    [[nodiscard]] std::vector<config::detail::UnregisteredPeerOrigin> origins() const
    {
        const std::lock_guard lock(mutex_);
        return origins_;
    }

    void set(std::size_t slot, config::detail::ActiveOccupant occupant)
    {
        const std::lock_guard lock(mutex_);
        if (slot >= slots_.size())
        {
            slots_.resize(slot + 1);
        }
        occupant.slot = slot;
        slots_[slot] = std::move(occupant);
    }

    void clear(std::size_t slot)
    {
        const std::lock_guard lock(mutex_);
        if (slot < slots_.size())
        {
            slots_[slot].reset();
        }
    }

    void clear_all()
    {
        const std::lock_guard lock(mutex_);
        for (auto& s : slots_)
        {
            s.reset();
        }
    }

    /// Returns a slot-preserving copy of the occupant table (empty slots remain std::nullopt so
    /// standby or reaped ECU slots never shift generated bridge slot indices).
    [[nodiscard]] std::vector<std::optional<config::detail::ActiveOccupant>> snapshot_slots() const
    {
        const std::lock_guard lock(mutex_);
        return slots_;
    }

    [[nodiscard]] std::vector<config::detail::ActiveOccupant> snapshot() const
    {
        const std::lock_guard lock(mutex_);
        std::vector<config::detail::ActiveOccupant> out;
        out.reserve(slots_.size());
        for (const auto& s : slots_)
        {
            if (s)
            {
                out.push_back(*s);
            }
        }
        return out;
    }

private:
    mutable std::mutex mutex_;
    std::vector<std::optional<config::detail::ActiveOccupant>> slots_;
    std::vector<config::detail::UnregisteredPeerOrigin> origins_;
};

class RunnerImpl; // the parts of the run and the order of its phases

/// One run: its parts, and the order of its phases in two stages. prepare() opens the run's files;
/// run() does everything from the registry to the end. Between them the caller starts what serves
/// the run's hub from outside (a control server), so that it listens before the registry does.
/// The hub is made with the Runner (by its RunControl) and lives as long as it (and as whoever else
/// holds it). The registry, the controller and the hub's transport live in run() only, in a
/// RunConnection; the parts are given the controller in the calls that need it. A Runner can be
/// destroyed whenever run() has returned, also while the closing thread of its run is still closing
/// (it was left at its limit). Neither copied nor moved.
class Runner
{
public:
    /// `plan`: plan_run() of the check that passed. `observers`: the caller's functions, copied.
    /// `events`: what the run tells while it lasts (the object of RunLent::events, or null);
    /// it outlives the Runner. `controls`: RunLent::controls, or the run's own; they outlive the Runner.
    Runner(RunPlan plan, RunObservers observers, RunEvents* events, RunControls& controls);
    ~Runner();
    Runner(const Runner&) = delete;
    Runner& operator=(const Runner&) = delete;

    /// The first stage: the phase "starting", then the run's files (the participants' logs, the
    /// timeline). Returns the run's hub (never null, for whoever serves it; the holder keeps the
    /// hub only, see RunConnection) if the run goes on; null if it does not (it was interrupted
    /// before it began, or a file cannot be opened: the outcome says so). Nothing of SIL Kit
    /// exists yet, and no other thread of the run. run() must follow, whatever this returned.
    [[nodiscard]] std::shared_ptr<control::Hub> prepare();

    /// The second stage, once, after prepare(): the registry, the participants, the simulation and
    /// its end; all of the outcome. After a prepare() that returned null it starts nothing and
    /// only ends the time commands. `server`: what the caller did in between; the run says where
    /// the server listens, or starts nothing if it could not be started.
    RunOutcome run(const ControlServerStart& server);

    /// serve / serve --once: the run's findings that have not been written yet. Before the participants
    /// have ended (`final` false) only those that their end cannot change (settled_findings()):
    /// what is written as an event is in the result as it was written.
    void publish_findings(bool final);

    /// The plan of this run, as the Runner keeps it (with the bridges of --connect).
    [[nodiscard]] const RunPlan& plan() const;

    /// run --timeline: the timeline file was opened (prepare()) and has not been written yet.
    [[nodiscard]] bool timeline_open() const;

    /// run --timeline: true when open_timeline() opened a non-regular target directly
    /// (e.g. /dev/null or a FIFO) without staging/atomic regular-file replacement.
    [[nodiscard]] bool timeline_direct() const;

    /// Binary chunked CAN ring buffer of this run (valid after prepare() when plan().record_can is true; else null).
    [[nodiscard]] std::shared_ptr<can_log::CanRingLog> can_log() const;

    /// Enables active occupant tracking for RPC peer control (idempotent before run() starts).
    /// Returns null once run() has started to reject post-start lazy initialization.
    [[nodiscard]] std::shared_ptr<ActiveOccupantsTable> enable_active_occupants();

    /// Thread-safe snapshot table of active occupants managed by this run's RunParticipants (null unless enabled).
    [[nodiscard]] std::shared_ptr<ActiveOccupantsTable> active_occupants() const;

    /// run --timeline: writes `text` (the timeline of the run that is over, as the caller made
    /// it) to the timeline file, and says where it is. Nothing if the file was not opened (no
    /// --timeline, or the run ended before it got there). If it cannot be written: why (also in
    /// the outcome: OutcomeScenario::timeline_error), else "".
    std::string write_timeline(const std::string& text);

    /// run --timeline --record-can: stages the binary `.canlog` sidecar file prepared in prepare()
    /// and returns `{error, bytes, sha256}` (committed atomically inside `write_timeline()` before
    /// replacing the timeline JSON). Returns an empty result (`ok() == true`, `sha256.empty()`)
    /// when no `.canlog` sidecar was prepared or `outcome.scenario.can_log` is null.
    [[nodiscard]] can_log::CanLogWriteResult write_can_log();

    /// Discards any open timeline handle and staging files without modifying target paths,
    /// clearing `outcome_.scenario.timeline`. Used on setup failures (exit code 3).
    void discard_timeline();

private:
    std::unique_ptr<RunnerImpl> impl_; ///< never null
};

} // namespace vehicle_sil::runner::detail
