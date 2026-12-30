// SPDX-License-Identifier: MIT
//
// Why a scenario's step failed: the members of ScenarioEngine (scenario_run.hpp) that say it, in
// the step's message (the conditions that were not met, with the values seen; which writes of a
// refused command the ECU applied all the same) and in the record (TimelineFailure: the failed
// conditions and writes of the timeline). The engine that runs the scenario and decides its
// steps is in scenario_run.cpp.
#include "vehicle_sil/scenario/scenario_run.hpp"

#include "scenario_failure.hpp"
#include "scenario_run_internal.hpp"

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <optional>
#include <string>
#include <vector>

namespace vehicle_sil::scenario {

namespace detail {

const char* target_status_text(control::TargetStatus status)
{
    switch (status)
    {
    case control::TargetStatus::Sent: return "it was not queued";
    case control::TargetStatus::Queued: return "it was queued, but no result came";
    case control::TargetStatus::Disconnected: return "the ECU's agent disconnected before a result came";
    case control::TargetStatus::Applied: return "applied";
    case control::TargetStatus::Late: return "it came too late for its step";
    case control::TargetStatus::Rejected: return "the ECU rejected it";
    case control::TargetStatus::Cancelled: return "the ECU ended before its time";
    case control::TargetStatus::Invalid: return "the ECU's agent refused it";
    case control::TargetStatus::Busy: return "the ECU's agent had too many commands waiting";
    case control::TargetStatus::Unknown: return "no result will come";
    }
    return "unknown";
}

StepFailure describe_failure(const Scenario& scenario, const ScenarioStep& step, const TimelineFailure& failure)
{
    StepFailure out;
    out.conditions.reserve(failure.conditions.size());
    const auto& conds = step.conditions.empty() ? step.if_conditions : step.conditions;
    for (const TimelineFailedCondition& fc : failure.conditions)
    {
        if (fc.condition >= conds.size())
        {
            continue;
        }
        const ScenarioCondition& cond = conds[fc.condition];
        StepFailedCondition item;
        item.variable = scenario.variables[cond.variable].text;
        item.expected.reserve(cond.all.size());
        for (const ScenarioComparison& comp : cond.all)
        {
            StepExpectedComparison exp;
            exp.op = comp.op;
            if (comp.rhs_variable)
            {
                exp.variable = scenario.variables[*comp.rhs_variable].text;
            }
            else
            {
                exp.value = comp.value;
            }
            if (comp.op == Compare::Near)
            {
                exp.tolerance = comp.tolerance;
            }
            item.expected.push_back(std::move(exp));
        }
        item.actual = fc.value;
        item.sample = fc.sample;
        item.compared.reserve(fc.compared.size());
        for (const TimelineComparedValue& rhs : fc.compared)
        {
            item.compared.push_back(StepComparedValue{scenario.variables[rhs.variable].text, rhs.value, rhs.sample});
        }
        item.expected_availability = fc.expected_availability;
        item.actual_availability = fc.actual_availability;
        item.availability_ms = fc.availability_ms;
        item.availability_since_ms = fc.availability_since_ms;
        item.availability_reason = fc.availability_reason;
        out.conditions.push_back(std::move(item));
    }
    out.writes.reserve(failure.writes.size());
    for (const TimelineFailedWrite& fw : failure.writes)
    {
        out.writes.push_back(StepFailedWrite{scenario.variables[fw.variable].text, fw.at, fw.value, fw.applied,
                                             fw.reason, fw.expected_apply_at, fw.actual_apply_at});
    }
    return out;
}

} // namespace detail

using detail::ms_text;

// --- the conditions that were not met ---

namespace {

template <class Var>
bool has_sample_since(const Var& var, const std::optional<SimTime>& since) noexcept
{
    return !var.disconnected_at && var.value.has_value() && (!since || (var.value_time && *var.value_time >= *since));
}

bool is_non_finite(const control::Value& val) noexcept
{
    const auto* d = std::get_if<double>(&val);
    return d != nullptr && !std::isfinite(*d);
}

std::optional<control::Value> finite_or_empty(const std::optional<control::Value>& val) noexcept
{
    if (!val || is_non_finite(*val))
    {
        return std::nullopt;
    }
    return val;
}

template <class Var>
bool step_seen_since(const Var& var, const std::optional<SimTime>& since) noexcept
{
    if (var.disconnected_at)
    {
        return false;
    }
    if (!since)
    {
        return true;
    }
    return (var.value_time && *var.value_time >= *since) || (var.availability_time && *var.availability_time >= *since);
}

struct AvailabilityEval
{
    bool has_requirement = false;
    bool ok = true;
    bool judged = true;
    std::optional<control::Availability> expected{};
    std::optional<control::Availability> actual{};
    std::optional<SimTime> availability_ms{};
    std::optional<SimTime> availability_since_ms{};
    std::optional<AvailabilityReason> reason{};
};

/// Evaluates the availability clause (and simultaneous observation for compound conditions).
template <class Var>
AvailabilityEval evaluate_availability(const ScenarioCondition& condition, const Var& lhs,
                                       const std::optional<SimTime>& since) noexcept
{
    AvailabilityEval ev;
    if (!condition.availability.has_value())
    {
        return ev;
    }
    ev.has_requirement = true;
    ev.expected = condition.availability;
    if (!lhs.availability_supported)
    {
        ev.ok = false;
        ev.judged = true;
        ev.reason = AvailabilityReason::NotReported;
        return ev;
    }
    if (lhs.disconnected_at)
    {
        ev.ok = false;
        ev.judged = true;
        ev.reason = AvailabilityReason::Disconnected;
        return ev;
    }
    if (since && !step_seen_since(lhs, since))
    {
        ev.ok = true;
        ev.judged = false;
        return ev;
    }
    if (!lhs.observed_availability)
    {
        ev.ok = false;
        ev.judged = true;
        ev.reason = AvailabilityReason::NoSampleYet;
        return ev;
    }
    ev.actual = lhs.observed_availability;
    ev.availability_ms = lhs.availability_time;
    ev.availability_since_ms = lhs.availability_since_time;
    if (*lhs.observed_availability != *condition.availability)
    {
        ev.ok = false;
        ev.judged = true;
        ev.reason = AvailabilityReason::Mismatch;
        return ev;
    }
    if (!condition.all.empty())
    {
        const bool simOk = lhs.value.has_value() && lhs.value_time && lhs.availability_since_time &&
                           *lhs.value_time >= *lhs.availability_since_time;
        // For non-beside watches, or beside watches once a window value sample arrived,
        // simultaneous observation must hold. In beside watches before any window value sample arrives,
        // defer to later samples or close(watch, U).
        if (!since || has_sample_since(lhs, since))
        {
            if (!simOk)
            {
                ev.ok = false;
                ev.judged = true;
                ev.reason = AvailabilityReason::NoValueSinceAvailability;
                return ev;
            }
        }
    }
    ev.ok = true;
    ev.judged = true;
    return ev;
}

template <class Vars>
std::vector<std::size_t> failed_rhs_variables(const ScenarioCondition& condition, const Vars& variables,
                                              const std::optional<SimTime>& since)
{
    const auto& lhs = variables[condition.variable];
    const bool hasLhs = has_sample_since(lhs, since);
    const bool lhsNonFinite = hasLhs && is_non_finite(*lhs.value);
    std::vector<std::size_t> out;
    for (const ScenarioComparison& c : condition.all)
    {
        if (!c.rhs_variable)
        {
            continue;
        }
        const auto& rhs = variables[*c.rhs_variable];
        const bool hasRhs = has_sample_since(rhs, since);
        bool failed = false;
        if (rhs.disconnected_at)
        {
            failed = true;
        }
        else if (!hasLhs)
        {
            failed = !since || lhs.disconnected_at || (hasRhs && is_non_finite(*rhs.value));
        }
        else if (lhsNonFinite)
        {
            failed = true;
        }
        else if (!since || hasRhs)
        {
            failed = !rhs.value || !holds(c.op, *lhs.value, *rhs.value, c.tolerance);
        }
        if (failed && std::find(out.begin(), out.end(), *c.rhs_variable) == out.end())
        {
            out.push_back(*c.rhs_variable);
        }
    }
    return out;
}

} // namespace

bool ScenarioEngine::is_participant_fresh_at(std::size_t participant, SimTime t) const noexcept
{
    if (scenario_.samples != ScenarioSamples::EveryStep || participant >= sampling_.size())
    {
        return true;
    }
    if (sampling_[participant].disconnected_at.has_value())
    {
        return false;
    }
    const auto first_ns = observed_first_step_ns(participant);
    if (!first_ns)
    {
        return false;
    }
    const std::int64_t period_ns = scenario_.participants[participant].step.count();
    if (period_ns <= 0)
    {
        return true;
    }
    const auto expected_ns = detail::step_at_or_before_ns(to_ns(t), *first_ns, period_ns);
    if (!expected_ns)
    {
        return true;
    }
    return sampling_[participant].last_grid_sample_time.has_value() &&
           to_ns(*sampling_[participant].last_grid_sample_time) == *expected_ns;
}

bool ScenarioEngine::is_participant_fresh_for_anomaly_at(std::size_t participant, SimTime t) const noexcept
{
    if (is_participant_fresh_at(participant, t))
    {
        return true;
    }
    return participant < sampling_.size() && !sampling_[participant].disconnected_at.has_value() &&
           sampling_[participant].last_sample_time == std::optional<SimTime>(t);
}

bool ScenarioEngine::is_condition_authoritatively_unmet_at(const ScenarioCondition& condition,
                                                           std::optional<SimTime> since, SimTime t) const noexcept
{
    bool judged = false;
    if (!is_unmet(condition, since, judged))
    {
        return false;
    }
    if (scenario_.samples != ScenarioSamples::EveryStep || condition.all.empty())
    {
        return true;
    }
    const Variable& lhs = variables_[condition.variable];
    const bool lhs_fresh = is_participant_fresh_for_anomaly_at(scenario_.variables[condition.variable].participant, t);
    if (condition.availability.has_value())
    {
        const AvailabilityEval av = evaluate_availability(condition, lhs, since);
        if (av.has_requirement && !av.ok)
        {
            return av.reason != AvailabilityReason::NoValueSinceAvailability || lhs_fresh;
        }
    }
    if (lhs.disconnected_at.has_value())
    {
        return true;
    }
    for (const ScenarioComparison& comp : condition.all)
    {
        if (comp.rhs_variable)
        {
            const Variable& rhs = variables_[*comp.rhs_variable];
            if (rhs.disconnected_at.has_value())
            {
                return true;
            }
            if (has_sample_since(rhs, since) && is_non_finite(*rhs.value) &&
                is_participant_fresh_for_anomaly_at(scenario_.variables[*comp.rhs_variable].participant, t))
            {
                return true;
            }
        }
    }
    const bool hasLhs = has_sample_since(lhs, since);
    if (!hasLhs)
    {
        return !since && lhs_fresh;
    }
    if (!lhs_fresh)
    {
        return false;
    }
    if (is_non_finite(*lhs.value))
    {
        return true;
    }
    for (const ScenarioComparison& comp : condition.all)
    {
        if (!comp.rhs_variable)
        {
            if (!holds(comp, *lhs.value))
            {
                return true;
            }
            continue;
        }
        const Variable& rhs = variables_[*comp.rhs_variable];
        if (!is_participant_fresh_for_anomaly_at(scenario_.variables[*comp.rhs_variable].participant, t))
        {
            continue;
        }
        if (since && (!rhs.value_time || *rhs.value_time < *since))
        {
            continue;
        }
        if (!rhs.value || !holds(comp.op, *lhs.value, *rhs.value, comp.tolerance))
        {
            return true;
        }
    }
    return false;
}

bool ScenarioEngine::is_disconnect_only_failure(const ScenarioStep& step, const TimelineFailure& failure,
                                                std::optional<SimTime> since,
                                                std::optional<SimTime> authoritative_at) const noexcept
{
    if (failure.conditions.empty())
    {
        return false;
    }
    const bool every_step = (scenario_.samples == ScenarioSamples::EveryStep);
    const auto& conds = step.conditions.empty() ? step.if_conditions : step.conditions;
    for (const TimelineFailedCondition& fc : failure.conditions)
    {
        if (fc.condition >= conds.size())
        {
            return false;
        }
        if (fc.availability_reason.has_value())
        {
            if (*fc.availability_reason != AvailabilityReason::Disconnected)
            {
                return false;
            }
            continue;
        }
        const ScenarioCondition& cond = conds[fc.condition];
        const Variable& lhs = variables_[cond.variable];
        if (lhs.disconnected_at.has_value())
        {
            continue;
        }
        if (cond.all.empty())
        {
            return false;
        }
        const bool hasLhs = has_sample_since(lhs, since);
        const bool lhs_fresh = !every_step || !authoritative_at ||
                               is_participant_fresh_for_anomaly_at(scenario_.variables[cond.variable].participant,
                                                                   *authoritative_at);
        if (hasLhs)
        {
            if (lhs_fresh)
            {
                if (is_non_finite(*lhs.value))
                {
                    return false;
                }
                for (const ScenarioComparison& comp : cond.all)
                {
                    if (!comp.rhs_variable && !holds(comp, *lhs.value))
                    {
                        return false;
                    }
                }
            }
        }
        else if (!since && (!every_step || lhs_fresh))
        {
            return false;
        }
        bool any_rhs_disc = false;
        for (const ScenarioComparison& comp : cond.all)
        {
            if (!comp.rhs_variable)
            {
                continue;
            }
            const Variable& rhs = variables_[*comp.rhs_variable];
            if (rhs.disconnected_at.has_value())
            {
                any_rhs_disc = true;
                continue;
            }
            const bool rhs_fresh = !every_step || !authoritative_at ||
                                   is_participant_fresh_for_anomaly_at(
                                       scenario_.variables[*comp.rhs_variable].participant, *authoritative_at);
            if (!rhs_fresh)
            {
                continue;
            }
            const bool hasRhs = has_sample_since(rhs, since);
            if (hasRhs && is_non_finite(*rhs.value))
            {
                return false;
            }
            if (hasLhs && lhs_fresh && (!since || hasRhs))
            {
                if (!rhs.value || !holds(comp.op, *lhs.value, *rhs.value, comp.tolerance))
                {
                    return false;
                }
            }
        }
        if (!any_rhs_disc)
        {
            return false;
        }
    }
    return true;
}

bool ScenarioEngine::is_unmet(const ScenarioCondition& condition, std::optional<SimTime> since, bool& judged) const
{
    const Variable& lhs = variables_[condition.variable];
    const AvailabilityEval av = evaluate_availability(condition, lhs, since);
    if (av.has_requirement && !av.ok)
    {
        judged = true;
        return true;
    }
    if (condition.all.empty())
    {
        judged = av.judged;
        return false;
    }
    if (lhs.disconnected_at)
    {
        judged = true;
        return true;
    }
    const bool hasLhs = has_sample_since(lhs, since);
    if (!hasLhs)
    {
        if (!since)
        {
            judged = true;
            return true;
        }
        for (const ScenarioComparison& c : condition.all)
        {
            if (c.rhs_variable)
            {
                const Variable& rhs = variables_[*c.rhs_variable];
                if (rhs.disconnected_at || (has_sample_since(rhs, since) && is_non_finite(*rhs.value)))
                {
                    judged = true;
                    return true;
                }
            }
        }
        judged = av.has_requirement && av.judged;
        return false; // no sample of its ECU from `since` yet (and no disconnected/non-finite RHS in window): not judged
    }
    if (is_non_finite(*lhs.value))
    {
        judged = true;
        return true;
    }
    bool any_judged = av.has_requirement && av.judged;
    for (const ScenarioComparison& c : condition.all)
    {
        if (c.rhs_variable)
        {
            const Variable& rhs = variables_[*c.rhs_variable];
            if (rhs.disconnected_at)
            {
                judged = true;
                return true;
            }
            if (since && (!rhs.value_time || *rhs.value_time < *since))
            {
                continue; // no sample of the right-hand ECU from `since` yet: checked at later samples / close()
            }
            any_judged = true;
            if (!rhs.value || !holds(c.op, *lhs.value, *rhs.value, c.tolerance))
            {
                judged = true;
                return true;
            }
        }
        else
        {
            any_judged = true;
            if (!holds(c, *lhs.value))
            {
                judged = true;
                return true;
            }
        }
    }
    judged = any_judged;
    return false;
}

TimelineFailure ScenarioEngine::unmet_values(const ScenarioStep& step, std::optional<SimTime> since,
                                             std::optional<SimTime> authoritative_at) const
{
    TimelineFailure out;
    for (std::size_t i = 0; i < step.conditions.size(); ++i)
    {
        bool judged = false;
        const ScenarioCondition& condition = step.conditions[i];
        const bool isFailed = authoritative_at ? is_condition_authoritatively_unmet_at(condition, since, *authoritative_at)
                                               : is_unmet(condition, since, judged);
        if (isFailed)
        {
            const Variable& lhs = variables_[condition.variable];
            const bool hasLhs = !condition.all.empty() && has_sample_since(lhs, since);
            const std::optional<control::Value> lhsVal = hasLhs ? finite_or_empty(lhs.value) : std::nullopt;
            TimelineFailedCondition failed{
                i,
                lhsVal,
                lhsVal ? lhs.value_time : std::nullopt,
            };
            if (condition.availability.has_value())
            {
                const AvailabilityEval av = evaluate_availability(condition, lhs, since);
                failed.expected_availability = av.expected;
                failed.actual_availability = av.actual;
                failed.availability_ms = av.availability_ms;
                failed.availability_since_ms = av.availability_since_ms;
                failed.availability_reason = av.reason;
            }
            if (!condition.all.empty())
            {
                for (const std::size_t rhsIdx : failed_rhs_variables(condition, variables_, since))
                {
                    const Variable& rhs = variables_[rhsIdx];
                    if (authoritative_at && scenario_.samples == ScenarioSamples::EveryStep &&
                        !rhs.disconnected_at.has_value() &&
                        !is_participant_fresh_for_anomaly_at(scenario_.variables[rhsIdx].participant, *authoritative_at))
                    {
                        continue;
                    }
                    const bool hasRhs = has_sample_since(rhs, since);
                    const std::optional<control::Value> rhsVal = hasRhs ? finite_or_empty(rhs.value) : std::nullopt;
                    failed.compared.push_back(TimelineComparedValue{
                        rhsIdx,
                        rhsVal,
                        rhsVal ? rhs.value_time : std::nullopt,
                    });
                }
            }
            out.conditions.push_back(std::move(failed));
        }
    }
    return out;
}

TimelineFailure ScenarioEngine::unmet_not_reported_values(const ScenarioStep& step) const
{
    TimelineFailure out;
    for (std::size_t i = 0; i < step.conditions.size(); ++i)
    {
        const ScenarioCondition& condition = step.conditions[i];
        if (!condition.availability.has_value() || variables_[condition.variable].availability_supported)
        {
            continue;
        }
        const Variable& lhs = variables_[condition.variable];
        const bool hasLhs = !condition.all.empty() && has_sample_since(lhs, std::nullopt);
        const std::optional<control::Value> lhsVal = hasLhs ? finite_or_empty(lhs.value) : std::nullopt;
        TimelineFailedCondition failed{
            i,
            lhsVal,
            lhsVal ? lhs.value_time : std::nullopt,
        };
        failed.expected_availability = condition.availability;
        failed.availability_reason = AvailabilityReason::NotReported;
        out.conditions.push_back(std::move(failed));
    }
    return out;
}

std::string ScenarioEngine::unmet_not_reported(const ScenarioStep& step) const
{
    std::string out;
    const bool distinctClauseLines = detail::has_distinct_lines(step.conditions);
    for (const ScenarioCondition& condition : step.conditions)
    {
        if (!condition.availability.has_value() || variables_[condition.variable].availability_supported)
        {
            continue;
        }
        const std::string clauseLoc =
            distinctClauseLines && condition.line > 0 ? " (line " + std::to_string(condition.line) + ")" : std::string{};
        const std::string entry = condition.text + clauseLoc + ", but it does not report availability";
        out += (out.empty() ? "" : "; ") + entry;
    }
    return out;
}

std::string ScenarioEngine::unmet(const ScenarioStep& step, std::optional<SimTime> since,
                                  std::optional<SimTime> authoritative_at) const
{
    std::string out;
    const bool distinctClauseLines = detail::has_distinct_lines(step.conditions);
    for (const ScenarioCondition& condition : step.conditions)
    {
        const Variable& lhs = variables_[condition.variable];
        const ScenarioVariable& v = scenario_.variables[condition.variable];
        bool judged = false;
        const bool isFailed = authoritative_at ? is_condition_authoritatively_unmet_at(condition, since, *authoritative_at)
                                               : is_unmet(condition, since, judged);
        if (!isFailed)
        {
            continue;
        }
        const std::string clauseLoc =
            distinctClauseLines && condition.line > 0 ? " (line " + std::to_string(condition.line) + ")" : std::string{};
        const std::string& lhsPeer = scenario_.participants[v.participant].name;
        const AvailabilityEval av = evaluate_availability(condition, lhs, since);
        const bool hasLhs = !condition.all.empty() && has_sample_since(lhs, since);
        std::string entry;
        if (av.has_requirement && av.reason.has_value())
        {
            const auto avail_times = [&]() -> std::string {
                std::string t;
                if (av.availability_since_ms)
                {
                    t += "since " + ms_text(*av.availability_since_ms) + " ms";
                }
                if (av.availability_ms)
                {
                    if (!t.empty())
                    {
                        t += ", ";
                    }
                    t += "last seen at " + ms_text(*av.availability_ms) + " ms";
                }
                return t;
            };
            switch (*av.reason)
            {
            case AvailabilityReason::NotReported:
                entry = condition.text + clauseLoc + ", but it does not report availability";
                break;
            case AvailabilityReason::Disconnected:
                entry = condition.text + clauseLoc + ", but it was unavailable (participant '" + lhsPeer +
                        "' disconnected at " + ms_text(*lhs.disconnected_at) + " ms)";
                break;
            case AvailabilityReason::NoSampleYet:
                entry = condition.text + clauseLoc + ", but no availability report had arrived yet";
                break;
            case AvailabilityReason::NoSampleInWindow:
                entry = condition.text + clauseLoc + ", but no sample arrived in that time";
                break;
            case AvailabilityReason::Mismatch:
                entry = condition.text + clauseLoc + ", but its availability was " +
                        std::string(availability_name(*av.actual)) + " (" + avail_times() + ")";
                break;
            case AvailabilityReason::NoValueSinceAvailability:
            {
                const std::string becameAt = av.availability_since_ms ? ms_text(*av.availability_since_ms) : std::string("?");
                const std::string lastVal =
                    hasLhs ? "last value was " + value_text(*lhs.value, &v) + " at " + ms_text(*lhs.value_time) + " ms"
                           : std::string("no value sample yet");
                entry = condition.text + clauseLoc + ", but no value sample arrived after its availability became " +
                        std::string(availability_name(*av.actual)) + " at " + becameAt + " ms (" + lastVal +
                        "; availability " + std::string(availability_name(*av.actual)) + " " + avail_times() + ")";
                break;
            }
            }
        }
        else
        {
            entry =
                condition.text + clauseLoc + ", but " +
                (hasLhs ? "it was " + value_text(*lhs.value, &v) + " (its sample of " + ms_text(*lhs.value_time) + " ms)"
                        : lhs.disconnected_at
                              ? "it was unavailable (participant '" + lhsPeer + "' disconnected at " +
                                    ms_text(*lhs.disconnected_at) + " ms)"
                              : since ? "it had no sample from " + ms_text(*since) + " ms yet"
                                      : std::string("it had no value yet (no sample of its ECU had arrived)"));
        }
        if (!condition.all.empty() && (!av.has_requirement || !av.reason.has_value()))
        {
            std::vector<std::size_t> rhsVars = failed_rhs_variables(condition, variables_, since);
            if (authoritative_at && scenario_.samples == ScenarioSamples::EveryStep)
            {
                rhsVars.erase(std::remove_if(rhsVars.begin(), rhsVars.end(),
                                             [&](std::size_t rhsIdx) {
                                                 return !variables_[rhsIdx].disconnected_at.has_value() &&
                                                        !is_participant_fresh_for_anomaly_at(
                                                            scenario_.variables[rhsIdx].participant, *authoritative_at);
                                             }),
                              rhsVars.end());
            }
            if (!rhsVars.empty())
            {
                entry += " while ";
                for (std::size_t k = 0; k < rhsVars.size(); ++k)
                {
                    const Variable& rhs = variables_[rhsVars[k]];
                    const ScenarioVariable& rv = scenario_.variables[rhsVars[k]];
                    const bool hasRhs = has_sample_since(rhs, since);
                    if (k > 0)
                    {
                        entry += " and ";
                    }
                    const std::string& rhsPeer = scenario_.participants[rv.participant].name;
                    entry += rv.text + " " +
                             (hasRhs ? "was " + value_text(*rhs.value, &rv) + " (its sample of " + ms_text(*rhs.value_time) + " ms)"
                                     : rhs.disconnected_at
                                           ? "was unavailable (participant '" + rhsPeer + "' disconnected at " +
                                                 ms_text(*rhs.disconnected_at) + " ms)"
                                           : since ? "had no sample from " + ms_text(*since) + " ms yet"
                                                   : std::string("had no value yet (no sample of its ECU had arrived)"));
                }
            }
        }
        out += (out.empty() ? "" : "; ") + entry;
    }
    return out;
}

std::string ScenarioEngine::during(std::size_t step, const Watch& watch) const
{
    const SimTime end = *run_.steps[step].end;
    return "from " + ms_text(watch.from) + " ms to " + ms_text(*watch.until) + " ms" +
           (*watch.until == end ? std::string{}
                                : ", where its end (" + ms_text(end) + " ms) takes effect");
}

// --- the writes that were not applied ---

TimelineFailure ScenarioEngine::failed_write(const Write& write, const control::OperationResult* result,
                                             const control::TargetResult& failed) const
{
    TimelineFailure out;
    for (std::size_t i = 0; i < write.writes.size(); ++i)
    {
        // Not known, unless the result of its participant says (below).
        out.writes.push_back(TimelineFailedWrite{
            write.writes[i].variable, write.at, write.writes[i].value,
            i < write.sent.size() ? write.sent[i] : std::nullopt, std::nullopt,
            result == nullptr ? std::string("the result is not known any more") : std::string{}});
    }
    if (result == nullptr)
    {
        return out;
    }
    for (const control::TargetResult& target : result->targets)
    {
        // The participant's command: its writes of the request, in the order sent.
        std::vector<std::size_t> command;
        for (std::size_t i = 0; i < write.writes.size(); ++i)
        {
            if (scenario_.participants[scenario_.variables[write.writes[i].variable].participant].name == target.peer)
            {
                command.push_back(i);
            }
        }
        // Which of them took effect and which one the reason is about come as positions in that
        // command (control::TargetResult): the reason's text is not read for them.
        const auto all = [&](std::optional<bool> applied) {
            for (const std::size_t i : command)
            {
                out.writes[i].applied = applied;
            }
        };
        switch (target.status)
        {
        case control::TargetStatus::Applied:
            all(true);
            break;
        case control::TargetStatus::Late:
        case control::TargetStatus::Invalid:
        case control::TargetStatus::Busy:
            // The command as a whole was refused, or never came to its step.
            all(false);
            break;
        case control::TargetStatus::Rejected:
        case control::TargetStatus::Cancelled:
            // Rejected: the ECU applies writes in order and stops at the setter that threw.
            // Cancelled: 0 when nothing ran before cancellation, a prefix count < n when known, or
            // absent when unknown (e.g. a mixed command cancelled after pre-step writes ran).
            // Never coerce absent or out-of-range (>= n) counts to false.
            if (target.applied_writes && *target.applied_writes < command.size())
            {
                for (std::size_t k = 0; k < command.size(); ++k)
                {
                    out.writes[command[k]].applied = k < *target.applied_writes;
                }
            }
            break;
        case control::TargetStatus::Sent:
        case control::TargetStatus::Queued:
        case control::TargetStatus::Disconnected:
        case control::TargetStatus::Unknown:
            break; // no result: it may or may not have taken effect
        }
        if (target.status != control::TargetStatus::Applied && !command.empty())
        {
            const std::string why =
                !target.reason.empty() ? target.reason : std::string(detail::target_status_text(target.status));
            if (target.failed_write && *target.failed_write < command.size())
            {
                out.writes[command[*target.failed_write]].reason = why;
            }
            else if (command.size() == 1)
            {
                out.writes[command.front()].reason = why;
            }
            else
            {
                for (const std::size_t i : command)
                {
                    if (out.writes[i].applied != std::optional<bool>(true))
                    {
                        out.writes[i].reason = why;
                    }
                }
            }
        }
        if (target.peer == failed.peer)
        {
            // The reason: the write the result points at, or the only one there is.
            out.write = target.failed_write && *target.failed_write < command.size()
                            ? std::optional<std::size_t>(command[*target.failed_write])
                            : command.size() == 1 ? std::optional<std::size_t>(command.front()) : std::nullopt;
        }
    }
    return out;
}

std::string ScenarioEngine::applied_text(const TimelineFailure& failure, const std::string& peer) const
{
    // Of a command of several writes for that participant: which of them took effect.
    std::vector<const TimelineFailedWrite*> command;
    for (const TimelineFailedWrite& w : failure.writes)
    {
        if (scenario_.participants[scenario_.variables[w.variable].participant].name == peer)
        {
            command.push_back(&w);
        }
    }
    if (command.size() < 2)
    {
        return {};
    }
    std::string applied;
    std::size_t count = 0;
    bool unknown = false;
    for (const TimelineFailedWrite* w : command)
    {
        unknown = unknown || !w->applied;
        if (w->applied == std::optional<bool>(true))
        {
            const ScenarioVariable& v = scenario_.variables[w->variable];
            applied += (count++ == 0 ? "" : ", ") + v.text + " = " + (w->value ? value_text(*w->value, &v) : "?");
        }
    }
    if (unknown)
    {
        return "; which of the " + std::to_string(command.size()) + " writes of that command the ECU applied is not known";
    }
    if (count == 0)
    {
        return "; none of the " + std::to_string(command.size()) + " writes of that command was applied";
    }
    return "; the ECU had already applied the write" + std::string(count > 1 ? "s" : "") + " before it in that command (" + applied +
           "), and " + (count > 1 ? "they stay" : "it stays") + " applied";
}

} // namespace vehicle_sil::scenario
