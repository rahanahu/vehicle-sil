// SPDX-License-Identifier: MIT
//
// First-class per-run management of vehicle_sil_can_bus_simulator when CAN fault rules are
// declared: temporary netsim config & fault-report directory, child process lifecycle, JSON report
// parsing (with fallback when terminated before writing), and Events v4 emission. Internal.
#pragma once

#include "run_context.hpp"
#include "run_output.hpp"

#include "vehicle_sil/process/child_process.hpp"

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::runner::detail {

/// Formats a SIL Kit Network Simulator YAML config listing `can_networks` with step `time_step_ms`.
[[nodiscard]] std::string format_can_netsim_yaml(std::int64_t time_step_ms, const std::vector<std::string>& can_networks);

/// Formats one `--fault` argument: `<network>:<participant>[/<controller>]:<tx|rx|both>:<from_ms>:<until_ms>`.
[[nodiscard]] std::string format_can_fault_spec(const config::CanFaultConfig& fault);

/// Parses `vehicle_sil_can_bus_simulator --fault-report` JSON into per-rule FaultRun values aligned
/// with `entries`. Returns nullopt if malformed or rule count mismatches.
[[nodiscard]] std::optional<std::vector<FaultRun>> parse_fault_report_json(
    std::string_view text, const std::vector<config::FaultEntry>& entries);

/// Builds fallback FaultRun entries when no valid simulator report is available.
/// Leaves `effective_start_ms` and `effective_end_ms` unset (`nullopt`), `matched_controllers = 0`,
/// and `end_reason = Aborted` so unconfirmed fault timings are never fabricated.
[[nodiscard]] std::vector<FaultRun> fallback_fault_runs(const std::vector<config::FaultEntry>& entries);

/// Manages the optional per-run vehicle_sil_can_bus_simulator process and its temporary files.
///
/// Threads and locks:
/// - Main thread owns lifecycle methods (prepare, start, poll_exited, running, request_stop,
///   kill_tree, finish_output, collect_report, cleanup).
/// - Process reader thread calls on_line(), forwarding to RunOutput::on_extra_line() and recording
///   the last error line under `line_mutex_` (leaf lock, never calls out).
/// - Destroyed before RunOutput (declared at the end of RunnerImpl alongside RunParticipants).
class RunFaultSimulator
{
public:
    RunFaultSimulator(const RunContext& ctx, RunOutput& out);
    ~RunFaultSimulator();

    RunFaultSimulator(const RunFaultSimulator&) = delete;
    RunFaultSimulator& operator=(const RunFaultSimulator&) = delete;

    /// True when this run has at least one declared CAN fault rule.
    [[nodiscard]] bool active() const noexcept { return !ctx_.plan.faults.empty(); }

    /// Creates the per-run temporary directory and writes `netsim.yaml`. No-op when !active().
    /// Sets `outcome.setup.error` and returns false on error.
    [[nodiscard]] bool prepare(RunOutcome& outcome);

    /// Starts `vehicle_sil_can_bus_simulator` connected to `uri`. No-op when !active().
    /// Sets `outcome.setup.error` and returns false if the process cannot be spawned.
    [[nodiscard]] bool start(const std::string& uri, const std::string& socket_dir_path, RunOutcome& outcome);

    /// Polls the simulator process; caches and logs its exit once.
    [[nodiscard]] std::optional<process::ExitStatus> poll_exited();

    /// True if the simulator process was started and has not exited or been killed yet.
    [[nodiscard]] bool running();

    /// Sends a graceful stop request (SIGTERM / Ctrl+Break).
    [[nodiscard]] bool request_stop();

    /// True if the simulator process and any children it spawned have exited.
    [[nodiscard]] bool finished_tree();

    /// Force-terminates the simulator process tree.
    void kill_tree();

    /// Waits for stdout/stderr reader thread to drain (up to `timeout`).
    void finish_output(std::chrono::milliseconds timeout);

    /// Reads `--fault-report` (or falls back when missing/invalid), populates `outcome.faults`,
    /// emits Events v4 `"fault"` events while the run window is still open, and cleans up temp files.
    void collect_report(RunOutcome& outcome, bool ran);

    /// Removes per-run temporary files and directory. Safe to call multiple times.
    void cleanup() noexcept;

    [[nodiscard]] std::optional<process::ExitStatus> exit_status() const noexcept { return exit_; }
    [[nodiscard]] bool killed() const noexcept { return killed_; }
    [[nodiscard]] std::string last_error_line() const;

private:
    const RunContext& ctx_;
    RunOutput& out_;
    std::filesystem::path temp_dir_{};
    std::filesystem::path config_path_{};
    std::filesystem::path report_path_{};
    std::unique_ptr<process::Process> child_{};
    std::optional<process::ExitStatus> exit_{};
    bool stopped_by_launcher_ = false;
    bool killed_ = false;
    bool collected_ = false;
    mutable std::mutex line_mutex_{};
    config::detail::LastLine last_line_{};
};

} // namespace vehicle_sil::runner::detail
