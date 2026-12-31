// SPDX-License-Identifier: MIT
//
// The reader of a scenario's text (read_scenario()): internal coordinator whose definitions and
// pure helpers are split by subject:
// - scenario_declaration.{hpp,cpp}: top-level header, cases, only, root params, case/variant selection
// - scenario_compare.{hpp,cpp}: pure value comparison (holds, Uint128, enum_items_match) and formatting
// - scenario_param_constraints.{hpp,cpp}: parameter types, YAML 1.2 checks, validation, constraint lattice
// - scenario.cpp: reader pipeline, parameters, steps, ramp, same-time order, read_scenario/inspect_scenario
// - scenario_conditions.cpp: unified unbound condition-YAML grammar and catalog binding
// - scenario_templates.cpp: step templates, scoped paths, unified step-AST & metadata traversal
// - scenario_values.cpp: variables and values, hexadecimal included
// - scenario_waves.cpp: waves, their shapes and points, CSV points, and ECU step sampling checks
// - scenario_inputs.cpp: "inputs", dithers, and what the steps put on the inputs
// Internal.
#pragma once

#include "vehicle_sil/scenario/scenario.hpp"

#include "scenario_compare.hpp"
#include "scenario_declaration.hpp"
#include "scenario_parallel_conflict.hpp"
#include "scenario_param_constraints.hpp"
#include "vehicle_sil/scenario/detail/read_counters.hpp"
#include "vehicle_sil/scenario/detail/scenario_csv.hpp"
#include "vehicle_sil/scenario/detail/scenario_line.hpp"
#include "vehicle_sil/scenario/detail/scenario_shapes.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cfloat>
#include <charconv>
#include <chrono>
#include <cmath>
#include <functional>
#include <map>
#include <numeric>
#include <set>
#include <system_error>
#include <utility>

namespace vehicle_sil::scenario::reader {

using YamlNode = config::detail::YamlNode;
using YamlMapEntry = config::detail::YamlMapEntry;
using YamlNodeKind = config::detail::YamlNodeKind;

// kTopKeys and kCaseKeys live in scenario_declaration.hpp (the single authoritative header grammar).
inline const std::vector<std::string> kStepKeys = {"name",       "at_ms",       "after_ms",   "after_steps", "if",         "set",
                                                   "ramp",       "wave",        "dither",     "wait_until",  "timeout_ms", "expect",
                                                   "expect_can", "within_ms",   "hold_for_ms", "undersampled", "template",  "params",
                                                   "parallel",   "repeat",      "steps",      "start",       "stop"};
inline const std::vector<std::string> kActionKeys = {"set", "ramp", "wave", "dither", "wait_until", "expect", "expect_can", "template", "parallel", "repeat", "start", "stop"};
inline const std::vector<std::string> kParallelKeys = {"branches"};
inline const std::vector<std::string> kParallelBranchKeys = {"steps"};
inline const std::vector<std::string> kTemplateTopKeys = {"vehicle_sil_scenario_template", "name", "parameters", "steps"};
inline const std::vector<std::string> kParameterDefKeys = {"type", "default", "values", "description"};
inline const std::vector<std::string> kParameterTypes = {"integer", "number", "boolean", "string"};
inline constexpr std::size_t kMaxTemplateDepth = 16;
inline constexpr std::size_t kMaxExpandedSteps = 10'000;
inline const std::vector<std::string> kCompareKeys = {"eq", "ne", "ge", "le", "gt", "lt", "near", "tolerance"};
inline const std::vector<std::string> kConditionMapKeys = {"eq", "ne", "ge", "le", "gt", "lt", "near", "tolerance", "availability", "transition"};
inline const std::vector<std::string> kConditionKeys = {"eq", "ne", "ge", "le", "gt", "lt", "near", "tolerance", "availability", "transition", "variable"};
inline const std::vector<std::string> kVariableRefKeys = {"variable"};
inline const std::vector<std::string> kRampKeys = {"to", "over_ms", "from"};
// A wave: the shapes (one per variable) and the keys beside the shape.
inline const std::vector<std::string> kWaveShapes = {"sine", "triangle", "sawtooth", "square", "pulse",
                                                     "noise", "chirp", "lag", "chatter", "points"};
inline const std::vector<std::string> kWaveKeys = {"sine",  "triangle", "sawtooth", "square", "pulse",  "noise",      "chirp",
                                                   "lag",   "chatter",  "points",   "around", "for_ms", "interpolate"};
// A dither: what an entry of "inputs" may have, and the shapes that can be one (around 0, without an end).
inline const std::vector<std::string> kInputKeys = {"dither", "undersampled"};
inline const std::vector<std::string> kDitherShapes = {"sine", "triangle", "sawtooth", "square", "noise"};
inline constexpr const char* kDitherExample = "{ triangle: { amplitude: 1, period_ms: 100 } }";
// The keys of points from a CSV file (points: { file: ..., value: ... }).
inline const std::vector<std::string> kPointsFileKeys = {"file", "value", "time", "time_unit"};
inline constexpr const char* kPointsFileExample = "points: { file: traces/drive.csv, value: throttle }";
// How a wave that an ECU cannot see as written is run anyway (in every such message).
inline constexpr const char* kAsItIs = "; to run it as it is without this message, add undersampled: ok to the step";
// The same for a dither that "inputs" declares.
inline constexpr const char* kAsItIsInput = "; to run it as it is without this message, add undersampled: ok to the input's entry in inputs";
// Supported integer range for ramp, wave, and dither (signed 32-bit int32_t).
inline constexpr const char* kWaveformIntRangeText = "-2147483648 to 2147483647";

using config::detail::join;

// --- pure helpers (extracted out of Reader) ---

inline std::string loc_text(const std::string& file, std::size_t line)
{
    return file.empty() ? "line " + std::to_string(line) : file + ":" + std::to_string(line);
}

inline std::string short_loc(const std::string& file, std::size_t line)
{
    return file.empty() ? std::to_string(line) : file + ":" + std::to_string(line);
}

std::optional<std::string> resolve_scoped_path(const std::string& dir_rel, const std::string& raw,
                                               std::string& normalized_out, bool is_template = false);

std::string span_text(SimDuration d);

/// Failure reasons for converting `after_steps: count` with a known period into a fixed millisecond delay.
/// Shared by sequential steps (B3) and parallel branches (B4).
enum class FixedDelayError
{
    None,
    UnknownPeriod,          ///< Target period is <= 0 (unknown)
    MultiplicationOverflow, ///< count * period exceeds config::kMaxMillis (or int64_t)
    SubMillisecondUnit,     ///< count * period is not an exact whole number of milliseconds
};

/// Result of converting `after_steps: count` and an authoritative target period `period` into a fixed ms delay.
struct FixedDelayResult
{
    FixedDelayError error = FixedDelayError::None;
    std::int64_t delay_ms = 0; ///< Exact whole milliseconds when `error == FixedDelayError::None`
    SimDuration exact_ns{};    ///< Exact `count * period` when within range (for diagnostics)
};

/// Converts `after_steps: count` (count >= 0) with unique effective target period `period` into an exact
/// fixed millisecond delay `count * period`. Performs UB-free overflow checks before unit conversion and
/// never rounds or falls back to controller `time_step_ms` or `1 ms`.
[[nodiscard]] FixedDelayResult convert_after_steps_to_delay_ms(std::int64_t count, SimDuration period) noexcept;

/// Effective step period resolved for one write target of a `set`, `ramp`, or `wave` step.
struct WriteTargetPeriod
{
    std::string variable{};    ///< "<participant>.<name>"
    std::string participant{}; ///< "<participant>"
    SimDuration period{};      ///< Authoritative step period (> 0) when known, <= 0 otherwise
    bool not_in_variant = false;
};

/// Result of resolving the effective write-target period for a step (reusable by B4 parallel branches).
struct StepPeriodResolution
{
    enum class Status
    {
        Resolved,       ///< All write targets share one unique authoritative period > 0
        Unverified,     ///< Standalone mode (no simulation catalog): period cannot be verified
        Mixed,          ///< Write targets span multiple distinct authoritative periods
        Unknown,        ///< At least one write target has unknown period (not_in_variant or step <= 0)
        SkippedOnError, ///< Malformed action mapping, inspect mode, or variable resolution already errored
    };
    Status status = Status::SkippedOnError;
    SimDuration period{};
    std::vector<WriteTargetPeriod> targets{};
};

/// Outcome of resolving `after_steps` for a step (shared entry point for sequential and B4 parallel steps).
enum class AfterStepsResolution
{
    Resolved,   ///< Converted cleanly into an exact whole-millisecond delay
    Unverified, ///< Standalone mode: emitted `scenario-after-steps-unverified` note without guessing
    Error,      ///< Rejected (diagnostic already emitted)
};

/// True when `text` is an optional '-' followed by one or more ASCII digits.
inline bool is_decimal_integer_text(std::string_view text) noexcept
{
    if (text.empty())
    {
        return false;
    }
    const std::size_t start = text.front() == '-' ? 1 : 0;
    return start < text.size() &&
           std::all_of(text.begin() + static_cast<std::ptrdiff_t>(start), text.end(),
                       [](char c) { return c >= '0' && c <= '9'; });
}

/// With one decimal at most: "33.3".
inline std::string rounded_text(double value) { return number_text(std::round(value * 10.0) / 10.0); }

/// For a key in whole milliseconds: the first that is not shorter than `d`.
inline std::string whole_ms(SimDuration d) { return std::to_string((d.count() + 999'999) / 1'000'000); }

enum class Seen
{
    Yes,
    No,
    Depends, ///< on when the scenario's step begins, which is not known before the run
};

/// Whether the ECU gets a value that a wave has from `from` until `to` (times since the
/// scenario's step began; `to` is not part of it) and no longer; the wave ends at `length`.
/// `time`: when the scenario's step begins (ms), if that is known before the run.
Seen seen_between(SimDuration step, const std::optional<std::int64_t>& time, SimDuration from, SimDuration to,
                  SimDuration length, SimDuration& written, SimDuration& ends);

/// A time cell in milliseconds (`seconds`: the cell is in seconds): empty if it is not a
/// number (`ms` is then NaN), not a whole number of milliseconds, or not from 0 to kMaxMillis.
std::optional<std::int64_t> cell_ms(const std::string& cell, bool seconds, double& ms);

std::string condition_text(const ScenarioVariable& var, const ScenarioCondition& condition,
                           const std::vector<std::string>& rhs_texts);

template <class Fn>
class ScopeGuard
{
public:
    explicit ScopeGuard(Fn fn) : fn_(std::move(fn)) {}
    ~ScopeGuard() { fn_(); }
    ScopeGuard(const ScopeGuard&) = delete;
    ScopeGuard& operator=(const ScopeGuard&) = delete;

private:
    Fn fn_;
};

struct CachedTemplate
{
    std::unique_ptr<ParsedYamlDoc> doc;
    std::string shown_file;
    std::string dir_rel;
    std::vector<ParameterDef> parameters;
    const YamlNode* steps_node = nullptr;
    bool valid = false;
    std::string read_error{};
    std::string invalid_summary{};
};

/// A file the scenario names, as read once (ScenarioContext::read_file, read_csv()).
struct CsvFile
{
    std::optional<detail::CsvTable> table;
    std::string problem; ///< if there is no table: after the file's name
};

/// Raw codec file bytes cached once per normalized relative path across multi-case runs.
struct CachedCodecBytes
{
    std::optional<std::string> bytes{};
    std::string problem{};
};

/// Cache of parsed template files, CSV points files, and scenario codec files, reusable across
/// cases in inspect_scenario() and check_scenario_standalone().
struct SharedReadCache
{
    std::map<std::string, CachedTemplate> templates{};
    std::map<std::string, CsvFile> files{};
    std::map<std::string, CachedCodecBytes> codecs{};
};

/// How `Reader` resolves participants, variables, variants, and CAN codecs.
enum class ReaderMode
{
    Bound,         ///< Full validation against simulation.yaml + ECU `--describe` catalog.
    InspectParams, ///< Parameter discovery only (no variable/codec catalog binding).
    Standalone,    ///< Full scenario grammar & self-consistency validation without simulation.yaml.
};

// --- reader state structs (grouped by responsibility) ---

/// A parameter that has a value: from the scenario's "params" (`declared`) or from outside.
struct Known
{
    config::ParamValue value;
    bool declared = false;
    bool used = false;                     ///< a step has "${name}"
    std::optional<std::string> root_param; ///< root scenario parameter name if bound/forwarded from root scope
};

struct EvalScope
{
    const ParsedYamlDoc* doc = nullptr;
    std::string file{};
    std::string dir_rel{};
    std::vector<Known> params{};                            ///< every parameter that has a value
    std::map<const YamlNode*, std::size_t> substituted{};   ///< a value node that is "${name}": its index in params
    std::map<const YamlNode*, std::string> interpolated{};  ///< a scalar node with "${name}" interpolation resolved
    std::set<std::string> undefined{};                      ///< the parameters without a value, said once
};

/// Lexical evaluation scopes, active template call stack, and template expansion guards.
struct ScopeStack
{
    std::vector<EvalScope> frames{};
    std::vector<SourceFrame> active_templates{};
    std::vector<std::string> active_rel_paths{};
    std::size_t repeat_depth = 0;
    std::size_t expanded_steps = 0;
    bool too_many_expanded_steps = false;
    bool caller_template_params_incomplete = false;

    EvalScope& current() noexcept { return frames.back(); }
    const EvalScope& current() const noexcept { return frames.back(); }
    bool is_root() const noexcept { return frames.size() <= 1; }
    bool in_expansion() const noexcept { return !is_root() || repeat_depth > 0; }
    std::size_t expansion_depth() const noexcept { return active_templates.size() + repeat_depth; }
    std::string current_file() const { return is_root() ? std::string{} : frames.back().file; }
    const ParsedYamlDoc& doc() const noexcept { return *frames.back().doc; }
};

/// Catalog-bound variable lookup tables and absent/left-out variable tracking.
struct VariableBindings
{
    std::vector<const control::VariableInfo*> infos{}; ///< of scenario_.variables, in the catalog
    std::vector<const control::MappedSchema*> maps{};  ///< of scenario_.variables: its participant's map, or nullptr
    std::vector<const CatalogParticipant*> catalog_participants{}; ///< of scenario_.variables, or nullptr in standalone
    std::vector<bool> is_builtin{};                    ///< true if underlying executable variable is built-in (ecu.*)
    std::map<std::string, std::size_t> index{};
    std::map<std::string, std::size_t> bad{};
    std::map<std::string, std::string> absent{};       ///< "<participant>.<name>" that is absent: its participant
    std::set<std::string> left_out{};                  ///< the participants of absent that the variant leaves out
};

struct CheckRef
{
    std::string file;
    std::size_t line = 0;
};

struct SameTimeRead
{
    std::string file;
    std::size_t line = 0;
};

/// Virtual-time progression, check coverage, and same-virtual-time read/write ordering state.
struct StepTimelineState
{
    std::vector<CheckRef> checks{};         ///< the checks (expect, wait_until, an expect beside)
    std::vector<CheckRef> skipped_checks{}; ///< those of them that are skipped
    std::size_t unchecked_checks = 0;       ///< of skipped_checks, those of an expect beside that is not checked
    /// The end of the step before, in milliseconds, if it is known before the run.
    bool end_known = true;
    std::int64_t end_ms = 0;
    /// Earliest possible end across all steps regardless of `end_known` (wait steps contribute
    /// minimum length 0; subsequent `after_ms` and timed steps accumulate over it).
    std::int64_t min_end_ms = 0;
    std::string wait_file{};
    std::size_t wait_line = 0; ///< the first step that waits since the end was known
    /// The latest the step before can end, in milliseconds (a wait counted with its whole time).
    std::int64_t latest_ms = 0;
    bool too_long = false; ///< said once
    bool unverified_after_steps = false; ///< standalone mode saw an unverified positive after_steps without a wait step
    /// True once a real (non-skipped) wait step has executed (switches parallel conflict analysis to Q = C lattice).
    bool has_real_wait = false;
    /// True while exact phase time is known pre-wait (even across skipped waits, which do not shift the runtime lattice).
    bool phase_time_known = true;
    std::int64_t phase_time_ms = 0;
    /// Fixed virtual-time offset accumulated since the most recent real (non-skipped) wait step completed.
    std::int64_t fixed_delay_since_wait_ms = 0;
    std::map<std::size_t, SameTimeRead> same_time_reads{};
    std::set<std::size_t> same_time_warned{};
    std::optional<std::int64_t> same_time_at{};
    bool same_time_active = false;
};

/// Source location and timing metadata for one write/motion span inside an active `parallel` parent.
struct ParallelSpanMeta
{
    std::size_t variable = 0;       ///< index in Scenario::variables
    std::size_t branch = 0;         ///< 0-based branch index within the parallel parent
    std::size_t leaf_in_branch = 0; ///< 0-based leaf index within the branch
    std::size_t step_index = 0;     ///< 0-based leaf index in Scenario::steps
    std::string file{};
    std::size_t line = 0;
    std::vector<SourceFrame> call_stack{};
    std::int64_t start_ms = 0; ///< relative start offset from parent origin G (ms)
    std::int64_t end_ms = 0;   ///< relative end offset from parent origin G (ms)
    std::int64_t period_ns = 0;
};

/// Scoped state while reading the branches of a single `parallel` parent step.
struct ActiveParallelContext
{
    bool active = false;
    std::size_t parent_line = 0;
    bool parent_time_known = true;
    std::int64_t parent_time_ms = 0;
    std::size_t branch_index = 0;
    std::size_t branch_leaf_count = 0;
    std::int64_t branch_offset_ms = 0;
    bool branch_time_unknown = false;
    bool any_unverified_after_steps = false;
    bool branch_error = false;
    bool overflow_reported = false;
    std::vector<ParallelStartEntry> start_entries{};
    std::vector<bool> start_offset_known{}; ///< parallel to start_entries (false for standalone unverified after_steps)
    std::vector<parallel_conflict::Span> spans{};
    std::vector<ParallelSpanMeta> span_metas{};
    std::map<std::pair<std::size_t, std::string>, std::size_t> canonical_io_ids{};
};

/// A numeric value a step puts on an input, for check_dithers()'s warning estimate.
struct InputBase
{
    std::size_t variable;
    double value;
    std::string file{};
    std::size_t line;
    bool stays; ///< the input is left there when the step is over (a set's value, a ramp's to, a wave's middle)
    std::optional<std::int64_t> exact{};
};

struct DitherRecord
{
    std::size_t variable;
    std::string file{};
    std::size_t line;
    double reach;                 ///< how far from the value under it
    bool about;                   ///< `reach` is an estimate (a gaussian noise)
    std::optional<double> swing;  ///< its amplitude, if that bounds it
    bool quiet;                   ///< undersampled: ok
    bool off;                     ///< a dither step's none
    const char* as_it_is;         ///< how to run it as it is (kAsItIs, kAsItIsInput)
    std::string shape;
    std::vector<SourceFrame> call_stack{};
};

/// In the order of the file, of the steps that run: a value put on an input, or a dither
/// step's dither (an index in InputFlowState::dithers).
struct InputFlowEntry
{
    std::size_t step; ///< which step (a count)
    std::optional<InputBase> value{};
    std::optional<std::size_t> dither{};
};

/// Input lines and dither-flow tracking across `inputs:` and executed steps.
struct InputFlowState
{
    std::vector<DitherRecord> dithers{}; ///< those of "inputs" (the first declared of them), then those of the steps that run
    std::size_t declared = 0;
    std::vector<InputFlowEntry> flow{};
    std::set<std::size_t> placed{}; ///< the variables a step that runs puts a value on (set, ramp, wave)
    std::vector<ScenarioLineText> lines{};
    std::vector<std::size_t> line_variables{}; ///< per line of lines: its variable
    bool inputs_written = false;               ///< the file has "inputs"
    /// How the messages say to run a wave or a dither as it is (kAsItIs; kAsItIsInput while "inputs" is read).
    const char* as_it_is = kAsItIs;
};

/// Per-step scratch state passed explicitly while reading a single step (isolated from recursive template calls).
struct StepReadState
{
    std::vector<std::string> absent{};
    std::set<std::string> condition_bare_absent{};
    std::set<std::string> condition_formatted_absent{};
    bool present_reference = false;
    bool beside = false;
    bool has_hold_for_ms = false;
    bool unchecked = false;
    std::size_t motion_absent = 0;
    std::vector<InputBase> bases{};
    std::vector<DitherRecord> dithers{};
};

/// Visitor driving the single authoritative step-sequence YAML/AST traversal (`Reader::walk_steps_ast`).
struct StepAstVisitor
{
    std::function<void(const YamlNode&)> on_non_map_step{};
    std::function<void(const YamlMapEntry&)> on_key_entry{};
    std::function<void(const YamlNode&, bool allow_interpolation)> on_value_node{};
    std::function<void(const YamlMapEntry&)> on_variable_ref_entry{};
    std::function<void(const YamlNode& step_node, const YamlNode* template_node, const YamlNode* params_node)>
        on_template_call{};
};

/// Hooks for silent recursive template-call traversal shared by metadata scanning and CLI string inference.
struct TemplateCallScanHooks
{
    bool mark_root_used_and_missing = false;
    std::function<void(const ParameterDef& def, const YamlNode& arg_node, const std::string& forwarded_root)>
        on_forwarded_param{};
    std::function<void(const std::string& raw_text)> on_interpolated_string_arg{};
    std::function<void(const ParameterDef& def)> on_missing_required{};
    std::function<void(const YamlNode& callee_steps_node)> on_enter_callee{};
};

class Reader
{
public:
    Reader(const ParsedYamlDoc& doc, const ScenarioCatalog& catalog, const ScenarioContext& context,
           ScenarioRead& out, ReaderMode mode = ReaderMode::Bound, SharedReadCache* shared_cache = nullptr) :
      catalog_(catalog), context_(context), out_(out), findings_(out.findings), mode_(mode),
      cache_(shared_cache != nullptr ? *shared_cache : owned_cache_)
    {
        const auto slash = context_.scenario_file.find_last_of("/\\");
        if (slash != std::string::npos)
        {
            scenario_dir_prefix_ = context_.scenario_file.substr(0, slash);
            std::replace(scenario_dir_prefix_.begin(), scenario_dir_prefix_.end(), '\\', '/');
            while (!scenario_dir_prefix_.empty() && scenario_dir_prefix_.back() == '/')
            {
                scenario_dir_prefix_.pop_back();
            }
            if (scenario_dir_prefix_.empty() && !context_.scenario_file.empty() &&
                (context_.scenario_file.front() == '/' || context_.scenario_file.front() == '\\'))
            {
                scenario_dir_prefix_ = "/";
            }
        }
        scopes_.frames.push_back(EvalScope{&doc, context_.scenario_file, ""});
    }

    void read();

private:
    const ParsedYamlDoc& doc() const noexcept { return scopes_.doc(); }
    EvalScope& scope() noexcept { return scopes_.current(); }
    const EvalScope& scope() const noexcept { return scopes_.current(); }
    std::string current_file() const { return scopes_.current_file(); }
    bool is_bound() const noexcept { return mode_ == ReaderMode::Bound; }
    bool is_inspect() const noexcept { return mode_ == ReaderMode::InspectParams; }
    bool is_standalone() const noexcept { return mode_ == ReaderMode::Standalone; }
    bool has_contract_error_at(const YamlNode& node) const
    {
        return param_at(node) == nullptr && doc().has_contract_error_at(node);
    }

    // --- findings ---

    void add(config::Severity severity, std::string code, std::size_t line, std::string message,
             std::string participant = {}, std::string network = {}, std::size_t column = 0, std::string path = {})
    {
        findings_.push_back(config::Finding{severity, std::move(code), std::move(message), line,
                                            std::move(participant), std::move(network),
                                            format_call_stack_text(scopes_.active_templates), current_file(),
                                            scopes_.active_templates, column, std::move(path)});
    }
    void error(std::string code, std::size_t line, std::string message, std::string participant = {},
               std::string network = {})
    {
        add(config::Severity::Error, std::move(code), line, std::move(message), std::move(participant),
            std::move(network));
    }
    void error_at(std::string code, const YamlNode& node, std::string message, std::string participant = {},
                  std::string network = {})
    {
        add(config::Severity::Error, std::move(code), node.location.line, std::move(message), std::move(participant),
            std::move(network), node.location.column, node.path);
    }
    void error_at(std::string code, const YamlMapEntry& entry, std::string message, std::string participant = {},
                  std::string network = {})
    {
        const std::string path = entry.value ? entry.value->path : entry.key;
        add(config::Severity::Error, std::move(code), entry.key_location.line, std::move(message),
            std::move(participant), std::move(network), entry.key_location.column, path);
    }
    void add_at(config::Severity severity, std::string code, const std::string& file, std::size_t line,
                std::string message, std::string participant = {}, std::string network = {},
                std::string detail = {}, std::vector<SourceFrame> call_stack = {}, std::size_t column = 0,
                std::string path = {})
    {
        findings_.push_back(config::Finding{severity, std::move(code), std::move(message), line,
                                            std::move(participant), std::move(network), std::move(detail), file,
                                            std::move(call_stack), column, std::move(path)});
    }
    void unknown_key(const YamlMapEntry& entry, const std::string& prefix, const std::vector<std::string>& known,
                     std::string participant = {}, std::string network = {})
    {
        const std::string guess = config::detail::closest(entry.key, known);
        error_at("unknown-key", entry,
                 prefix + "unknown key '" + entry.key + "': " +
                     (guess.empty() ? "remove it, or use one of the keys here (" + config::detail::join(known) + ")"
                                    : "did you mean '" + guess + "'? (the keys here: " + config::detail::join(known) + ")"),
                 std::move(participant), std::move(network));
    }

    // --- parameters & unified step-AST traversal ---

    void record_template_param_constraint(const std::string& root_name, const ParameterDef& def, std::size_t line,
                                          bool emit_errors);
    void record_direct_param_usage(const YamlNode& node, ParamType usage_type);
    void collect_cli_string_params(const YamlNode* steps_node);
    void scan_cli_string_bindings(const YamlNode& steps_node, std::set<std::string>& has_string,
                                  std::set<std::string>& has_non_string);
    bool is_cli_string_param(const YamlNode& node) const;
    void add_missing_param(const std::string& name);

    /// Single authoritative step-sequence YAML/AST walker shared by runtime parameter resolution,
    /// metadata collection, and CLI string-parameter inference.
    void walk_steps_ast(const YamlNode& steps_node, const StepAstVisitor& visitor);

    /// Silently loads a cached template without polluting findings or poisoning the shared cache on error.
    const CachedTemplate* try_load_template_quiet(const std::string& normalized_rel, std::size_t call_line);

    /// Shared silent template-call binder and lexical scope recursion for metadata and CLI scans.
    void visit_silent_template_call(const YamlNode& step_node, const YamlNode* template_node,
                                    const YamlNode* params_node, const TemplateCallScanHooks& hooks);

    /// Lightweight cache-sharing scan of inputs, steps, and templates for unselected/unknown case metadata
    /// (and fallback metadata collection when parameter resolution fails). Emits no findings.
    void scan_metadata_only(const YamlNode* inputs_node, const YamlNode* steps_node);
    void scan_scalar_param_refs(const YamlNode& node, bool allow_interpolation);
    void scan_interpolated_text_refs(const std::string& text);
    void note_param_ref_metadata(const std::string& name);
    void scan_steps_metadata(const YamlNode& steps_node);

    /// The scenario's defaults (`node`, or nullptr), then the context's and chosen case's by rank.
    void take_params(const YamlNode* node, const std::vector<config::ParamValue>* case_params,
                     bool& root_params_incomplete);

    /// Finds every "${name}" under `node`: as a whole value it stands for the parameter's value
    /// from here on (param_at()); anywhere else, or without a value, it is an error.
    bool resolve_params(const YamlNode& node);
    bool check_key_no_param_ref(const YamlMapEntry& entry);

    /// Resolves parameters in `steps` sequence via `walk_steps_ast()`: step `name:` and CSV points
    /// path/column scalars support `${name}` interpolation; all other values remain whole-value `${name}` only.
    bool resolve_step_params(const YamlNode& steps_node);

    /// Interpolates zero or more `${name}` placeholders in a scalar string (no `$${` escape).
    bool resolve_interpolated_string(const YamlNode& node);
    bool resolve_interpolated_string_text(const std::string& text, std::size_t line, std::string& out);
    void report_undefined_param(const std::string& name, std::size_t line);

    /// A --param that the scenario neither declares nor uses changes nothing: an error.
    void check_given_params(const std::vector<CaseDef>& cases);

    /// A scenario whose steps that check (expect, wait_until) are all skipped passes whatever the
    /// ECUs do: a warning, so that --strict does not take it for a pass.
    void check_something_is_checked();

    /// The parameter whose value stands at `node`, or null.
    const config::ParamValue* param_at(const YamlNode& node) const;

    // What the steps' values are read with: a "${name}" reads as its parameter's value.
    bool is_scalar_value(const YamlNode& node) const;
    std::string text_of(const YamlNode& node) const;
    bool quoted(const YamlNode& node) const;
    bool plain_bool(const YamlNode& node, bool& value) const;
    bool plain_integer(const YamlNode& node, std::int64_t& value) const;
    bool plain_number(const YamlNode& node, double& value) const;
    bool plain_string(const YamlNode& node, std::string& value) const;
    bool is_hex_node(const YamlNode& node) const;
    bool is_uint64_overflow_i64(const YamlNode& node) const;
    bool is_int64_overflow(const YamlNode& node) const;
    std::string shown_value(const YamlNode& node) const;

    // --- scalar values ---

    ScenarioShapeText::Value shape_value(const YamlNode& node, std::size_t variable) const;
    bool whole_number(const YamlNode& node, std::int64_t& value) const;
    bool number_of(const YamlNode& node, std::size_t variable, double& value) const;
    std::string overflow_hint(const YamlNode& node) const;
    std::string written(const YamlNode& node, std::int64_t value) const;
    std::string written(const YamlNode& node, double value) const;

    /// A whole number of milliseconds from `least` to kMaxMillis, or empty (and an error).
    std::optional<std::int64_t> millis(const YamlNode& node, const std::string& key, std::int64_t least,
                                       const std::string& meaning);

    /// A non-negative whole step count (`after_steps`), or empty (and an error).
    std::optional<std::int64_t> after_steps_count(const YamlNode& node);

    /// Resolves the write targets of a `set`, `ramp`, or `wave` action node and checks whether they
    /// share one unique authoritative ECU period (reusable by B4 parallel branches).
    StepPeriodResolution resolve_write_targets_period(const YamlNode& action_node);

    /// Resolves `after_steps: count` against the write targets of `action_node` into an exact fixed
    /// millisecond delay (or reports unverified in standalone / rejects in bound mode).
    AfterStepsResolution resolve_after_steps_delay(const YamlNode& after_steps_node, std::int64_t count,
                                                   const YamlNode& action_node, std::int64_t& delay_ms_out);

    // --- variables ---

    const control::VariableInfo* info_of(std::size_t variable) const { return variables_.infos[variable]; }

    std::optional<std::size_t> variable_by_name(std::string_view raw_name, std::size_t line,
                                                std::vector<std::string>& absent);
    std::optional<std::size_t> variable(const YamlMapEntry& entry, std::vector<std::string>& absent);
    std::optional<std::size_t> variable(const YamlMapEntry& entry, StepReadState& state);
    std::optional<std::size_t> step_variable(std::string_view name, std::size_t line, StepReadState& state);
    const std::string* reference_name(const YamlNode& node, const std::string& prefix);
    void report_skip(const ScenarioStep& step, const StepReadState& state, std::string message);
    std::string example_variable() const;

    std::optional<control::Value> untyped_value_of(const YamlNode& node, const std::string& lhs_text,
                                                   const std::string& what);
    std::optional<control::Value> value_of(const YamlNode& node, std::size_t variable, const std::string& what,
                                           bool write);
    bool in_range(std::int64_t value, std::size_t variable) const;
    bool in_range(double value, std::size_t variable) const;
    bool writable(std::size_t variable, std::size_t line, const std::optional<std::int64_t>& time,
                  const char* over_time = nullptr);

    // --- steps & templates ---

    struct InheritedTiming
    {
        std::optional<std::int64_t> at_ms{};
        std::int64_t after_ms = 0;
    };

    void read_steps(const YamlNode& node, std::optional<InheritedTiming> first_timing = std::nullopt,
                    bool* aborted = nullptr);
    void read_step(const YamlNode& node, std::optional<InheritedTiming> inherited = std::nullopt);
    void read_parallel_step(const YamlNode& step_node, const YamlNode& parallel_node, const std::string& step_name,
                            std::optional<std::int64_t> parent_at_ms, std::int64_t parent_after_ms,
                            std::optional<std::int64_t> parent_time, std::optional<InheritedTiming> inherited,
                            bool valid_call_time, std::size_t step_line);
    void check_parallel_same_time_order(const ScenarioParallelGroup& group, std::optional<std::int64_t> parent_time,
                                        std::int64_t parent_after_ms, bool any_unverified_after_steps,
                                        const std::map<std::size_t, bool>& offset_known_by_leaf);
    void check_parallel_conflicts(const YamlNode& parallel_node, std::size_t step_line,
                                  std::optional<std::int64_t> parent_at_ms, std::int64_t parent_after_ms);
    void mark_timeline_unknown() noexcept;
    void read_template_step(const std::map<std::string, const YamlNode*>& nodes, const std::string& step_name,
                            std::optional<InheritedTiming> inherited, bool valid_call_time, std::size_t step_line);
    void read_repeat_step(const std::map<std::string, const YamlNode*>& nodes, std::optional<InheritedTiming> inherited,
                          bool valid_call_time, std::size_t step_line);
    const CachedTemplate* load_template(const std::string& normalized_rel, std::size_t call_line,
                                        const SourceFrame* call_frame = nullptr);
    bool parse_template_parameters(const YamlNode& node, std::vector<ParameterDef>& out);
    bool read_template_call_params(const YamlNode* params_node, const CachedTemplate& tpl, std::size_t call_line,
                                   std::vector<Known>& callee_params, std::vector<SourceParam>& frame_params);
    bool validate_and_report_param(config::ParamValue& val, ParamType type, std::size_t line, std::string_view label);
    std::string shown_path_for(const std::string& normalized_rel) const;

    // --- inputs, dithers & step actions ---

    void note_base(StepReadState& state, std::size_t variable, double value, std::size_t line, bool stays,
                   std::optional<std::int64_t> exact = std::nullopt);
    void note_lines(const ScenarioStep& step, const StepReadState& state, const std::optional<std::int64_t>& time);
    void check_wide_set_inheritance();
    double as_written(double value, std::size_t variable) const;
    bool reaches_outside(const InputBase& base, double reach, std::size_t variable) const;
    void check_dithers();
    void skip(ScenarioStep& step, const StepReadState& state);
    std::string skip_reason(const std::vector<std::string>& absent) const;
    void read_set(const YamlNode& node, ScenarioStep& step, StepReadState& state,
                  const std::optional<std::int64_t>& time);
    std::int64_t skipped_over_ms(const YamlNode& node);
    std::int64_t read_ramp(const YamlNode& node, ScenarioStep& step, StepReadState& state,
                           const std::optional<std::int64_t>& time);

    // --- wave ---

    using Parts = std::map<std::string, const YamlNode*>;
    using MakeShape = std::function<std::shared_ptr<const Waveform>(SimDuration)>;

    std::optional<Parts> parts_of(const YamlNode& node, const std::string& what, const std::vector<std::string>& allowed,
                                  const std::string& must);
    std::optional<double> measure(const YamlNode& node, const std::string& label, double least, bool above, double most,
                                  const std::string& meaning);
    std::optional<bool> flag(const YamlNode& node, const std::string& label, const std::string& meaning);
    std::optional<std::string> choice(const YamlNode& node, const std::string& label,
                                      const std::vector<std::string>& options);
    std::optional<std::uint64_t> seed_of(const YamlNode& node, const std::string& label);
    enum class LevelKind
    {
        Numeric,
        NumericOrBool,
        AnyScalar,
    };
    std::optional<double> level(const YamlNode& node, std::size_t variable, const std::string& key,
                                const std::string& what, StepReadState* state = nullptr,
                                LevelKind kind = LevelKind::Numeric,
                                std::optional<std::int64_t>* exact_int = nullptr);
    std::optional<detail::Periodic> periodic_of(const Parts& parts, const std::string& what, std::size_t line,
                                                std::string& text);
    std::optional<SimDuration> sampling(std::optional<std::size_t> variable, const std::string& what, std::size_t line,
                                        bool quiet);
    std::string takes_inputs(std::size_t variable) const;
    std::string step_of(std::size_t variable) const;
    const std::string& owner_of(std::size_t variable) const;
    bool check_period(std::optional<std::size_t> variable, const std::string& what, std::size_t line, bool quiet,
                      SimDuration period, const std::function<double(SimDuration)>& factor = {});
    void check_square(std::optional<std::size_t> variable, const std::string& what, std::size_t line, bool quiet,
                      const detail::Periodic& periodic, double duty);
    void check_span(std::optional<std::size_t> variable, const std::string& what, std::size_t line, bool quiet,
                    SimDuration span, const std::string& is, const std::string& sees,
                    const std::function<std::string(SimDuration)>& make);
    void check_pulse(std::size_t variable, const std::string& what, std::size_t line, bool quiet, SimDuration width,
                     const std::optional<std::int64_t>& time);
    std::int64_t skipped_wave_ms(const YamlNode& node);
    std::int64_t read_wave(const YamlNode& node, ScenarioStep& step, StepReadState& state,
                           const std::optional<std::int64_t>& time, bool quiet);
    void read_inputs(const YamlNode& node);
    void read_dither(const YamlNode& node, ScenarioStep& step, StepReadState& state, bool quiet);
    std::optional<ScenarioOverlay> read_overlay(const YamlNode& node, std::optional<std::size_t> v,
                                                const std::string& name, bool quiet, bool in_step, std::size_t shown,
                                                std::vector<DitherRecord>* step_dithers = nullptr);
    bool read_shape(const std::string& shape, const YamlNode& body, const Parts& top_parts,
                    std::optional<std::size_t> v, const std::string& name, const std::string& what, std::size_t line,
                    const std::optional<std::int64_t>& time, bool quiet, bool& good, ScenarioMotion& out,
                    std::string& text, std::optional<std::int64_t>& length, bool& wantsFor, std::string& noAround,
                    std::optional<double>& swing, MakeShape& make, StepReadState* state = nullptr);
    std::optional<ScenarioMotion> read_wave_of(const YamlNode& node, std::size_t v, StepReadState& state,
                                               const std::optional<std::int64_t>& time, bool quiet);
    void check_chirp(std::size_t variable, const std::string& what, std::size_t line, bool quiet, double top_hz);
    bool read_points(const YamlNode& body, const YamlNode* interpolate, std::size_t v, const std::string& what,
                     const std::optional<std::int64_t>& time, bool quiet, ScenarioMotion& out, std::string& text,
                     std::optional<std::int64_t>& length,
                     std::function<std::shared_ptr<const Waveform>(SimDuration)>& make, StepReadState& state);
    const CsvFile& csv(const std::string& path);
    std::optional<double> cell_value(const std::string& cell, std::size_t variable, const std::string& where,
                                     std::size_t line, StepReadState& state,
                                     std::optional<std::int64_t>* exact_int = nullptr);
    template <class Add>
    bool file_points(const YamlNode& body, std::size_t v, const std::string& what, const Add& add, std::string& source,
                     ScenarioShapeText& described, StepReadState& state);
    void check_held_points(std::size_t variable, const std::string& what, std::size_t line, bool quiet,
                           const std::vector<signal::Point>& points, const std::vector<std::string>& names,
                           const std::optional<std::int64_t>& time);

    // --- unified condition-YAML grammar & binding (scenario_conditions.cpp) ---

    enum class UnboundRhsKind
    {
        Value,
        VariableRef,
    };

    struct UnboundComparison
    {
        Compare op = Compare::Eq;
        std::string key{};
        const YamlNode* op_node = nullptr;
        UnboundRhsKind rhs_kind = UnboundRhsKind::Value;
        const YamlNode* rhs_node = nullptr;
        std::size_t line = 0;
    };

    struct UnboundConditionEntry
    {
        std::string lhs_name{};
        const YamlNode* entry_node = nullptr;
        std::size_t line = 0;
        std::vector<UnboundComparison> comparisons{};
        const YamlNode* tolerance_node = nullptr;
        std::size_t tolerance_line = 0;
        const YamlNode* availability_node = nullptr;
        std::size_t availability_line = 0;
        const YamlNode* transition_node = nullptr;
        std::size_t transition_line = 0;
        bool has_near = false;
        std::vector<const YamlMapEntry*> key_entries{};
        std::vector<const YamlMapEntry*> variable_ref_entries{};
        std::vector<const YamlNode*> value_nodes{};
        bool valid = true;
    };

    UnboundConditionEntry parse_unbound_condition_entry(const YamlNode& entry_node, const std::string& lhs_name,
                                                        bool emit_errors, const ScenarioVariable* lhs_var = nullptr);
    bool parse_unbound_variable_ref_map(const YamlNode& map_node, Compare op, const std::string& lhs_name,
                                        const std::string& key, bool emit_errors, const ScenarioVariable* lhs_var,
                                        UnboundConditionEntry& entry, const YamlNode*& var_node_out);
    void walk_condition_param_nodes(const YamlNode& map_node,
                                    const std::function<void(const YamlMapEntry&)>& on_key_entry,
                                    const std::function<void(const YamlMapEntry&)>& on_variable_ref_entry,
                                    const std::function<void(const YamlNode&)>& on_value_node);
    void read_conditions(const YamlNode& node, ScenarioStep& step, StepReadState& state, const std::string& action,
                         std::vector<ScenarioCondition>* target = nullptr);
    void read_any_conditions(const YamlMapEntry& any_entry, const YamlNode& parent_node, ScenarioStep& step,
                             StepReadState& state, const std::string& action);
    bool read_condition_tolerance(const YamlNode& node, double& tolerance_out);
    std::optional<control::Availability> read_condition_availability(const YamlNode& node, const std::string& lhs_text);
    std::optional<Transition> read_condition_transition(const YamlNode& node, const std::string& lhs_text);
    bool check_ordered_numeric_variable(Compare op, const ScenarioVariable& var, const YamlNode* node, std::size_t line);
    bool read_rhs_variable(const YamlNode& var_node, Compare op, std::optional<std::size_t> lhs_variable,
                           const std::string& lhs_text, const std::string& what, const std::string& prefix,
                           StepReadState& state, std::optional<std::size_t>& rhs_out, std::string& rhs_text_out);

    std::string step_text(const ScenarioStep& step, const StepReadState& state) const;
    void check_same_time_order(const ScenarioStep& step, std::optional<std::int64_t> time, std::int64_t length);

    // --- CAN/J1939 codecs & expect_can (scenario_can.cpp, scenario_can_codecs.cpp) ---

    void load_codecs(const YamlNode* codecs_node);
    void walk_expect_can_ast(const YamlNode& node, const StepAstVisitor& visitor);
    void read_expect_can(const YamlNode& node, ScenarioStep& step);
    std::string expect_can_step_text(const ScenarioStep& step) const;
    bool check_can_network_name(const std::string& net, std::size_t line, const std::string& prefix);

    // --- inputs & shared cache ---
    const ScenarioCatalog& catalog_;
    const ScenarioContext& context_;
    ScenarioRead& out_;
    std::vector<config::Finding>& findings_;
    ReaderMode mode_ = ReaderMode::Bound;
    SharedReadCache owned_cache_{};
    SharedReadCache& cache_;
    std::string scenario_dir_prefix_{};

    // --- responsibility-scoped mutable state ---
    ScopeStack scopes_{};
    ParamConstraintTracker param_constraints_{};
    VariableBindings variables_{};
    StepTimelineState timeline_{};
    ActiveParallelContext parallel_{};
    InputFlowState input_flow_{};
    std::shared_ptr<can_codec::CodecRegistry> codec_registry_{};
    Scenario scenario_{};
};

} // namespace vehicle_sil::scenario::reader
