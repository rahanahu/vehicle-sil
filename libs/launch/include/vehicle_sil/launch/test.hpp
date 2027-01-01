// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch test: runs every scenario of a list against a configuration, once for each
// of its variants, one run after the other (run_file() each time: its own registry, controller
// and participants' processes, nothing kept between two runs), and reports all of them as one
// table for people and as JSON. Internal; not part of the library API. docs/simulation-run.md
// (the section on vehicle_sil_launch test).
#pragma once

#include "vehicle_sil/launch/run.hpp"

#include <chrono>
#include <cstddef>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace vehicle_sil::launch {

/// The version of the JSON of `vehicle_sil_launch test --json` (the key "vehicle_sil_test").
inline constexpr int kTestFormat = 2;

/// One scenario file of a test.
struct TestScenario
{
    /// The file as the user could name it (UTF-8), and as the outputs name it: test_file() reads it
    /// by this name (process::path_from_utf8()), and each run takes it as its scenario
    /// (RunIntent::scenario).
    std::string shown;
};

/// What list_scenarios() found.
struct ScenarioList
{
    std::vector<TestScenario> scenarios{};
    /// What is wrong with the command line (code "usage"): a path that does not exist, a directory
    /// without scenario files or one that cannot be listed.
    std::vector<config::Finding> errors{};
};

/// The scenario files from `given` (each as written, UTF-8), in the order given. A
/// directory stands for the regular files directly in it whose names end in .yaml, .yml or .json
/// (ASCII letters of either case), in the order of their names as UTF-8 bytes (the same on every
/// system; subdirectories are not entered), each shown as "<given>/<name>". Anything else that
/// exists is taken as a scenario file. Nothing is removed if a file is named twice.
[[nodiscard]] ScenarioList list_scenarios(const std::vector<std::string>& given);

enum class TestRunResult
{
    Passed,      ///< the run passed (RunResult::Passed)
    Failed,      ///< the check or the run failed, or nothing could be set up
    Skipped,     ///< the scenario is not for the variant (its "only"): nothing was started
    Interrupted, ///< the launcher was interrupted during this run
    /// The test ended before it: an interrupt, --fail-fast, or a run that left the launcher's
    /// SIL Kit connection open (TestReport::connection_not_closed).
    NotRun,
};

/// One variant with one scenario.
struct TestRun
{
    std::string variant; ///< "" if the configuration defines no variants
    std::string scenario; ///< TestScenario::shown
    TestRunResult result = TestRunResult::NotRun;
    /// Why, in one line: the first error of a failed run (and how many more), what the scenario
    /// is only for, why it was not run; how many steps a run that passed skipped, how many expects
    /// beside a ramp or a wave it did not check and how many warnings it has; or "".
    std::string reason{};
    /// The run's report (what `run --json` writes for it); empty for Skipped and NotRun.
    std::optional<RunReport> run{};
    std::string case_name{};
};

enum class TestResult
{
    Passed, ///< no run failed (skipped ones do not count), and none was left out
    /// At least one run failed; or runs were left out though nobody interrupted the test
    /// (TestReport::connection_not_closed); or, with --strict, no run was run at all.
    Failed,
    Interrupted, ///< the launcher was interrupted: the runs after that were not run
    Unreadable,  ///< the configuration cannot be read: nothing was run
    Usage,       ///< the command line was wrong: nothing was run
};

/// The options of the command line that every run of a test takes: what `vehicle_sil_launch run`
/// needs to be one of them again (format_test_text()), and what chose the variants.
struct TestArguments
{
    std::vector<std::string> variants{}; ///< --variant, as given; empty: every variant
    std::vector<std::string> cases{};    ///< --case, as given; empty: all cases of each scenario
    std::vector<config::ParamValue> params{};    ///< --param
    std::vector<std::string> disable{};  ///< --disable
    std::vector<std::string> enable{};   ///< --enable
    std::optional<std::chrono::milliseconds> timeout{};           ///< --timeout-ms
    std::optional<std::int64_t> stop_at_ms{};                     ///< --stop-at-ms (when CLI set or overrode it)
    std::optional<std::chrono::milliseconds> describe_timeout{};  ///< --describe-timeout-ms, if not the default
    config::TimePolicy time_policy = config::TimePolicy::Realtime; ///< effective time_policy
    std::optional<config::TimePolicy> cli_time_policy{};           ///< explicit CLI --time-policy, if given
    bool time_policy_from_request = false;                         ///< true when effective time_policy came from --request
    std::optional<bool> strict{};                                  ///< explicit CLI --strict[=true|false], if given
    bool strict_from_request = false;                              ///< true when effective strict came from --request
    bool speed_from_request = false;                               ///< true when speed came from --request
    std::optional<std::int64_t> participant_start_timeout_ms{};   ///< --participant-start-timeout-ms, if not the default
    std::optional<std::int64_t> participant_stop_timeout_ms{};    ///< --participant-stop-timeout-ms, if not the default
    std::string request_file{};                                   ///< --request, if given
    std::string external_registry_uri{};                          ///< --external-registry, if given
};

/// The result of `vehicle_sil_launch test`.
struct TestReport
{
    std::string file; ///< the configuration as the user named it
    bool strict = false;
    std::optional<std::int64_t> stop_at_ms{};        ///< effective stop_at_ms (CLI or --request)
    std::optional<std::int64_t> late_tolerance_ms{}; ///< effective late_tolerance_ms (--request)
    TestArguments given{};
    /// The variants that were to run, in the file's order; empty if the file defines none.
    std::vector<std::string> variants{};
    /// The scenarios, in the order of the command line (TestScenario::shown).
    std::vector<std::string> scenarios{};
    /// Every variant with every scenario, in the order they run: variant by variant.
    std::vector<TestRun> runs{};
    /// Why nothing was run (`usage`, `unreadable`); empty otherwise.
    std::vector<config::Finding> findings{};
    /// Names of `--request` parameters declared/used by no scenario in this batch (emitted as note `request-params-unused`).
    std::vector<std::string> unused_request_params{};
    bool usage = false;
    bool unreadable = false;
    bool interrupted = false;
    /// A run left the launcher's SIL Kit connection open (OutcomeClose::not_closed_ms):
    /// the test stopped there (the rest is NotRun, and the test failed), and the caller ends the
    /// process as it does for such a run.
    bool connection_not_closed = false;

    [[nodiscard]] std::size_t count(TestRunResult result) const;
    /// The runs that started or were checked: passed, failed or interrupted.
    [[nodiscard]] std::size_t ran() const;
    /// What the test as a whole has to say when it ran to its end (result() Passed or Failed);
    /// nothing otherwise. An error "test-runs-left": runs were left out without an interrupt.
    /// A warning "test-nothing-run": no run was run (every one was skipped), so nothing was
    /// checked; --strict fails on it.
    /// A note "test-speed-set": the time lock set runs to speed 1 (their note outside-speed-set),
    /// so the test is not as fast as possible; once, with the note of the first of them.
    /// A note "request-params-unused": parameters from --request that no scenario declared or used.
    [[nodiscard]] std::vector<config::Finding> remarks() const;
    [[nodiscard]] TestResult result() const;
    /// 0 passed; 1 failed; 3 unreadable; 4 usage; kExitInterrupted.
    [[nodiscard]] int exit_code() const;
};

struct TestOptions
{
    /// For every run: the file, what the check reads (strict, --disable and --enable, the
    /// parameters, the --describe limit), the speed and the time limit of one run. Its variant and
    /// scenario are set for each run.
    RunRequest request{};
    /// For every run: where the lines go, and the name of an interrupt.
    runner::RunObservers observers{};
    /// For every run: the interrupts (RunLent::stops). Its controls must be null (test_file()
    /// throws std::invalid_argument otherwise): each run makes its own (RunControls serves one run).
    RunLent lent{};
    /// For every run: the waits that only tests shorten.
    runner::RunLimits limits{};
    /// CheckOptions::fastest_by_default of every run: RunIntent::speed of `request` is the test's
    /// fallback. With false, a supplied RunIntent::speed is an explicit selection.
    bool fastest_by_default = false;
    /// --variant: only these variants (each must be one of the file's); empty: all of them.
    std::vector<std::string> variants{};
    /// --case: only these cases (caseless scenarios skipped; error if no scenario defines a named case); empty: all.
    std::vector<std::string> cases{};
    /// Pre-resolved scenarios (when non-empty, used directly; otherwise `scenario_targets` or `<config_dir>/scenarios` is expanded after validating `<config>`).
    std::vector<TestScenario> scenarios{};
    /// Raw positional `<scenario-or-dir>...` paths (expanded after `<config>` validation when `scenarios` is empty).
    std::vector<std::string> scenario_targets{};
    /// Explicit CLI `--strict[=true|false]`, if given (for faithful `run_alone()` reproduction over `--request`).
    std::optional<bool> cli_strict{};
    /// Explicit CLI `--time-policy realtime|free`, if given (for faithful `run_alone()` reproduction over `--request`).
    std::optional<config::TimePolicy> cli_time_policy{};
    /// --request <file>: carried over to run_alone() as given on the command line; empty: none.
    std::string request_file{};
    /// Stop after the first run that fails; the rest is TestRunResult::NotRun.
    bool fail_fast = false;
};

/// Runs every scenario for every variant of the file of TestOptions::request, one after the
/// other, in the order of TestReport::runs. Before the first run: the file is read (an unreadable
/// one ends the test), the variants are looked up, and these are usage errors: a parameter of the
/// command line that no scenario declares or uses, and an enabled participant that someone starts
/// by hand (manual: every run would wait for a person). A failed run does not end the test (unless
/// `fail_fast`); an interrupt ends the current run in order and the test with it. Writes a line
/// before and after each run (RunObservers::write_line). As run_file(): from the main thread, and
/// never throws for a problem of a file, an executable or a participant.
[[nodiscard]] TestReport test_file(const TestOptions& options);

/// The report for people: a table with one row for each run (the variant if the file has
/// variants, the scenario, the result, why), how to see one failed run in full (the command of
/// that run alone, with the options of the test that it takes, each word quoted as a POSIX shell
/// needs it), the remarks(), then one line with the result and the counts. LF line ends; no time,
/// duration or process ID in it.
[[nodiscard]] std::string format_test_text(const TestReport& report);

/// The report as JSON (format kTestFormat): the counts, then "runs", each with the object of
/// format_run_json() as "run" (null if nothing was run for it), whose "check" has no participants
/// or networks (check --json of the variant has them); "findings" has the remarks().
[[nodiscard]] std::string format_test_json(const TestReport& report);

} // namespace vehicle_sil::launch
