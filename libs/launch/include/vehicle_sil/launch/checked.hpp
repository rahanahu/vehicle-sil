// SPDX-License-Identifier: MIT
//
// check_file(): the check of one file as a use case. What it returns is the configuration's check
// (CheckReport, check.hpp) and, with --scenario, the scenario that was read with it
// (scenario_check.hpp). The outputs of both together are format_text() and format_json() of
// Checked; docs/simulation-check.md. Internal.
#pragma once

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"

#include <filesystem>
#include <functional>
#include <optional>
#include <string>

namespace vehicle_sil::launch {

struct RunRequest; // request.hpp

/// The version of the JSON that format_json() writes (its "vehicle_sil_check" key).
inline constexpr int kCheckFormat = 2;

/// Whether a checked configuration can run inside the resident launcher.
struct HotEligibility
{
    bool eligible = false;
    /// "", "fixed-registry", "manual-participants", "trace-enabled", "config-unreadable", "usage"
    std::string reason{};
    std::string message{};

    [[nodiscard]] bool operator==(const HotEligibility&) const = default;
};

/// One peer definition file read while checking a configuration.
struct PeerFileRecord
{
    /// Path as written in `participants[].peer` (first occurrence if referenced multiple times).
    std::string peer{};
    /// Shown path of the peer file (relative to working directory when config is relative).
    std::string file{};
    /// Canonical resolved path (UTF-8) when readable, or empty.
    std::string resolved_path{};
    /// Lowercase hex FIPS 180-4 SHA-256 of the raw peer file bytes, or empty if unreadable.
    std::string sha256{};

    [[nodiscard]] bool operator==(const PeerFileRecord&) const = default;
};

/// What check_file() returns: the check of the configuration, with the scenario of --scenario.
/// The findings of the scenario are in CheckReport::findings (with Finding::file set), so that the
/// counts, the exit code and the order stay one: `scenario` only says what was read. A run, a test
/// and the outputs read it from here; the checks of the configuration take the CheckReport part.
/// Copying it into a CheckReport drops the scenario: take a result of check_file() as a Checked.
struct Checked : config::CheckReport
{
    /// --scenario: the scenario file that was read and checked.
    std::optional<scenario::ScenarioCheck> scenario{};
    /// --derived: validated declarative derived-variable manifest (zero dynamic loading during check).
    std::optional<scenario::DerivedManifest> derived_manifest{};
    /// --scenario-only: standalone scenario validation without a simulation configuration.
    bool scenario_only = false;
    /// --scenario-only: true when the scenario file/stdin bytes were read (false -> unreadable / exit 3).
    bool scenario_readable = false;
    /// --record / RunIntent::record: resolved extra variables to record in the timeline.
    std::vector<scenario::RecordedVariable> recorded_variables{};
    /// Lowercase hex FIPS 180-4 SHA-256 of the raw configuration file bytes if read, or empty
    /// string if unreadable/not read (e.g. --text-from-stdin).
    std::string file_sha256{};
    /// Peer definition files referenced by this configuration (in deterministic sorted order);
    /// empty when the configuration uses direct participant entries only.
    std::vector<PeerFileRecord> peer_files{};
    /// Combined lowercase hex SHA-256 over the configuration file and all referenced peer files;
    /// empty when `peer_files` is empty or the configuration was unreadable.
    std::string inputs_sha256{};
    /// Peer definition files referenced by the `--compare-commands` baseline file (deterministic
    /// sorted order); empty when `--compare-commands` was not given or the baseline uses direct
    /// participant entries only.
    std::vector<PeerFileRecord> compared_peer_files{};
    /// Combined lowercase hex SHA-256 over the `--compare-commands` baseline file and all its
    /// referenced peer files; empty when `compared_peer_files` is empty.
    std::string compared_inputs_sha256{};
    /// Resident-launcher eligibility evaluated for this configuration.
    HotEligibility hot_eligibility{};
    /// Directory resolved before --describe. Use the same cwd for direct entries at launch
    /// even if a symlink in the configuration path has since changed.
    std::filesystem::path participant_base{};

    /// True when this Checked report passed (supports both configuration checks and --scenario-only).
    [[nodiscard]] bool check_passed() const
    {
        if (scenario_only)
        {
            return !usage && scenario_readable && errors() == 0 && (!strict || warnings() == 0);
        }
        return passed();
    }
};

/// Evaluates resident-launcher eligibility from a Checked report.
[[nodiscard]] HotEligibility evaluate_hot_eligibility(const Checked& checked, bool trace_enabled = false,
                                                      bool refuse_fixed_registry = true);

namespace detail {
/// The scenario of a check, or null without --scenario: what the outputs' pieces take
/// (check_format.hpp).
[[nodiscard]] inline const scenario::ScenarioCheck* scenario_of(const Checked& checked)
{
    return checked.scenario ? &*checked.scenario : nullptr;
}
} // namespace detail

/// The report for people: the participants and the networks as tables, then each error and
/// warning as "<severity>: <file>:<line>: <message> [<code>]" (with the detail indented below), then a
/// summary line; with --scenario also the scenario's line, its parameters and its lines. LF line
/// ends; the same report gives the same text.
[[nodiscard]] std::string format_text(const Checked& checked);

/// The report as JSON (format kCheckFormat): fixed keys in a fixed order, the layout of to_json();
/// with --scenario also the member "scenario". docs/simulation-check.md has the keys.
[[nodiscard]] std::string format_json(const Checked& checked);

/// The process exit code of `check` (the table of the exit codes is in one place, exit_codes.hpp):
/// 4 the command line was wrong, 3 the file was not read, 1 it did not pass, 0 it passed.
[[nodiscard]] int check_exit_code(const config::CheckReport& report);
[[nodiscard]] int check_exit_code(const Checked& report);

/// How a check is made, beside what is asked for (RunRequest): what its caller is, not what the
/// user wants.
struct CheckOptions
{
    /// The request's parameters are for many scenarios (ScenarioContext::params_for_many): one
    /// that its scenario does not have is no error.
    bool params_for_many = false;
    /// Only read the file: no executable is looked for or run, and no scenario is read. The
    /// report has the file's findings, its variants and the overrides' usage errors.
    bool file_only = false;
    /// Standalone scenario validation (--scenario-only): reads `request.host.config` as a scenario
    /// file (or stdin when `config_from_stdin` is true) without a simulation configuration.
    bool scenario_only = false;
    /// Treat RunIntent::speed as a test default. The run adopts it when the time lock is off;
    /// with the time lock on, the run uses speed 1 without refusing the default.
    bool fastest_by_default = false;
    /// serve: refuse a configuration whose registry listens at a fixed address (registry_uri or a
    /// manual participant) as soon as the file is read, before any executable is described or
    /// started: CheckReport::usage with one finding that says why and to use `run`.
    bool refuse_fixed_registry = false;
    /// Injected by caller (e.g. tools/launch/main.cpp via trace::enabled()) so libs/launch never
    /// links vehicle_sil::trace; evaluated for HotEligibility when file_only is true.
    bool trace_enabled = false;
    /// Emit a Note ("request-record-unused") when host.timeline is empty and effective recording
    /// settings (record, record_after_fail_ms, record_events, record_can) came from request.origin.
    /// Set by run_file() when running without a timeline; never set for standalone `check`.
    bool note_unused_record = false;
    /// True when RunLent::events is present (serve / serve --once) so record_can streams live CAN
    /// events even without a timeline file and is not reported as request-record-unused.
    bool live_can = false;
};

/// Checks the file of `request` (RunHost::config, shown as given): reads it, checks the
/// executables, runs each --describe (bounded concurrency for live checks; results folded in
/// participant order), compares. A disabled participant's
/// executable is neither looked for nor run. With RunIntent::scenario, the scenario file is read
/// and checked against the participants' descriptions as well (if the configuration could be
/// read). Never throws for a problem of a file or of an executable: they are findings. The
/// scenario of a request file (RunRequest::origin has "scenario") is read from the directory of the
/// configuration file, and shown as the path from the working directory; any other from the
/// working directory, as it is named.
///
/// Of `request` it reads the file, the intent (the speed and --start-paused for
/// time_lock_findings(): the speed is a default with `options.fastest_by_default`), the --describe limit,
/// where the tools are, and what a check alone has: the configuration's text from standard input
/// (RunHost::config_from_stdin; then RunHost::config only says where it is), the saved descriptions
/// (RunHost::descriptions: then it starts no process at all: a participant without a saved output
/// is ParticipantStatus::NotDescribed, and --connect is checked for its form and names only) and
/// the file to save them to (RunHost::write_descriptions; an error descriptions-write if it cannot
/// be written, after the participants were described), and the file to compare the commands with
/// (RunHost::compare_commands: CheckReport::commands, read and compared once the configuration is
/// read, before anything is looked for). What only a run has (the logs, the
/// timeline, the control server, the commands of standard input) it does not read. It checks the
/// wall-clock time limit's range but does not otherwise use it.
///
/// `on_time_lock`, if given, is called once with Checked::time_lock as soon as the
/// configuration has been read (with --variant, --disable and --enable applied), before any
/// executable is looked for or run; not at all if the configuration could not be read. A run
/// gives its controls the lock there (run_file()), so that they know it before anything starts.
[[nodiscard]] Checked check_file(const RunRequest& request, const CheckOptions& options = {},
                                   const std::function<void(const config::TimeLock& lock)>& on_time_lock = {});

} // namespace vehicle_sil::launch
