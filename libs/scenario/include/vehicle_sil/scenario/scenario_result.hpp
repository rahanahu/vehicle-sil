// SPDX-License-Identifier: MIT
//
// Scenario results shared by the engine, run reports and events. Internal.
#pragma once

#include "vehicle_sil/can_codec/can_codec.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/scenario/availability_reason.hpp"
#include "vehicle_sil/scenario/scenario.hpp"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace vehicle_sil::scenario {

enum class StepStatus
{
    NotRun,     ///< the scenario was over before its time
    Running,    ///< begun and not decided yet (only while the scenario runs)
    Passed,
    Failed,
    Unfinished, ///< begun, and the scenario was over before it was decided
    Skipped,    ///< not for this configuration (ScenarioStep::skipped): known before the run
};
/// "not_run", "running", "passed", "failed", "unfinished", "skipped".
[[nodiscard]] const char* step_status_name(StepStatus status);
/// The same for people: "not run", "running", "ok", "FAILED", "unfinished", "skipped".
[[nodiscard]] const char* step_result_text(StepStatus status);

/// One expected comparison of a failed condition (self-contained, for run --json).
struct StepExpectedComparison
{
    Compare op = Compare::Eq;
    std::optional<control::Value> value{}; ///< literal expected value; empty when comparing against `variable`
    std::string variable{};                ///< right-hand "<participant>.<name>" when comparing two variables
    std::optional<double> tolerance{};     ///< Compare::Near only
};

/// A right-hand variable value observed on a failed condition (self-contained, for run --json).
struct StepComparedValue
{
    std::string variable{};
    std::optional<control::Value> value{};
    std::optional<SimTime> sample{};
};

/// A condition that a failed step did not meet (self-contained, for run --json).
struct StepFailedCondition
{
    std::string variable{};
    std::vector<StepExpectedComparison> expected{};
    std::optional<control::Value> actual{};
    std::optional<SimTime> sample{};
    std::vector<StepComparedValue> compared{};
    std::optional<control::Availability> expected_availability{};
    std::optional<control::Availability> actual_availability{};
    std::optional<SimTime> availability_ms{};
    std::optional<SimTime> availability_since_ms{};
    std::optional<AvailabilityReason> availability_reason{};
    std::optional<Transition> expected_transition{};
    std::optional<control::Value> previous{};
    std::optional<SimTime> previous_sample{};
    std::optional<TransitionReason> transition_reason{};
    /// 0-based index in `ScenarioStep::conditions` (populated by `describe_failure()`).
    std::optional<std::size_t> condition{};
};

/// A write of the request a failed step failed on (self-contained, for run --json).
struct StepFailedWrite
{
    std::string variable{};
    SimTime at{};
    std::optional<control::Value> value{};
    std::optional<bool> applied{false};
    std::string reason{};
    std::optional<SimTime> expected_apply_at{};
    std::optional<SimTime> actual_apply_at{};
};

/// Self-contained failure detail of a failed step (populated even without --timeline).
struct StepFailure
{
    std::vector<StepFailedCondition> conditions{};
    std::vector<StepFailedWrite> writes{};
};

/// Per-signal evaluation evidence recorded for an `expect_can` step (pass or fail).
struct CanSignalEvidence
{
    std::string name{};
    std::string expected{};
    std::string actual{};
    std::string state{};
    bool matched = false;
};

/// Structured CAN/J1939 assertion evidence recorded on `ScenarioStepRun` (for both pass and fail).
struct CanEvidence
{
    std::string network{};
    can_codec::MatchKind kind = can_codec::MatchKind::J1939;
    std::string message{};
    std::optional<std::uint32_t> can_id{};
    std::optional<bool> extended{};
    std::optional<std::uint32_t> pgn{};
    std::optional<std::uint8_t> sa{};
    std::optional<std::uint8_t> da{};
    std::optional<SimTime> at{};
    std::optional<SimTime> started_at{}; ///< set when TP / differs from `at`
    std::optional<SimTime> observable_at{};
    std::optional<SimTime> ack_at{};
    std::optional<std::uint64_t> seq{};      ///< Raw `seq` or J1939 `first_seq` (only when --record-can ON)
    std::optional<std::uint64_t> last_seq{}; ///< J1939 TP `last_seq` (when present)
    std::uint64_t matched_count = 0;
    std::vector<CanSignalEvidence> signals{};
};

/// One observed variable reading that informed a conditional step's `if:` decision.
struct StepConditionSample
{
    std::string variable{};
    std::optional<control::Value> value{};
    std::optional<SimTime> sample{};
    std::uint64_t generation = 0; ///< 1-based observed participant generation (0 if unknown)
    std::optional<control::Availability> availability{};
    std::optional<SimTime> availability_at{};
};

/// Structured evaluation evidence recorded for a conditional `set` step (`if:`).
struct StepConditionResult
{
    bool matched = false;       ///< true: condition held & write proceeded; false: not met (or failed closed)
    SimTime evaluated_at{};     ///< controller boundary P whose strict `< P` observation decided the step
    std::string reason{};       ///< concise human-readable outcome / reason
    std::vector<StepConditionSample> samples{}; ///< observed LHS/RHS readings with sample time, value, generation
};

/// What became of one step.
struct ScenarioStepRun
{
    std::size_t index = 0; ///< from 1, in the order of the file
    std::string file{};
    std::size_t line = 0;
    StepKind kind = StepKind::Set;
    StepStatus status = StepStatus::NotRun;
    /// True once at least one Hub write request was issued for this step (including immediate Busy/refusal;
    /// does not guarantee delivery, acceptance, full issuance of split writes, or application).
    bool issued = false;
    /// Non-zero `(group, branch, leaf)` 1-based coordinates when inside a `parallel` group.
    ParallelLeafRef parallel{};
    std::string text; ///< ScenarioStep::text
    /// Its time (at_ms, or after_ms from the end of the step before it), once that is known.
    std::optional<SimTime> start{};
    /// The virtual time that decided it. Passed: the start of the ECU step that applied a set (the
    /// latest of them), the end of a ramp or a wave, the time of an expect,
    /// the sample at which a wait_until or an expect with within_ms became true, the end of a
    /// hold_for_ms. Failed: the sample that broke a hold, the time a wait ran out, the time of the
    /// write that failed; for a failure before anything happened, its start.
    /// Skipped: none (nothing happened at a time of the simulation).
    std::optional<SimTime> at{};
    /// From where the next step's after_ms counts (Passed, and a step whose end is known before).
    std::optional<SimTime> end{};
    /// Failed: the code of its finding ("scenario-failed", "scenario-timeout", "scenario-write")
    /// and why, in one line with the times and the values. Skipped:
    /// "scenario-skipped" and why (ScenarioStep::skipped).
    std::string code{};
    std::string message{};
    /// A ramp or a wave whose expect is not checked in this configuration: why
    /// (ScenarioStep::expect_skipped), or "". Known before the run, whatever its status.
    std::string expect_skipped{};
    std::string name{};
    std::vector<SourceFrame> call_stack{};
    std::size_t failed_line = 0; ///< 1-based line of the specific failing clause/write if different from `line`
    /// Failed: self-contained structured failure detail, populated even without --timeline.
    std::optional<StepFailure> failure{};
    /// ExpectCan: structured CAN/J1939 evaluation evidence (populated for both Passed and Failed steps).
    std::optional<CanEvidence> can_evidence{};
    /// Conditional Set (`if:`): structured condition evaluation evidence (boundary P, samples, generation, outcome, reason).
    std::shared_ptr<const StepConditionResult> condition{};
};

enum class ScenarioStatus
{
    NotRun,     ///< the simulation did not start
    Passed,     ///< every step passed or was skipped (ScenarioRun::skipped() says how many)
    /// A step failed (the first one in virtual time; ScenarioRun::steps says which), or the run
    /// refused to begin the scenario (no step was run; the run's finding says why, e.g.
    /// "scenario-not-observed"), or a dither grid write failed after all steps passed before end_ms
    /// (ScenarioRun::code / ScenarioRun::message).
    Failed,
    Incomplete, ///< the simulation ended for another reason before the last step was decided
};
/// "not_run", "passed", "failed", "incomplete".
[[nodiscard]] const char* scenario_status_name(ScenarioStatus status);

/// Runtime summary for one `parallel` group (stored once per parent, never duplicated onto leaves).
struct ScenarioParallelGroupRun
{
    std::size_t group = 0;                ///< 1-based group index
    std::string name{};                   ///< optional parent `name:`
    std::string file{};                   ///< origin file path if from a template
    std::size_t line = 0;                 ///< 1-based line of the parallel parent
    std::vector<SourceFrame> call_stack{};
    std::optional<SimTime> origin{};      ///< resolved absolute origin G (empty if never opened)
    std::optional<SimTime> join{};        ///< planned join time G + L (empty if never opened)
    StepStatus status = StepStatus::NotRun;
};

struct ScenarioRun
{
    std::string file; ///< as the user named it
    std::string name;
    std::string case_name{};
    std::vector<config::ParamValue> params{};
    ScenarioStatus status = ScenarioStatus::NotRun;
    std::vector<ScenarioStepRun> steps{};
    /// Runtime summaries for each `parallel` group in source order (empty for sequential scenarios).
    std::vector<ScenarioParallelGroupRun> parallel_groups{};
    std::optional<std::int64_t> end_ms{};
    /// Dynamic scenarios: absolute virtual time origin T_base (= P + step); empty for static `--scenario`.
    std::optional<SimTime> start_at{};
    /// Passed and Failed: the step of the launcher's controller at which the scenario was over
    /// (the simulation stands there until it is stopped).
    std::optional<SimTime> over_at{};
    /// Failed without a failed step (e.g. a dither grid write after all steps passed before end_ms):
    /// the finding code, message, and provenance. `failed_at` holds the authoritative virtual
    /// failure timestamp for any `Failed` run that failed at a virtual time (both step-level
    /// failures and post-steps scenario-level failures); empty for pre-start/runner failures
    /// without a virtual failure time (e.g. "scenario-not-observed", "scenario-time-overflow").
    std::string code{};
    std::string message{};
    std::optional<SimTime> failed_at{};
    std::string failed_file{};
    std::size_t failed_line = 0;
    std::string failed_name{};
    std::vector<SourceFrame> failed_call_stack{};
    /// Scenario::has_dither, and then what the scenario's "inputs" declare
    /// (scenario_inputs_text()) and Scenario::lines: what the text puts on the inputs, known
    /// before the run. Empty without a dither.
    bool has_dither = false;
    std::vector<ScenarioLineText> inputs{};
    std::vector<ScenarioLineText> lines{};

    /// How many steps are skipped: a scenario that passed with some did not look at everything.
    [[nodiscard]] std::size_t skipped() const;
    /// How many expects beside a ramp or a wave were not checked (ScenarioStepRun::expect_skipped):
    /// their steps ran, and are not counted in skipped().
    [[nodiscard]] std::size_t unchecked_expects() const;
};

/// The run of `scenario` before anything happened: every step NotRun, or Skipped with its reason
/// (`file` is the caller's to set).
[[nodiscard]] ScenarioRun scenario_not_run(const Scenario& scenario);

} // namespace vehicle_sil::scenario
