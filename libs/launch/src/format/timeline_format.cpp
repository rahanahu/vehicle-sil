// SPDX-License-Identifier: MIT
#include "vehicle_sil/launch/timeline_format.hpp"

#include "check_format.hpp"

#include "vehicle_sil/ecu/describe.hpp"
#include "vehicle_sil/ecu/describe_json.hpp"
#include "vehicle_sil/json/json_writer.hpp"
#include "vehicle_sil/scenario/scenario_result.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <algorithm>
#include <array>
#include <optional>
#include <string>
#include <string_view>

namespace vehicle_sil::launch {

namespace {

using vehicle_sil::json::JsonWriter;

constexpr double kNanosPerMilli = 1'000'000.0;

void write_ms(JsonWriter& w, std::string_view key, const std::optional<SimTime>& t)
{
    w.real(key, t ? std::optional<double>(static_cast<double>(to_ns(*t)) / kNanosPerMilli) : std::nullopt);
}

void write_value(JsonWriter& w, std::string_view key, const std::optional<control::Value>& value)
{
    if (!value)
    {
        w.null(key);
    }
    else if (const auto* b = std::get_if<bool>(&*value))
    {
        w.boolean(key, *b);
    }
    else if (const auto* i = std::get_if<std::int64_t>(&*value))
    {
        w.integer(key, *i);
    }
    else
    {
        w.real(key, std::get<double>(*value));
    }
}

void write_text_or_null(JsonWriter& w, std::string_view key, const std::string& text)
{
    if (text.empty())
    {
        w.null(key);
    }
    else
    {
        w.string(key, text);
    }
}

const control::VariableInfo* described(const scenario::ScenarioCatalog* catalog, const std::string& participant,
                                       const std::string& variable_name)
{
    if (catalog == nullptr)
    {
        return nullptr;
    }
    for (const scenario::CatalogParticipant& p : *catalog)
    {
        if (p.name == participant)
        {
            const auto it = std::find_if(p.variables.begin(), p.variables.end(),
                                         [&variable_name](const control::VariableInfo& info) { return info.name == variable_name; });
            return it == p.variables.end() ? nullptr : &*it;
        }
    }
    return nullptr;
}

const std::string& variable_text(const TimelineInput& input, std::size_t index)
{
    const std::size_t scenario_count = input.scenario != nullptr ? input.scenario->variables.size() : 0;
    if (index < scenario_count)
    {
        return input.scenario->variables[index].text;
    }
    return input.record->extra_variables()[index - scenario_count].text;
}

void write_variable_object(JsonWriter& w, const scenario::ScenarioCatalog* catalog, const std::string& text,
                           const std::string& participant, const std::string& name, control::ValueType type,
                           const std::vector<control::EnumItem>& items, SimDuration step, bool written, bool watched,
                           bool recorded)
{
    const control::VariableInfo* info = described(catalog, participant, name);
    w.begin_object();
    w.string("name", text);
    w.string("participant", participant);
    w.string("type", vehicle_sil::value_type_name(type));
    if (info != nullptr)
    {
        w.string("causality", vehicle_sil::causality_name(info->causality));
        w.string("unit", info->unit);
        w.real("min", info->min);
        w.real("max", info->max);
    }
    else
    {
        w.null("causality");
        w.string("unit", "");
        w.null("min");
        w.null("max");
    }
    w.begin_array("items");
    for (const control::EnumItem& item : items)
    {
        w.begin_object();
        w.string("name", item.name);
        w.integer("value", item.value);
        w.end_object();
    }
    w.end_array();
    w.real("ecu_step_ms", step > SimDuration::zero() ? std::optional<double>(static_cast<double>(step.count()) / kNanosPerMilli)
                                                     : std::nullopt);
    w.boolean("written", written);
    w.boolean("watched", watched);
    if (recorded)
    {
        w.boolean("recorded", true);
    }
    w.end_object();
}

void write_variables(JsonWriter& w, const TimelineInput& input)
{
    if (input.scenario == nullptr)
    {
        const scenario::TimelineRecord fromRecorded(input.recorded_variables);
        const scenario::TimelineRecord& uses = input.record != nullptr ? *input.record : fromRecorded;
        w.begin_array("variables");
        const auto& extras = uses.extra_variables();
        for (std::size_t k = 0; k < extras.size(); ++k)
        {
            const scenario::RecordedVariable& rv = extras[k];
            write_variable_object(w, input.catalog, rv.text, rv.participant, rv.name, rv.type, rv.items, rv.step,
                                  uses.is_written(k), uses.is_watched(k), uses.is_recorded(k));
        }
        w.end_array();
        return;
    }
    const scenario::Scenario& scenario = *input.scenario;
    // Without a record (the scenario never began): from the steps, as the record does.
    const scenario::TimelineRecord fromSteps(scenario, {}, input.recorded_variables);
    const scenario::TimelineRecord& uses = input.record != nullptr ? *input.record : fromSteps;
    w.begin_array("variables");
    for (std::size_t i = 0; i < scenario.variables.size(); ++i)
    {
        const scenario::ScenarioVariable& v = scenario.variables[i];
        const scenario::ScenarioParticipant& p = scenario.participants[v.participant];
        write_variable_object(w, input.catalog, v.text, p.name, v.name, v.type, v.items, p.step, uses.is_written(i),
                              uses.is_watched(i), uses.is_recorded(i));
    }
    const auto& extras = uses.extra_variables();
    for (std::size_t k = 0; k < extras.size(); ++k)
    {
        const std::size_t idx = scenario.variables.size() + k;
        const scenario::RecordedVariable& rv = extras[k];
        write_variable_object(w, input.catalog, rv.text, rv.participant, rv.name, rv.type, rv.items, rv.step,
                              uses.is_written(idx), uses.is_watched(idx), uses.is_recorded(idx));
    }
    w.end_array();
}

void write_compare_items(JsonWriter& w, const scenario::Scenario& scenario, const scenario::ScenarioCondition& condition)
{
    for (const scenario::ScenarioComparison& c : condition.all)
    {
        w.begin_object();
        w.string("op", scenario::compare_name(c.op));
        if (c.rhs_variable)
        {
            w.null("value");
            w.string("variable", scenario.variables[*c.rhs_variable].text);
        }
        else
        {
            write_value(w, "value", c.value);
        }
        if (c.op == scenario::Compare::Near)
        {
            w.real("tolerance", c.tolerance);
        }
        else
        {
            w.null("tolerance");
        }
        w.end_object();
    }
}

void write_watch(JsonWriter& w, const scenario::Scenario& scenario, const scenario::ScenarioStep& step, const scenario::ScenarioStepRun& run,
                 const std::optional<scenario::TimelineRecord::Watch>& watch)
{
    if (step.conditions.empty())
    {
        w.null("watch");
        return;
    }
    scenario::WatchMode mode = scenario::WatchMode::At;
    if (step.kind == scenario::StepKind::Ramp || step.kind == scenario::StepKind::Wave)
    {
        mode = scenario::WatchMode::During;
    }
    else if (step.within_ms)
    {
        mode = scenario::WatchMode::Once;
    }
    else if (step.hold_for_ms)
    {
        mode = scenario::WatchMode::Always;
    }
    w.begin_object("watch");
    w.string("mode", scenario::watch_mode_name(mode));
    if (step.condition_combinator == scenario::ConditionCombinator::Any)
    {
        w.string("combinator", scenario::condition_combinator_name(step.condition_combinator));
    }
    // The times of a step that has its time; a step the scenario did not get to has none.
    const bool timed = watch && run.start;
    write_ms(w, "from_ms", timed ? std::optional<SimTime>(watch->from) : std::nullopt);
    write_ms(w, "to_ms", timed ? watch->until : std::nullopt);
    w.begin_array("conditions");
    for (const scenario::ScenarioCondition& condition : step.conditions)
    {
        w.begin_object();
        w.string("variable", scenario.variables[condition.variable].text);
        w.begin_array("compare");
        write_compare_items(w, scenario, condition);
        w.end_array();
        if (condition.availability)
        {
            w.string("availability", scenario::availability_name(*condition.availability));
        }
        if (condition.transition)
        {
            w.string("transition", scenario::transition_name(*condition.transition));
        }
        w.end_object();
    }
    w.end_array();
    w.end_object();
}

void write_failure(JsonWriter& w, const scenario::Scenario& scenario, const scenario::ScenarioStep& step, const scenario::ScenarioStepRun& run,
                   const std::optional<scenario::TimelineFailure>& failure, const scenario::TimelineRecord* record)
{
    if (run.status != scenario::StepStatus::Failed)
    {
        w.null("failure");
        return;
    }
    w.begin_object("failure");
    write_ms(w, "at_ms", run.at);
    w.string("code", run.code);
    w.begin_array("conditions");
    if (failure)
    {
        const auto& conds = step.conditions.empty() ? step.if_conditions : step.conditions;
        for (const scenario::TimelineFailedCondition& c : failure->conditions)
        {
            const scenario::ScenarioCondition* cond = c.condition < conds.size() ? &conds[c.condition] : nullptr;
            w.begin_object();
            w.integer("condition", static_cast<std::int64_t>(c.condition));
            w.string("variable", cond != nullptr ? scenario.variables[cond->variable].text : std::string{});
            w.begin_array("expected");
            if (cond != nullptr)
            {
                write_compare_items(w, scenario, *cond);
            }
            w.end_array();
            write_value(w, "actual", c.value);
            write_ms(w, "sample_ms", c.sample);
            if (!c.compared.empty())
            {
                w.begin_array("compared");
                for (const scenario::TimelineComparedValue& rhs : c.compared)
                {
                    w.begin_object();
                    w.string("variable", scenario.variables[rhs.variable].text);
                    write_value(w, "value", rhs.value);
                    write_ms(w, "sample_ms", rhs.sample);
                    w.end_object();
                }
                w.end_array();
            }
            if (c.expected_availability)
            {
                w.string("expected_availability", scenario::availability_name(*c.expected_availability));
                if (c.actual_availability)
                {
                    w.string("actual_availability", scenario::availability_name(*c.actual_availability));
                }
                else
                {
                    w.null("actual_availability");
                }
                write_ms(w, "availability_ms", c.availability_ms);
                write_ms(w, "availability_since_ms", c.availability_since_ms);
                if (c.availability_reason)
                {
                    w.string("availability_reason", scenario::availability_reason_name(*c.availability_reason));
                }
                else
                {
                    w.null("availability_reason");
                }
            }
            if (c.expected_transition)
            {
                w.string("expected_transition", scenario::transition_name(*c.expected_transition));
                write_value(w, "previous", c.previous);
                write_ms(w, "previous_sample_ms", c.previous_sample);
                if (c.transition_reason)
                {
                    w.string("transition_reason", scenario::transition_reason_name(*c.transition_reason));
                }
                else
                {
                    w.null("transition_reason");
                }
            }
            w.end_object();
        }
    }
    else if (run.failure)
    {
        const auto& conds = step.conditions.empty() ? step.if_conditions : step.conditions;
        for (std::size_t idx = 0; idx < run.failure->conditions.size(); ++idx)
        {
            const scenario::StepFailedCondition& c = run.failure->conditions[idx];
            std::size_t cond_idx = idx;
            if (c.condition)
            {
                cond_idx = *c.condition;
            }
            else
            {
                for (std::size_t k = 0; k < conds.size(); ++k)
                {
                    if (scenario.variables[conds[k].variable].text == c.variable)
                    {
                        cond_idx = k;
                        break;
                    }
                }
            }
            w.begin_object();
            w.integer("condition", static_cast<std::int64_t>(cond_idx));
            w.string("variable", c.variable);
            w.begin_array("expected");
            for (const scenario::StepExpectedComparison& exp : c.expected)
            {
                w.begin_object();
                w.string("op", scenario::compare_name(exp.op));
                if (!exp.variable.empty())
                {
                    w.null("value");
                    w.string("variable", exp.variable);
                }
                else
                {
                    write_value(w, "value", exp.value);
                }
                if (exp.op == scenario::Compare::Near)
                {
                    w.real("tolerance", exp.tolerance);
                }
                else
                {
                    w.null("tolerance");
                }
                w.end_object();
            }
            w.end_array();
            write_value(w, "actual", c.actual);
            write_ms(w, "sample_ms", c.sample);
            if (!c.compared.empty())
            {
                w.begin_array("compared");
                for (const scenario::StepComparedValue& rhs : c.compared)
                {
                    w.begin_object();
                    w.string("variable", rhs.variable);
                    write_value(w, "value", rhs.value);
                    write_ms(w, "sample_ms", rhs.sample);
                    w.end_object();
                }
                w.end_array();
            }
            if (c.expected_availability)
            {
                w.string("expected_availability", scenario::availability_name(*c.expected_availability));
                if (c.actual_availability)
                {
                    w.string("actual_availability", scenario::availability_name(*c.actual_availability));
                }
                else
                {
                    w.null("actual_availability");
                }
                write_ms(w, "availability_ms", c.availability_ms);
                write_ms(w, "availability_since_ms", c.availability_since_ms);
                if (c.availability_reason)
                {
                    w.string("availability_reason", scenario::availability_reason_name(*c.availability_reason));
                }
                else
                {
                    w.null("availability_reason");
                }
            }
            if (c.expected_transition)
            {
                w.string("expected_transition", scenario::transition_name(*c.expected_transition));
                write_value(w, "previous", c.previous);
                write_ms(w, "previous_sample_ms", c.previous_sample);
                if (c.transition_reason)
                {
                    w.string("transition_reason", scenario::transition_reason_name(*c.transition_reason));
                }
                else
                {
                    w.null("transition_reason");
                }
            }
            w.end_object();
        }
    }
    w.end_array();
    // Every write of the request that failed, in the order sent, and which of them is the
    // reason (an index, as "condition" and "point" are; null if that is not known).
    w.begin_array("writes");
    if (failure)
    {
        for (const scenario::TimelineFailedWrite& write : failure->writes)
        {
            w.begin_object();
            w.string("variable", scenario.variables[write.variable].text);
            write_ms(w, "at_ms", write.at);
            write_value(w, "value", write.value);
            // Which point of the variable's written series it is; null if it has none (nothing
            // was sent).
            const auto point = record != nullptr && write.sent ? record->point_of(write.variable, *write.sent) : std::nullopt;
            if (point)
            {
                w.integer("point", static_cast<std::int64_t>(*point));
            }
            else
            {
                w.null("point");
            }
            if (write.applied)
            {
                w.boolean("applied", *write.applied);
            }
            else
            {
                w.null("applied");
            }
            write_text_or_null(w, "reason", write.reason);
            if (write.expected_apply_at)
            {
                write_ms(w, "expected_apply_ms", write.expected_apply_at);
                write_ms(w, "actual_apply_ms", write.actual_apply_at);
            }
            w.end_object();
        }
    }
    else if (run.failure)
    {
        for (const scenario::StepFailedWrite& write : run.failure->writes)
        {
            w.begin_object();
            w.string("variable", write.variable);
            write_ms(w, "at_ms", write.at);
            write_value(w, "value", write.value);
            w.null("point");
            if (write.applied)
            {
                w.boolean("applied", *write.applied);
            }
            else
            {
                w.null("applied");
            }
            write_text_or_null(w, "reason", write.reason);
            if (write.expected_apply_at)
            {
                write_ms(w, "expected_apply_ms", write.expected_apply_at);
                write_ms(w, "actual_apply_ms", write.actual_apply_at);
            }
            w.end_object();
        }
    }
    w.end_array();
    if (failure && failure->write)
    {
        w.integer("write", static_cast<std::int64_t>(*failure->write));
    }
    else
    {
        w.null("write");
    }
    w.end_object();
}

void write_series(JsonWriter& w, const TimelineInput& input)
{
    w.begin_array("series");
    if (input.record != nullptr)
    {
        for (const scenario::TimelineRecord::Series& series : input.record->series())
        {
            w.begin_object();
            w.string("variable", variable_text(input, series.variable));
            w.string("source", series.sampled ? "sampled" : "written");
            w.string("encoding", series.sampled ? "changes" : "all");
            // Every key in every series: what does not apply to this one is null.
            w.begin_array_on_one_line("columns");
            w.string({}, "at_ms");
            w.string({}, "value");
            if (series.dithered)
            {
                // A dither was on the input: every point with what it was made of.
                w.string({}, "base");
            }
            w.end_array();
            if (series.sampled)
            {
                w.integer("samples", static_cast<std::int64_t>(series.sample_count));
                write_ms(w, "first_ms", series.first_sample);
                write_ms(w, "last_ms", series.last_sample);
                w.null("not_applied_from");
            }
            else
            {
                w.null("samples");
                w.null("first_ms");
                w.null("last_ms");
                // Sent and not known to be applied: the first write of the failed request that
                // was not applied (or has no result) and what was sent after it, and what was
                // written for an ECU step after the step at which the scenario was over (no ECU
                // got to that step).
                const SimDuration ecu_step =
                    input.scenario != nullptr && series.variable < input.scenario->variables.size()
                        ? input.scenario->participants[input.scenario->variables[series.variable].participant].step
                        : SimDuration::zero();
                const auto applied_at = [ecu_step](SimTime at) {
                    if (ecu_step <= SimDuration::zero())
                    {
                        return at;
                    }
                    const std::int64_t rem = to_ns(at) % ecu_step.count();
                    return at + SimDuration(rem == 0 ? 0 : ecu_step.count() - rem);
                };
                const auto it = std::find_if(series.written.begin(), series.written.end(), [&](const scenario::TimelineRecord::Written& p) {
                    return p.refused || (input.run != nullptr && input.run->over_at && p.due.value_or(applied_at(p.at)) > *input.run->over_at);
                });
                if (it != series.written.end())
                {
                    w.integer("not_applied_from", it - series.written.begin());
                }
                else
                {
                    w.null("not_applied_from");
                }
            }
            w.begin_array("points");
            for (const scenario::TimelineRecord::Written& point : series.written)
            {
                w.begin_array_on_one_line({});
                write_ms(w, {}, point.at);
                write_value(w, {}, point.value);
                if (series.dithered)
                {
                    w.real({}, point.base);
                }
                w.end_array();
            }
            for (const scenario::TimelineRecord::Sampled& point : series.samples)
            {
                if (!point.repeats)
                {
                    w.begin_array_on_one_line({});
                    write_ms(w, {}, point.first);
                    write_value(w, {}, point.value);
                    w.end_array();
                }
            }
            w.end_array();
            if (series.sampled && series.availability_watched)
            {
                w.begin_array("availability");
                for (const scenario::TimelineRecord::AvailabilityPoint& pt : series.availability)
                {
                    w.begin_object();
                    write_ms(w, "at_ms", pt.at);
                    if (pt.state)
                    {
                        w.string("state", scenario::availability_name(*pt.state));
                    }
                    else
                    {
                        w.null("state");
                    }
                    w.end_object();
                }
                w.end_array();
            }
            if (!series.gaps.empty())
            {
                w.begin_array("gaps");
                for (const scenario::SeriesGap& gap : series.gaps)
                {
                    w.begin_object();
                    write_ms(w, "after_ms", gap.after);
                    write_ms(w, "before_ms", gap.before);
                    w.string("kind", gap.kind);
                    w.unsigned_integer("from_generation", gap.from_generation);
                    if (gap.to_generation)
                    {
                        w.unsigned_integer("to_generation", *gap.to_generation);
                    }
                    else
                    {
                        w.null("to_generation");
                    }
                    w.end_object();
                }
                w.end_array();
            }
            w.end_object();
        }
    }
    w.end_array();
}

/// A dither as a line: what "inputs" declares (no step) or a dither step put, from the first
/// write that carried it. It has no end in the text and no base.
void write_dither_line(JsonWriter& w, const scenario::Scenario& scenario, const scenario::TimelineRecord::Line& line)
{
    const bool declared = line.step == scenario::TimelineRecord::kNoStep;
    const scenario::ScenarioOverlay& overlay = declared ? scenario.inputs[line.part] : scenario.steps[line.step].overlays[line.part];
    w.begin_object();
    w.string("variable", scenario.variables[line.variable].text);
    w.string("kind", "dither");
    if (!overlay.file.empty())
    {
        w.string("file", overlay.file);
    }
    w.integer("line", static_cast<std::int64_t>(overlay.line));
    if (declared)
    {
        w.null("step");
    }
    else
    {
        w.integer("step", static_cast<std::int64_t>(line.step + 1));
    }
    write_ms(w, "from_ms", line.from);
    w.null("to_ms");
    w.null("base");
    w.null("base_source");
    if (overlay.shape != nullptr)
    {
        w.begin_object("shape");
        w.string("type", overlay.described.type);
        for (const auto& [key, value] : overlay.described.values)
        {
            detail::write_shape_value(w, key, value);
        }
        w.end_object();
    }
    else
    {
        w.null("shape");
    }
    w.string("text", overlay.text);
    w.end_object();
}

/// The lines of the inputs: what each step put on the line of a variable it writes.
void write_lines(JsonWriter& w, const TimelineInput& input)
{
    w.begin_array("lines");
    if (input.scenario != nullptr && input.record != nullptr)
    {
        const scenario::Scenario& scenario = *input.scenario;
        for (const scenario::TimelineRecord::Line& line : input.record->lines())
        {
            if (line.dither)
            {
                write_dither_line(w, scenario, line);
                continue;
            }
            const scenario::ScenarioStep& step = scenario.steps[line.step];
            const scenario::ScenarioMotion* motion = step.kind == scenario::StepKind::Set ? nullptr : &step.motions[line.part];
            w.begin_object();
            w.string("variable", scenario.variables[line.variable].text);
            w.string("kind", scenario::step_kind_name(step.kind));
            if (!step.file.empty())
            {
                w.string("file", step.file);
            }
            w.integer("line", static_cast<std::int64_t>(step.line));
            w.integer("step", static_cast<std::int64_t>(line.step + 1));
            write_ms(w, "from_ms", line.from);
            write_ms(w, "to_ms", motion != nullptr ? line.from + std::chrono::milliseconds(motion->length_ms) : line.from);
            write_value(w, "base", line.base);
            write_text_or_null(w, "base_source", line.base_source != nullptr ? line.base_source : "");
            if (motion != nullptr)
            {
                w.begin_object("shape");
                w.string("type", motion->described.type);
                for (const auto& [key, value] : motion->described.values)
                {
                    detail::write_shape_value(w, key, value);
                }
                w.end_object();
            }
            else
            {
                w.null("shape");
            }
            w.string("text", motion != nullptr ? motion->text : step.writes[line.part].text);
            w.end_object();
        }
    }
    w.end_array();
}

/// Of a step: where its lines are in "lines".
void write_step_lines(JsonWriter& w, const TimelineInput& input, std::size_t step)
{
    w.begin_array_on_one_line("lines");
    if (input.record != nullptr)
    {
        const auto& all = input.record->lines();
        for (std::size_t i = 0; i < all.size(); ++i)
        {
            if (all[i].step == step)
            {
                w.integer({}, static_cast<std::int64_t>(i));
            }
        }
    }
    w.end_array();
}

const char* event_level_name(control::EventLevel level)
{
    switch (level)
    {
    case control::EventLevel::Info: return "info";
    case control::EventLevel::Warning: return "warning";
    case control::EventLevel::Error: return "error";
    }
    return "info";
}

void write_events(JsonWriter& w, const TimelineInput& input)
{
    w.begin_array("events");
    if (input.record != nullptr)
    {
        for (const scenario::TimelineRecord::Event& ev : input.record->events())
        {
            w.begin_object();
            write_ms(w, "at_ms", ev.at);
            w.string("participant", ev.participant);
            w.string("level", event_level_name(ev.level));
            w.string("text", ev.text);
            w.end_object();
        }
    }
    w.end_array();
}

std::string format_hex(const std::array<std::uint8_t, 64>& data, std::uint8_t length)
{
    static constexpr char kHex[] = "0123456789ABCDEF";
    const std::size_t n = std::min<std::size_t>(length, data.size());
    std::string out;
    out.reserve(n * 2);
    for (std::size_t i = 0; i < n; ++i)
    {
        out.push_back(kHex[(data[i] >> 4) & 0x0Fu]);
        out.push_back(kHex[data[i] & 0x0Fu]);
    }
    return out;
}

void write_can_frames(JsonWriter& w, const TimelineInput& input)
{
    w.begin_array("can_frames");
    if (input.record != nullptr)
    {
        for (const scenario::TimelineRecord::CanFrame& frame : input.record->can_frames())
        {
            w.begin_object();
            write_ms(w, "at_ms", frame.at);
            w.string("network", frame.network);
            w.integer("id", static_cast<std::int64_t>(frame.id));
            w.boolean("extended", frame.extended);
            w.integer("dlc", static_cast<std::int64_t>(frame.dlc));
            w.string("data", format_hex(frame.data, frame.data_len));
            if (frame.rtr)
            {
                w.boolean("rtr", true);
            }
            if (frame.fd)
            {
                w.boolean("fd", true);
            }
            w.end_object();
        }
    }
    w.end_array();
}

void write_faults(JsonWriter& w, const std::vector<runner::FaultRun>& faults)
{
    w.begin_array("faults");
    for (const runner::FaultRun& f : faults)
    {
        w.begin_object();
        w.unsigned_integer("index", f.index);
        w.string("placement", f.placement);
        w.string("network", f.network);
        w.string("network_kind", to_string(f.network_kind));
        w.string("participant", f.participant);
        if (f.controller && !f.controller->empty())
        {
            w.string("controller", *f.controller);
        }
        w.string("direction", config::to_string(f.direction));
        w.integer("requested_start_ms", f.requested_start_ms);
        if (f.requested_end_ms)
        {
            w.integer("requested_end_ms", *f.requested_end_ms);
        }
        else
        {
            w.null("requested_end_ms");
        }
        w.real("effective_start_ms", f.effective_start_ms);
        w.real("effective_end_ms", f.effective_end_ms);
        w.string("end_reason", runner::fault_end_reason_name(f.end_reason));
        w.begin_object("drop_counts");
        w.unsigned_integer("tx_canceled", f.drop_counts.tx_canceled.value_or(0));
        w.unsigned_integer("rx_suppressed", f.drop_counts.rx_suppressed.value_or(0));
        if (!f.drop_counts.measured())
        {
            w.boolean("measured", false);
        }
        else if (f.placement == "ecu_gate" && *f.drop_counts.tx_canceled == 0 && *f.drop_counts.rx_suppressed == 0)
        {
            w.boolean("measured", true);
        }
        w.end_object();
        w.unsigned_integer("matched_controllers", f.matched_controllers);
        w.end_object();
    }
    w.end_array();
}

struct ParsedGateVariable
{
    std::string participant;
    std::string network;
    config::CanFaultDirection direction = config::CanFaultDirection::Both;
    SimDuration ecu_step{};
};

double to_ms_double(SimTime t)
{
    const std::int64_t ns = to_ns(t);
    return ns <= 0 ? 0.0 : static_cast<double>(ns) / kNanosPerMilli;
}

std::int64_t to_ms_i64(SimTime t)
{
    const std::int64_t ns = to_ns(t);
    return ns <= 0 ? 0 : ns / 1'000'000LL;
}

SimTime applied_step_time(SimTime at, SimDuration ecu_step)
{
    if (ecu_step <= SimDuration::zero())
    {
        return at;
    }
    const std::int64_t ns = to_ns(at);
    const std::int64_t step_ns = ecu_step.count();
    const std::int64_t rem = ns % step_ns;
    if (rem == 0)
    {
        return at;
    }
    return at + SimDuration(rem > 0 ? step_ns - rem : -rem);
}

std::optional<std::string> resolve_executable_variable_name(const config::CheckReport* check,
                                                            std::string_view participant,
                                                            std::string_view seen_name)
{
    if (check != nullptr && check->config.has_value())
    {
        const auto& participants = check->config->participants;
        for (std::size_t i = 0; i < participants.size(); ++i)
        {
            if (participants[i].name != participant)
            {
                continue;
            }
            if (i < check->participants.size() && check->participants[i].ecu.has_value() &&
                check->participants[i].ecu->variables_reported)
            {
                const control::MappedSchema mapped = config::seen_variables(participants[i], *check->participants[i].ecu);
                const auto& schema = mapped.schema();
                const auto& sources = mapped.sources();
                for (std::size_t j = 0; j < schema.size(); ++j)
                {
                    if (schema[j].name == seen_name)
                    {
                        if (j < sources.size() && !sources[j].empty())
                        {
                            return sources[j];
                        }
                        return schema[j].name;
                    }
                }
                return std::nullopt;
            }
            for (const control::VariableMapping& m : participants[i].variables)
            {
                if (m.name == seen_name)
                {
                    if (m.absent)
                    {
                        return std::nullopt;
                    }
                    return m.from;
                }
            }
            for (const control::VariableMapping& m : participants[i].variables)
            {
                if (!m.absent && m.from == seen_name && m.name != seen_name)
                {
                    return std::nullopt;
                }
            }
            return std::string(seen_name);
        }
    }
    return std::string(seen_name);
}

std::optional<ParsedGateVariable> parse_ecu_gate_variable(const TimelineInput& input, std::size_t variable_index)
{
    std::string_view participant;
    std::string_view name;
    SimDuration ecu_step{};

    const std::size_t scenario_count = input.scenario != nullptr ? input.scenario->variables.size() : 0;
    if (variable_index < scenario_count)
    {
        const scenario::ScenarioVariable& v = input.scenario->variables[variable_index];
        if (v.participant >= input.scenario->participants.size())
        {
            return std::nullopt;
        }
        participant = input.scenario->participants[v.participant].name;
        name = v.name;
        ecu_step = input.scenario->participants[v.participant].step;
    }
    else if (input.record != nullptr)
    {
        const std::size_t extra_index = variable_index - scenario_count;
        const auto& extras = input.record->extra_variables();
        if (extra_index >= extras.size())
        {
            return std::nullopt;
        }
        participant = extras[extra_index].participant;
        name = extras[extra_index].name;
        ecu_step = extras[extra_index].step;
    }
    else
    {
        return std::nullopt;
    }

    if (participant.empty())
    {
        return std::nullopt;
    }
    const std::optional<std::string> resolved_name = resolve_executable_variable_name(input.check, participant, name);
    if (!resolved_name)
    {
        return std::nullopt;
    }
    const std::string_view actual_name = *resolved_name;
    constexpr std::string_view kPrefix = "ecu.bus.";
    if (!actual_name.starts_with(kPrefix))
    {
        return std::nullopt;
    }
    const std::string_view rest = actual_name.substr(kPrefix.size());

    config::CanFaultDirection dir = config::CanFaultDirection::Both;
    std::string_view suffix;
    if (rest.ends_with(".connected"))
    {
        dir = config::CanFaultDirection::Both;
        suffix = ".connected";
    }
    else if (rest.ends_with(".tx"))
    {
        dir = config::CanFaultDirection::Tx;
        suffix = ".tx";
    }
    else if (rest.ends_with(".rx"))
    {
        dir = config::CanFaultDirection::Rx;
        suffix = ".rx";
    }
    else
    {
        return std::nullopt;
    }

    const std::string_view net = rest.substr(0, rest.size() - suffix.size());
    if (net.empty())
    {
        return std::nullopt;
    }

    ParsedGateVariable out;
    out.participant = std::string(participant);
    out.network = std::string(net);
    out.direction = dir;
    out.ecu_step = ecu_step;
    return out;
}

std::string resolve_simulation_network_name(const config::CheckReport* check, std::string_view participant,
                                            std::string_view executable_network)
{
    if (check != nullptr && check->config.has_value())
    {
        const auto& participants = check->config->participants;
        const std::size_t n = std::min(participants.size(), check->participants.size());
        for (std::size_t i = 0; i < n; ++i)
        {
            if (participants[i].name == participant)
            {
                if (check->participants[i].ecu.has_value())
                {
                    for (const config::SeenNetwork& sn : config::seen_networks(participants[i], *check->participants[i].ecu))
                    {
                        if (sn.executable_name == executable_network)
                        {
                            return sn.network.name;
                        }
                    }
                }
                break;
            }
        }
    }
    return std::string(executable_network);
}

NetworkKind resolve_network_kind(const config::CheckReport* check, std::string_view participant,
                                 std::string_view executable_network, std::string_view resolved_network)
{
    if (check != nullptr && check->config.has_value())
    {
        for (const config::NetworkConfig& net : check->config->networks)
        {
            if (net.valid && net.name == resolved_network)
            {
                return net.kind;
            }
        }
        const auto& participants = check->config->participants;
        const std::size_t n = std::min(participants.size(), check->participants.size());
        for (std::size_t i = 0; i < n; ++i)
        {
            if (participants[i].name == participant)
            {
                if (check->participants[i].ecu.has_value())
                {
                    for (const config::SeenNetwork& sn : config::seen_networks(participants[i], *check->participants[i].ecu))
                    {
                        if (sn.executable_name == executable_network || sn.network.name == resolved_network)
                        {
                            return sn.network.kind();
                        }
                    }
                }
                break;
            }
        }
    }
    return NetworkKind::Can;
}

void extract_gate_faults_from_series(const TimelineInput& input, const scenario::TimelineRecord::Series& series,
                                     const ParsedGateVariable& gate, const std::string& resolved_network,
                                     NetworkKind resolved_kind, std::vector<runner::FaultRun>& out)
{
    struct GateTransition
    {
        SimTime requested_at{};
        SimTime effective_at{};
        bool value = true;
    };

    std::vector<GateTransition> transitions;
    if (!series.sampled)
    {
        const auto not_applied_it = std::find_if(
            series.written.begin(), series.written.end(), [&](const scenario::TimelineRecord::Written& p) {
                if (p.refused)
                {
                    return true;
                }
                const SimTime applied = p.due.value_or(applied_step_time(p.at, gate.ecu_step));
                if (input.run != nullptr && input.run->over_at)
                {
                    return applied > *input.run->over_at;
                }
                return !input.record->recorded_to() || applied > *input.record->recorded_to();
            });
        const std::size_t applied_count = static_cast<std::size_t>(not_applied_it - series.written.begin());
        transitions.reserve(applied_count);
        for (std::size_t i = 0; i < applied_count; ++i)
        {
            const scenario::TimelineRecord::Written& p = series.written[i];
            const auto* b = std::get_if<bool>(&p.value);
            if (b == nullptr)
            {
                continue;
            }
            const SimTime eff = p.due.value_or(applied_step_time(p.at, gate.ecu_step));
            if (!transitions.empty() && transitions.back().effective_at == eff)
            {
                transitions.back().requested_at = p.at;
                transitions.back().value = *b;
            }
            else
            {
                transitions.push_back(GateTransition{p.at, eff, *b});
            }
        }
    }
    else
    {
        transitions.reserve(series.samples.size());
        for (const scenario::TimelineRecord::Sampled& p : series.samples)
        {
            if (p.repeats)
            {
                continue;
            }
            const auto* b = std::get_if<bool>(&p.value);
            if (b == nullptr)
            {
                continue;
            }
            if (!transitions.empty() && transitions.back().effective_at == p.first)
            {
                transitions.back().requested_at = p.first;
                transitions.back().value = *b;
            }
            else
            {
                transitions.push_back(GateTransition{p.first, p.first, *b});
            }
        }
    }

    for (const scenario::SeriesGap& gap : series.gaps)
    {
        if (gap.kind == "ecu_stopped")
        {
            const SimTime end = gap.after;
            transitions.push_back(GateTransition{end, end, true});
        }
    }
    if (!series.gaps.empty())
    {
        std::stable_sort(transitions.begin(), transitions.end(),
                         [](const GateTransition& a, const GateTransition& b) {
                             return a.effective_at < b.effective_at;
                         });
    }

    bool active = false;
    SimTime start_req{};
    SimTime start_eff{};

    for (const GateTransition& tr : transitions)
    {
        if (!active && !tr.value)
        {
            active = true;
            start_req = tr.requested_at;
            start_eff = tr.effective_at;
        }
        else if (active && tr.value)
        {
            active = false;
            runner::FaultRun f;
            f.placement = "ecu_gate";
            f.network = resolved_network;
            f.network_kind = resolved_kind;
            f.participant = gate.participant;
            f.direction = gate.direction;
            f.requested_start_ms = to_ms_i64(start_req);
            f.requested_end_ms = to_ms_i64(tr.requested_at);
            f.effective_start_ms = to_ms_double(start_eff);
            f.effective_end_ms = std::max(*f.effective_start_ms, to_ms_double(tr.effective_at));
            f.end_reason = runner::FaultEndReason::Cleared;
            f.drop_counts = {std::nullopt, std::nullopt};
            f.matched_controllers = 1;
            out.push_back(std::move(f));
        }
    }

    if (active)
    {
        runner::FaultRun f;
        f.placement = "ecu_gate";
        f.network = resolved_network;
        f.network_kind = resolved_kind;
        f.participant = gate.participant;
        f.direction = gate.direction;
        f.requested_start_ms = to_ms_i64(start_req);
        f.requested_end_ms = std::nullopt;
        f.effective_start_ms = to_ms_double(start_eff);
        double end_ms = *f.effective_start_ms;
        if (input.record->recorded_to().has_value())
        {
            end_ms = std::max(end_ms, to_ms_double(*input.record->recorded_to()));
        }
        else if (series.sampled && series.last_sample.has_value())
        {
            end_ms = std::max(end_ms, to_ms_double(*series.last_sample));
        }
        f.effective_end_ms = end_ms;
        f.end_reason = input.run_aborted ? runner::FaultEndReason::Aborted : runner::FaultEndReason::RunEnded;
        f.drop_counts = {std::nullopt, std::nullopt};
        f.matched_controllers = 1;
        out.push_back(std::move(f));
    }
}

void write_limits(JsonWriter& w, const TimelineInput& input, bool include_events, bool include_can,
                  bool include_availability)
{
    const scenario::TimelineLimits limits = input.record != nullptr ? input.record->limits() : scenario::TimelineLimits{};
    w.begin_object("limits");
    w.integer("points_per_series", static_cast<std::int64_t>(limits.points_per_series));
    w.integer("points_total", static_cast<std::int64_t>(limits.points_total));
    w.begin_array("dropped");
    if (input.record != nullptr)
    {
        for (const scenario::TimelineRecord::Series& series : input.record->series())
        {
            if (series.dropped > 0)
            {
                w.begin_object();
                w.string("variable", variable_text(input, series.variable));
                w.string("source", series.sampled ? "sampled" : "written");
                w.integer("dropped", static_cast<std::int64_t>(series.dropped));
                write_ms(w, "dropped_from_ms", series.dropped_from);
                write_ms(w, "dropped_before_ms", series.dropped_before);
                w.end_object();
            }
        }
    }
    w.end_array();
    if (include_availability)
    {
        w.integer("availability_per_series", static_cast<std::int64_t>(limits.availability_per_series));
        w.integer("availability_total", static_cast<std::int64_t>(limits.availability_total));
        w.begin_array("availability_dropped");
        if (input.record != nullptr)
        {
            for (const scenario::TimelineRecord::Series& series : input.record->series())
            {
                if (series.availability_dropped > 0)
                {
                    w.begin_object();
                    w.string("variable", variable_text(input, series.variable));
                    w.integer("dropped", static_cast<std::int64_t>(series.availability_dropped));
                    write_ms(w, "dropped_from_ms", series.availability_dropped_from);
                    write_ms(w, "dropped_before_ms", series.availability_dropped_before);
                    w.end_object();
                }
            }
        }
        w.end_array();
    }
    if (include_events)
    {
        w.integer("events_per_participant", static_cast<std::int64_t>(limits.events_per_participant));
        w.integer("events_total", static_cast<std::int64_t>(limits.events_total));
        w.begin_array("events_dropped");
        if (input.record != nullptr)
        {
            for (const scenario::TimelineRecord::EventDrop& drop : input.record->events_dropped())
            {
                w.begin_object();
                w.string("participant", drop.participant);
                w.integer("dropped", static_cast<std::int64_t>(drop.dropped));
                write_ms(w, "dropped_from_ms", drop.dropped_from);
                write_ms(w, "dropped_before_ms", drop.dropped_before);
                w.integer("agent_dropped", static_cast<std::int64_t>(drop.agent_dropped));
                w.end_object();
            }
        }
        w.end_array();
    }
    if (include_can)
    {
        w.integer("can_frames_per_network", static_cast<std::int64_t>(limits.can_frames_per_network));
        w.integer("can_frames_total", static_cast<std::int64_t>(limits.can_frames_total));
        w.begin_array("can_dropped");
        if (input.record != nullptr)
        {
            for (const scenario::TimelineRecord::CanDrop& drop : input.record->can_dropped())
            {
                w.begin_object();
                w.string("network", drop.network);
                w.integer("dropped", static_cast<std::int64_t>(drop.dropped));
                write_ms(w, "dropped_from_ms", drop.dropped_from);
                write_ms(w, "dropped_before_ms", drop.dropped_before);
                w.integer("untimed_dropped", static_cast<std::int64_t>(drop.untimed_dropped));
                w.end_object();
            }
        }
        w.end_array();
    }
    w.end_object();
}

} // namespace

bool timeline_takes_finding(const std::string& code, bool& code_only)
{
    // Not "behind-real-time": how well the run kept its pace changes nothing of what the
    // scenario wrote and saw in virtual time, and the file must not differ for it.
    code_only = code == "control-link-late-values";
    return code_only || code.rfind("scenario-", 0) == 0 || code.rfind("fault-", 0) == 0;
}

std::vector<runner::FaultRun> synthesize_ecu_gate_faults(const TimelineInput& input)
{
    std::vector<runner::FaultRun> out;
    if (input.record == nullptr)
    {
        return out;
    }

    // Track variables that have at least one written point so a variable that is both written
    // and watched/recorded does not emit duplicate fault intervals.
    std::vector<bool> has_written_points(input.record->variable_count(), false);
    for (const scenario::TimelineRecord::Series& series : input.record->series())
    {
        if (!series.sampled && !series.written.empty() && series.variable < has_written_points.size())
        {
            has_written_points[series.variable] = true;
        }
    }

    for (const scenario::TimelineRecord::Series& series : input.record->series())
    {
        if (series.sampled && series.variable < has_written_points.size() && has_written_points[series.variable])
        {
            continue;
        }
        const std::optional<ParsedGateVariable> gate = parse_ecu_gate_variable(input, series.variable);
        if (!gate)
        {
            continue;
        }
        const std::string resolved_network =
            resolve_simulation_network_name(input.check, gate->participant, gate->network);
        const NetworkKind resolved_kind =
            resolve_network_kind(input.check, gate->participant, gate->network, resolved_network);
        extract_gate_faults_from_series(input, series, *gate, resolved_network, resolved_kind, out);
    }

    std::stable_sort(out.begin(), out.end(), [](const runner::FaultRun& a, const runner::FaultRun& b) {
        const double ea = a.effective_start_ms.value_or(static_cast<double>(a.requested_start_ms));
        const double eb = b.effective_start_ms.value_or(static_cast<double>(b.requested_start_ms));
        if (ea != eb)
        {
            return ea < eb;
        }
        return a.requested_start_ms < b.requested_start_ms;
    });

    std::size_t next_index = input.faults.size();
    for (const runner::FaultRun& existing : input.faults)
    {
        next_index = std::max(next_index, existing.index + 1);
    }
    for (runner::FaultRun& f : out)
    {
        f.index = next_index++;
    }
    return out;
}

std::string format_timeline_json(const TimelineInput& input)
{
    JsonWriter w;
    w.begin_object();
    w.integer("vehicle_sil_timeline", kTimelineFormat);
    w.string("vehicle_sil", version());
    w.string("file", input.file);
    write_text_or_null(w, "variant", input.variant);
    detail::write_params_json(w, "params", input.params);
    w.integer("time_step_ms", input.time_step_ms);
    if (input.scenario != nullptr && input.run != nullptr)
    {
        const scenario::ScenarioRun& run = *input.run;
        w.begin_object("scenario");
        w.string("file", run.file);
        write_text_or_null(w, "name", run.name);
        if (!run.case_name.empty())
        {
            w.string("case", run.case_name);
        }
        w.string("status", scenario::scenario_status_name(run.status));
        write_ms(w, "over_at_ms", run.over_at);
        if (run.end_ms)
        {
            w.integer("end_ms", *run.end_ms);
        }
        else
        {
            w.null("end_ms");
        }
        if (run.status == scenario::ScenarioStatus::Failed && run.failed_at)
        {
            write_ms(w, "failed_at_ms", run.failed_at);
        }
        const bool has_failed_step = std::any_of(run.steps.begin(), run.steps.end(), [](const scenario::ScenarioStepRun& step) {
            return step.status == scenario::StepStatus::Failed;
        });
        if ((run.status == scenario::ScenarioStatus::Failed && !has_failed_step) ||
            (run.status == scenario::ScenarioStatus::Incomplete && !run.code.empty()))
        {
            if (!run.code.empty())
            {
                w.string("code", run.code);
            }
            if (!run.message.empty())
            {
                w.string("message", run.message);
            }
            if (!run.failed_file.empty())
            {
                w.string("failed_file", run.failed_file);
            }
            if (run.failed_line > 0)
            {
                w.integer("failed_line", static_cast<std::int64_t>(run.failed_line));
            }
            if (!run.failed_name.empty())
            {
                w.string("failed_name", run.failed_name);
            }
            detail::write_call_stack_json(w, "failed_call_stack", run.failed_call_stack);
        }
        if (!run.parallel_groups.empty())
        {
            w.begin_array("parallel_groups");
            for (const scenario::ScenarioParallelGroupRun& grp : run.parallel_groups)
            {
                w.begin_object();
                w.integer("group", static_cast<std::int64_t>(grp.group));
                if (!grp.name.empty())
                {
                    w.string("name", grp.name);
                }
                if (!grp.file.empty())
                {
                    w.string("file", grp.file);
                }
                w.integer("line", static_cast<std::int64_t>(grp.line));
                write_ms(w, "origin_ms", grp.origin);
                write_ms(w, "join_ms", grp.join);
                w.string("status", scenario::step_status_name(grp.status));
                detail::write_call_stack_json(w, "call_stack", grp.call_stack);
                w.end_object();
            }
            w.end_array();
        }
        w.end_object();
    }
    else
    {
        w.null("scenario");
    }
    write_ms(w, "recorded_to_ms", input.record != nullptr ? input.record->recorded_to() : std::nullopt);
    write_variables(w, input);
    w.begin_array("steps");
    if (input.scenario != nullptr && input.run != nullptr)
    {
        const scenario::Scenario& scenario = *input.scenario;
        const scenario::ScenarioRun& run = *input.run;
        for (std::size_t i = 0; i < run.steps.size() && i < scenario.steps.size(); ++i)
        {
            w.begin_object();
            detail::write_scenario_step_members(w, run.steps[i]);
            if (!run.parallel_groups.empty())
            {
                w.boolean("issued", run.steps[i].issued);
            }
            write_step_lines(w, input, i);
            write_watch(w, scenario, scenario.steps[i], run.steps[i],
                        input.record != nullptr ? input.record->watches()[i] : std::nullopt);
            write_failure(w, scenario, scenario.steps[i], run.steps[i],
                          input.record != nullptr ? input.record->failures()[i] : std::nullopt, input.record);
            w.end_object();
        }
    }
    w.end_array();
    const bool include_events = input.record_events || (input.record != nullptr && input.record->events_enabled());
    const bool include_can = input.record_can || (input.record != nullptr && input.record->can_enabled());
    const bool include_availability = (input.scenario != nullptr && input.scenario->uses_availability()) ||
                                      (input.record != nullptr && input.record->uses_availability());
    write_series(w, input);
    write_lines(w, input);
    if (include_events)
    {
        write_events(w, input);
    }
    if (include_can)
    {
        write_can_frames(w, input);
    }
    const std::vector<runner::FaultRun> synthesized_faults = synthesize_ecu_gate_faults(input);
    if (!input.faults.empty() || !synthesized_faults.empty())
    {
        if (synthesized_faults.empty())
        {
            write_faults(w, input.faults);
        }
        else if (input.faults.empty())
        {
            write_faults(w, synthesized_faults);
        }
        else
        {
            std::vector<runner::FaultRun> merged;
            merged.reserve(input.faults.size() + synthesized_faults.size());
            merged.insert(merged.end(), input.faults.begin(), input.faults.end());
            merged.insert(merged.end(), synthesized_faults.begin(), synthesized_faults.end());
            write_faults(w, merged);
        }
    }
    w.begin_array("findings");
    for (const config::Finding& finding : input.findings)
    {
        bool codeOnly = false;
        if (!timeline_takes_finding(finding.code, codeOnly))
        {
            continue;
        }
        w.begin_object();
        if (codeOnly)
        {
            // Its code and severity; the rest may differ from run to run, so it is null.
            w.string("severity", detail::severity_text(finding.severity));
            w.string("code", finding.code);
            for (const char* key : {"file", "line", "participant", "network", "message", "detail"})
            {
                w.null(key);
            }
        }
        else
        {
            detail::write_finding_members(w, input.file, finding);
        }
        w.end_object();
    }
    w.end_array();
    write_limits(w, input, include_events, include_can, include_availability);
    w.begin_object("recording");
    w.boolean("events", include_events);
    w.end_object();
    if (include_can && input.can_log != nullptr)
    {
        const can_log::CanSummaryResult summary = input.can_log->summary();
        const can_log::CanRetention& r = summary.retention;
        w.begin_object("can_log");
        w.integer("format", static_cast<std::int64_t>(can_log::kCanLogFormatVersion));
        w.unsigned_integer("max_bytes", r.max_bytes);
        w.unsigned_integer("total_frames", r.total_frames);
        w.unsigned_integer("retained_frames", r.retained_frames);
        w.unsigned_integer("dropped_frames", r.dropped_frames);
        w.unsigned_integer("untimed_dropped", r.untimed_dropped);
        w.unsigned_integer("oldest_seq", r.oldest_seq);
        w.unsigned_integer("latest_seq", r.latest_seq);
        w.real("oldest_ms", r.oldest_at_ns ? std::optional<double>(static_cast<double>(*r.oldest_at_ns) / kNanosPerMilli)
                                           : std::nullopt);
        w.real("latest_ms", r.latest_at_ns ? std::optional<double>(static_cast<double>(*r.latest_at_ns) / kNanosPerMilli)
                                           : std::nullopt);
        if (input.can_log_bytes)
        {
            w.unsigned_integer("bytes", *input.can_log_bytes);
        }
        if (input.can_log_sha256 && !input.can_log_sha256->empty())
        {
            w.string("sha256", *input.can_log_sha256);
        }
        w.end_object();
    }
    if (input.record != nullptr && !input.record->peer_generations().empty())
    {
        w.begin_array("peer_generations");
        for (const scenario::PeerGeneration& pg : input.record->peer_generations())
        {
            w.begin_object();
            w.string("participant", pg.participant);
            w.unsigned_integer("generation", pg.generation);
            write_ms(w, "first_step_ms", pg.first_step);
            w.string("first_step_origin", pg.first_step_origin);
            w.unsigned_integer("reconnects", pg.reconnects);
            w.end_object();
        }
        w.end_array();
    }
    w.end_object();
    return w.take() + "\n";
}

} // namespace vehicle_sil::launch
