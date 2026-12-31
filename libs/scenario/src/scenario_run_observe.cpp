// SPDX-License-Identifier: MIT
//
// Sample observation and Watch condition evaluation of ScenarioEngine (scenario_run.hpp).
#include "scenario_run_internal.hpp"

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {

using detail::ms_text;

namespace {

struct TakenSample
{
    SimTime time;
    std::size_t participant;
    std::shared_ptr<const control::Snapshot> sample;
};

enum class EventKind : std::uint8_t
{
    ValueSample = 0,
    Availability = 1,
    Disconnect = 2,
};

struct TakenEvent
{
    SimTime time;
    EventKind kind = EventKind::ValueSample; ///< ValueSample -> Availability -> Disconnect at same `t`
    std::size_t participant = 0;
    std::shared_ptr<const control::Snapshot> sample{};
    std::shared_ptr<const control::AvailabilitySnapshot> availability{};
};

bool taken_before(const TakenSample& a, const TakenSample& b) noexcept
{
    return a.time != b.time ? a.time < b.time : a.participant < b.participant;
}

bool taken_event_before(const TakenEvent& a, const TakenEvent& b) noexcept
{
    if (a.time != b.time)
    {
        return a.time < b.time;
    }
    if (a.kind != b.kind)
    {
        return static_cast<std::uint8_t>(a.kind) < static_cast<std::uint8_t>(b.kind);
    }
    return a.participant < b.participant;
}

std::optional<control::Value> finite_value(const std::optional<control::Value>& val) noexcept
{
    if (!val)
    {
        return std::nullopt;
    }
    if (const auto* d = std::get_if<double>(&*val); d != nullptr && !std::isfinite(*d))
    {
        return std::nullopt;
    }
    return val;
}

std::string format_seq_gap_message(const std::string& peerName, SimTime from, SimTime to,
                                   std::uint64_t seq_from, std::uint64_t seq_to,
                                   const std::optional<SimTime>& gap_at)
{
    return "missing every_step sample(s) for participant '" + peerName + "' during " + ms_text(from) + " ms to " +
           ms_text(to) + " ms: sample sequence jumped from " + std::to_string(seq_from) + " to " +
           std::to_string(seq_to) + (gap_at ? " at " + ms_text(*gap_at) + " ms" : std::string{});
}

std::string format_missing_from_message(const std::string& peerName, std::int64_t expected_ns, SimTime from,
                                        const std::optional<SimTime>& last_sample_time)
{
    return "missing every_step sample for participant '" + peerName + "' at " +
           ms_text(SimTime{SimDuration{expected_ns}}) + " ms (expected step at or before " + ms_text(from) + " ms; " +
           (last_sample_time ? "last sample was at " + ms_text(*last_sample_time) + " ms"
                             : std::string("no sample received")) +
           ")";
}

std::string format_missing_count_message(const std::string& peerName, SimTime from, SimTime to,
                                         std::uint64_t observed, std::uint64_t expected)
{
    return "missing every_step sample(s) for participant '" + peerName + "' during " + ms_text(from) + " ms to " +
           ms_text(to) + " ms: observed " + std::to_string(observed) + " of " + std::to_string(expected) +
           " expected step sample(s)";
}

} // namespace

void ScenarioEngine::open_watch(Watch& watch)
{
    watch.opened = true;
    if (scenario_.samples == ScenarioSamples::EveryStep && !watch.beside)
    {
        for (WatchParticipantState& wp : watch.participants)
        {
            wp.has_sample_at_from = is_participant_fresh_at(wp.participant, watch.from);
        }
    }
    started(watch.step);
}

void ScenarioEngine::evaluate(Watch& watch, SimTime t)
{
    const ScenarioStep& step = scenario_.steps[watch.step];
    const bool every_step = (scenario_.samples == ScenarioSamples::EveryStep);
    const std::optional<SimTime> since = watch.beside ? std::optional<SimTime>(watch.from) : std::nullopt;
    const auto incomplete_at_time = [&](std::size_t index, SimTime ref_time) -> bool {
        if (!every_step)
        {
            return false;
        }
        for (const WatchParticipantState& wp : watch.participants)
        {
            if (sampling_[wp.participant].disconnected_at.has_value())
            {
                continue;
            }
            const std::string& peerName = scenario_.participants[wp.participant].name;
            const auto first_ns = observed_first_step_ns(wp.participant);
            if (!first_ns)
            {
                watch.step = run_.steps.size();
                incomplete_observation(index, t, "scenario-first-step-unobserved",
                                       "cannot verify every_step coverage for participant '" + peerName + "' at " +
                                           ms_text(t) + " ms: its first step time has not been observed yet");
                return true;
            }
            if (!is_participant_fresh_at(wp.participant, ref_time))
            {
                const std::int64_t period_ns = scenario_.participants[wp.participant].step.count();
                const auto expected_ns = detail::step_at_or_before_ns(to_ns(ref_time), *first_ns, period_ns);
                const SimTime expected_time =
                    expected_ns ? SimTime{SimDuration{*expected_ns}} : ref_time;
                watch.step = run_.steps.size();
                incomplete_observation(
                    index, t, "scenario-missing-sample",
                    "missing every_step sample for participant '" + peerName + "' at " + ms_text(expected_time) +
                        " ms (expected step at or before " + ms_text(ref_time) + " ms; " +
                        (sampling_[wp.participant].last_sample_time
                             ? "last sample was at " + ms_text(*sampling_[wp.participant].last_sample_time) + " ms"
                             : std::string("no sample received")) +
                        ")");
                return true;
            }
        }
        return false;
    };

    const auto check_wait_every_step_coverage = [&]() -> bool {
        if (!every_step)
        {
            return true;
        }
        for (const WatchParticipantState& wp : watch.participants)
        {
            if (!sampling_[wp.participant].disconnected_at && !is_participant_fresh_at(wp.participant, t))
            {
                return false;
            }
        }
        for (const WatchParticipantState& wp : watch.participants)
        {
            if (!wp.prior_missing_message.empty())
            {
                const std::size_t index = watch.step;
                watch.step = run_.steps.size();
                incomplete_observation(index, t,
                                       wp.prior_incomplete_code.empty() ? std::string("scenario-missing-sample")
                                                                        : wp.prior_incomplete_code,
                                       wp.prior_missing_message);
                return false;
            }
            if (sampling_[wp.participant].disconnected_at.has_value())
            {
                continue;
            }
            const std::string& peerName = scenario_.participants[wp.participant].name;
            const auto first_ns = observed_first_step_ns(wp.participant);
            if (!first_ns)
            {
                return false;
            }
            const SimTime range_from = wp.segment_from.value_or(watch.from);
            if (wp.seq_gap_in_window)
            {
                const std::size_t index = watch.step;
                watch.step = run_.steps.size();
                incomplete_observation(
                    index, t, "scenario-missing-sample",
                    format_seq_gap_message(peerName, range_from, t, wp.seq_gap_from, wp.seq_gap_to, wp.seq_gap_at));
                return false;
            }
            const std::int64_t period_ns = scenario_.participants[wp.participant].step.count();
            if (period_ns > 0)
            {
                if (!wp.segment_from)
                {
                    const auto expected_at_from =
                        detail::step_at_or_before_ns(to_ns(watch.from), *first_ns, period_ns);
                    if (expected_at_from && !wp.has_sample_at_from)
                    {
                        const std::size_t index = watch.step;
                        watch.step = run_.steps.size();
                        incomplete_observation(
                            index, t, "scenario-missing-sample",
                            format_missing_from_message(peerName, *expected_at_from, watch.from,
                                                        sampling_[wp.participant].last_sample_time));
                        return false;
                    }
                    const std::uint64_t expected_so_far = detail::expected_steps_in_half_open_range(
                        to_ns(watch.from), to_ns(t), *first_ns, period_ns);
                    if (wp.grid_samples_in_window < expected_so_far)
                    {
                        const std::size_t index = watch.step;
                        watch.step = run_.steps.size();
                        incomplete_observation(
                            index, t, "scenario-missing-sample",
                            format_missing_count_message(peerName, watch.from, t, wp.grid_samples_in_window,
                                                         expected_so_far));
                        return false;
                    }
                }
                else
                {
                    const std::uint64_t expected_so_far = detail::expected_steps_in_closed_range(
                        to_ns(*wp.segment_from), to_ns(t), *first_ns, period_ns);
                    if (wp.grid_samples_in_window < expected_so_far)
                    {
                        const std::size_t index = watch.step;
                        watch.step = run_.steps.size();
                        incomplete_observation(
                            index, t, "scenario-missing-sample",
                            format_missing_count_message(peerName, *wp.segment_from, t, wp.grid_samples_in_window,
                                                         expected_so_far));
                        return false;
                    }
                }
            }
        }
        return true;
    };

    if (step.condition_combinator == ConditionCombinator::Any)
    {
        const std::optional<SimTime> auth_at = every_step ? std::optional<SimTime>(t) : std::nullopt;
        if (watch.until && !watch.hold)
        {
            bool any_true = false;
            for (const ScenarioCondition& cond : step.conditions)
            {
                const AnyBranchState st = eval_any_branch(cond, auth_at);
                if (st == AnyBranchState::Unhealthy)
                {
                    return;
                }
                if (st == AnyBranchState::True)
                {
                    any_true = true;
                }
            }
            if (!any_true || !check_wait_every_step_coverage())
            {
                return;
            }
            const std::size_t index = watch.step;
            watch.step = run_.steps.size();
            const SimTime first_tick_after_t = (t < now_) ? now_ : (now_ + tick_);
            base_ = first_tick_after_t + tick_;
            pass(index, t, *base_);
            return;
        }

        const std::size_t index = watch.step;
        std::vector<std::size_t> auth_unhealthy;
        for (std::size_t i = 0; i < step.conditions.size(); ++i)
        {
            if (is_any_branch_authoritatively_unhealthy(step.conditions[i], t))
            {
                auth_unhealthy.push_back(i);
            }
        }
        const auto fail_any = [&](const std::vector<std::size_t>& failed_branches, bool unhealthy_only) {
            TimelineFailure failure = any_failure_values(step, failed_branches);
            const std::string detailMsg = any_failure_text(step, failed_branches, unhealthy_only);
            const bool independent = !is_disconnect_only_failure(step, failure, std::nullopt, auth_at);
            std::string message =
                !watch.until
                    ? ("not true at " + ms_text(t) + " ms: " + detailMsg)
                    : ("not true for " + std::to_string(*step.hold_for_ms) + " ms (from " + ms_text(watch.from) +
                       " ms to " + ms_text(*watch.until) + " ms): at " + ms_text(t) + " ms " + detailMsg);
            watch.step = run_.steps.size();
            fail(index, t, "scenario-failed", std::move(message), std::move(failure), true, independent);
        };
        if (!auth_unhealthy.empty())
        {
            fail_any(auth_unhealthy, true);
            return;
        }
        if (incomplete_at_time(index, t))
        {
            return;
        }
        bool any_true = false;
        std::vector<std::size_t> unhealthy;
        for (std::size_t i = 0; i < step.conditions.size(); ++i)
        {
            const AnyBranchState st = eval_any_branch(step.conditions[i], auth_at);
            if (st == AnyBranchState::Unhealthy)
            {
                unhealthy.push_back(i);
            }
            else if (st == AnyBranchState::True)
            {
                any_true = true;
            }
        }
        if (!unhealthy.empty())
        {
            fail_any(unhealthy, true);
            return;
        }
        if (!any_true)
        {
            std::vector<std::size_t> all_branches;
            all_branches.reserve(step.conditions.size());
            for (std::size_t i = 0; i < step.conditions.size(); ++i)
            {
                all_branches.push_back(i);
            }
            fail_any(all_branches, false);
            return;
        }
        if (!watch.until)
        {
            watch.step = run_.steps.size();
            pass(index, t, t);
        }
        return;
    }

    if (watch.until && !watch.hold)
    {
        const std::string impossible = unmet_not_reported(step);
        if (!impossible.empty())
        {
            const std::size_t index = watch.step;
            TimelineFailure failure = unmet_not_reported_values(step);
            watch.step = run_.steps.size();
            fail(index, t, "scenario-failed", "cannot be satisfied at " + ms_text(t) + " ms: " + impossible,
                 std::move(failure), true);
            return;
        }
        const std::string unmetNow = unmet(step, std::nullopt, std::nullopt, t);
        if (unmetNow.empty())
        {
            if (!check_wait_every_step_coverage())
            {
                return;
            }
            // Wait steps end at P + tick, where P is the first controller step strictly after the
            // deciding sample timestamp t (invariant to whether settling occurred at p == t).
            const std::size_t index = watch.step;
            watch.step = run_.steps.size();
            const SimTime first_tick_after_t = (t < now_) ? now_ : (now_ + tick_);
            base_ = first_tick_after_t + tick_;
            pass(index, t, *base_);
        }
        else if (transitions_ && step.conditions.size() == 1 && step.conditions[0].transition.has_value())
        {
            record_watch_transition_eval(watch.step, step.conditions[0], t);
        }
        return;
    }

    const std::optional<SimTime> auth_at = every_step ? std::optional<SimTime>(t) : std::nullopt;
    const std::string unmetNow = unmet(step, since, auth_at, t);
    const bool ok = unmetNow.empty();
    if (!watch.until)
    {
        const std::size_t index = watch.step;
        if (!ok)
        {
            TimelineFailure failure = unmet_values(step, since, auth_at, t);
            const bool independent = !is_disconnect_only_failure(step, failure, since, auth_at);
            watch.step = run_.steps.size(); // decided (before fail() may clear watches_)
            fail(index, t, "scenario-failed", "not true at " + ms_text(t) + " ms: " + unmetNow, std::move(failure),
                 true, independent);
            return;
        }
        if (incomplete_at_time(index, t))
        {
            return;
        }
        watch.step = run_.steps.size();
        pass(index, t, t);
    }
    else if (watch.hold)
    {
        const std::size_t index = watch.step;
        if (!ok)
        {
            std::string message =
                (watch.beside ? "not true during the " + std::string(step_kind_name(step.kind)) + " (" + during(index, watch) + ")"
                              : "not true for " + std::to_string(*step.hold_for_ms) + " ms (from " + ms_text(watch.from) + " ms to " +
                                    ms_text(*watch.until) + " ms)") +
                ": at " + ms_text(t) + " ms " + unmetNow;
            TimelineFailure failure = unmet_values(step, since, auth_at);
            const bool independent = !is_disconnect_only_failure(step, failure, since, auth_at);
            watch.step = run_.steps.size();
            fail(index, t, "scenario-failed", std::move(message), std::move(failure), true, independent);
            return;
        }
        if (!watch.beside && t == watch.from)
        {
            (void)incomplete_at_time(index, watch.from);
        }
    }
}

void ScenarioEngine::close(Watch& watch, SimTime t, bool final_boundary)
{
    const ScenarioStep& step = scenario_.steps[watch.step];
    const std::size_t index = watch.step;
    const bool every_step = (scenario_.samples == ScenarioSamples::EveryStep);
    const std::int64_t t_ns = to_ns(t);
    const bool has_strict_before = (!final_boundary || t_ns > std::numeric_limits<std::int64_t>::min());
    const std::int64_t hi_ns =
        (final_boundary && t_ns > std::numeric_limits<std::int64_t>::min()) ? (t_ns - 1) : t_ns;
    const auto format_seq_gap = [&](const WatchParticipantState& wp, const std::string& peerName) {
        return format_seq_gap_message(peerName, wp.segment_from.value_or(watch.from), t, wp.seq_gap_from, wp.seq_gap_to,
                                      wp.seq_gap_at);
    };
    const auto format_missing_from = [&](const WatchParticipantState& wp, const std::string& peerName,
                                         std::int64_t expected_ns) {
        return format_missing_from_message(peerName, expected_ns, watch.from,
                                           sampling_[wp.participant].last_sample_time);
    };
    const auto format_missing_count = [&](const WatchParticipantState& wp, const std::string& peerName,
                                          std::uint64_t expected) {
        return format_missing_count_message(peerName, wp.segment_from.value_or(watch.from), t,
                                            wp.grid_samples_in_window, expected);
    };

    watch.step = run_.steps.size();
    if (watch.beside)
    {
        if (every_step)
        {
            for (const WatchParticipantState& wp : watch.participants)
            {
                if (!wp.prior_missing_message.empty())
                {
                    incomplete_observation(index, t,
                                           wp.prior_incomplete_code.empty() ? std::string("scenario-missing-sample")
                                                                            : wp.prior_incomplete_code,
                                           wp.prior_missing_message);
                    return;
                }
                if (sampling_[wp.participant].disconnected_at.has_value())
                {
                    continue;
                }
                const std::string& peerName = scenario_.participants[wp.participant].name;
                const auto first_ns = observed_first_step_ns(wp.participant);
                if (!first_ns)
                {
                    incomplete_observation(index, t, "scenario-first-step-unobserved",
                                           "cannot verify every_step coverage for participant '" + peerName + "' at " +
                                               ms_text(t) + " ms: its first step time has not been observed yet");
                    return;
                }
                const std::int64_t period_ns = scenario_.participants[wp.participant].step.count();
                if (period_ns > 0)
                {
                    const SimTime range_from = wp.segment_from.value_or(watch.from);
                    const std::uint64_t expected =
                        has_strict_before
                            ? detail::expected_steps_in_closed_range(to_ns(range_from), hi_ns, *first_ns, period_ns)
                            : std::uint64_t{0};
                    if (expected == 0)
                    {
                        continue; // No ECU step scheduled in [range_from, until]: preserve unseenVars -> Failed.
                    }
                    if (wp.seq_gap_in_window)
                    {
                        incomplete_observation(index, t, "scenario-missing-sample", format_seq_gap(wp, peerName));
                        return;
                    }
                    if (wp.grid_samples_in_window < expected)
                    {
                        incomplete_observation(index, t, "scenario-missing-sample",
                                               format_missing_count(wp, peerName, expected));
                        return;
                    }
                }
                else if (wp.seq_gap_in_window)
                {
                    incomplete_observation(index, t, "scenario-missing-sample", format_seq_gap(wp, peerName));
                    return;
                }
            }
        }
        // A variable whose ECU sent no sample in the time was not looked at: that is no pass.
        const auto seen_in_window = [&](std::size_t v) {
            return !variables_[v].disconnected_at && !variables_[v].derived_invalid_at &&
                   variables_[v].value.has_value() && variables_[v].value_time &&
                   *variables_[v].value_time >= watch.from;
        };
        const auto step_seen_in_window = [&](std::size_t v) {
            return !variables_[v].disconnected_at && !variables_[v].derived_invalid_at &&
                   ((variables_[v].value_time && *variables_[v].value_time >= watch.from) ||
                    (variables_[v].availability_time && *variables_[v].availability_time >= watch.from));
        };
        std::vector<std::size_t> unseenVars;
        const auto note_unseen = [&](std::size_t v) {
            if (std::find(unseenVars.begin(), unseenVars.end(), v) == unseenVars.end())
            {
                unseenVars.push_back(v);
            }
        };
        TimelineFailure notSeen;
        for (std::size_t c = 0; c < step.conditions.size(); ++c)
        {
            const ScenarioCondition& condition = step.conditions[c];
            const Variable& lhs = variables_[condition.variable];
            const bool lhsValSeen = seen_in_window(condition.variable);
            const bool lhsStepSeen = step_seen_in_window(condition.variable);
            std::vector<std::size_t> rhsVars;
            bool anyRhsUnseen = false;
            for (const ScenarioComparison& comp : condition.all)
            {
                if (comp.rhs_variable && std::find(rhsVars.begin(), rhsVars.end(), *comp.rhs_variable) == rhsVars.end())
                {
                    rhsVars.push_back(*comp.rhs_variable);
                    if (!seen_in_window(*comp.rhs_variable))
                    {
                        anyRhsUnseen = true;
                    }
                }
            }
            // Exclusive branches for conditions reaching window end U without immediate violation:
            // 1. availability set && !step_seen_in_window(L) -> no_sample_in_window
            // 2. availability set && !all.empty() && !has_sample_since(L, T) ->
            //    no_value_since_availability if no value since availability_since_time, else missing value in window (reason=null)
            // 3. value-only !lhsValSeen, or compound/value-only anyRhsUnseen -> missing value in window
            if (condition.availability.has_value() && !lhsStepSeen)
            {
                note_unseen(condition.variable);
                for (const std::size_t rhsIdx : rhsVars)
                {
                    if (!seen_in_window(rhsIdx))
                    {
                        note_unseen(rhsIdx);
                    }
                }
                TimelineFailedCondition failed{c, std::nullopt, std::nullopt};
                failed.expected_availability = condition.availability;
                failed.availability_reason = AvailabilityReason::NoSampleInWindow;
                for (const std::size_t rhsIdx : rhsVars)
                {
                    const bool rhsSeen = seen_in_window(rhsIdx);
                    const Variable& rhs = variables_[rhsIdx];
                    const std::optional<control::Value> rhsVal = rhsSeen ? finite_value(rhs.value) : std::nullopt;
                    failed.compared.push_back(TimelineComparedValue{rhsIdx, rhsVal, rhsVal ? rhs.value_time : std::nullopt});
                }
                notSeen.conditions.push_back(std::move(failed));
            }
            else if (condition.availability.has_value() && !condition.all.empty() && !lhsValSeen)
            {
                note_unseen(condition.variable);
                for (const std::size_t rhsIdx : rhsVars)
                {
                    if (!seen_in_window(rhsIdx))
                    {
                        note_unseen(rhsIdx);
                    }
                }
                const bool simOk = lhs.value.has_value() && lhs.value_time && lhs.availability_since_time &&
                                   *lhs.value_time >= *lhs.availability_since_time;
                TimelineFailedCondition failed{c, std::nullopt, std::nullopt};
                failed.expected_availability = condition.availability;
                failed.actual_availability = lhs.observed_availability;
                failed.availability_ms = lhs.availability_time;
                failed.availability_since_ms = lhs.availability_since_time;
                failed.availability_reason =
                    simOk ? std::nullopt : std::optional<AvailabilityReason>(AvailabilityReason::NoValueSinceAvailability);
                for (const std::size_t rhsIdx : rhsVars)
                {
                    const bool rhsSeen = seen_in_window(rhsIdx);
                    const Variable& rhs = variables_[rhsIdx];
                    const std::optional<control::Value> rhsVal = rhsSeen ? finite_value(rhs.value) : std::nullopt;
                    failed.compared.push_back(TimelineComparedValue{rhsIdx, rhsVal, rhsVal ? rhs.value_time : std::nullopt});
                }
                notSeen.conditions.push_back(std::move(failed));
            }
            else if ((!condition.availability.has_value() && !lhsValSeen) || (!condition.all.empty() && anyRhsUnseen))
            {
                if (!lhsValSeen)
                {
                    note_unseen(condition.variable);
                }
                for (const std::size_t rhsIdx : rhsVars)
                {
                    if (!seen_in_window(rhsIdx))
                    {
                        note_unseen(rhsIdx);
                    }
                }
                const std::optional<control::Value> lhsVal = lhsValSeen ? finite_value(lhs.value) : std::nullopt;
                TimelineFailedCondition failed{
                    c,
                    lhsVal,
                    lhsVal ? lhs.value_time : std::nullopt,
                };
                if (condition.availability.has_value())
                {
                    failed.expected_availability = condition.availability;
                    failed.actual_availability = lhs.observed_availability;
                    failed.availability_ms = lhs.availability_time;
                    failed.availability_since_ms = lhs.availability_since_time;
                    failed.availability_reason = std::nullopt;
                }
                for (const std::size_t rhsIdx : rhsVars)
                {
                    const bool rhsSeen = seen_in_window(rhsIdx);
                    if (lhsValSeen && rhsSeen)
                    {
                        continue;
                    }
                    const Variable& rhs = variables_[rhsIdx];
                    const std::optional<control::Value> rhsVal = rhsSeen ? finite_value(rhs.value) : std::nullopt;
                    failed.compared.push_back(TimelineComparedValue{
                        rhsIdx,
                        rhsVal,
                        rhsVal ? rhs.value_time : std::nullopt,
                    });
                }
                notSeen.conditions.push_back(std::move(failed));
            }
        }
        if (!unseenVars.empty())
        {
            std::string unseen;
            for (const std::size_t v : unseenVars)
            {
                unseen += (unseen.empty() ? "" : ", ") + scenario_.variables[v].text;
            }
            fail(index, t, "scenario-failed",
                 "not checked during the " + std::string(step_kind_name(step.kind)) + " (" + during(index, watch) + "): no sample of " +
                     unseen + " in that time (its ECU sends one after each of its steps; with samples: as_sent, every sample_period); make the " +
                     step_kind_name(step.kind) + " longer, or check in an expect step with within_ms after it",
                 std::move(notSeen), true);
            return;
        }
        // The expect beside it held to the end: the step passes once its writes have, too.
        if (--open_writes_[index] == 0)
        {
            const SimTime end = *run_.steps[index].end;
            pass(index, end, end);
        }
        return;
    }
    const auto has_watched_derived_invalid = [&](std::size_t participant) noexcept -> bool {
        if (!is_derived_participant(participant))
        {
            return false;
        }
        for (const ScenarioCondition& cond : step.conditions)
        {
            if (scenario_.variables[cond.variable].participant == participant &&
                variables_[cond.variable].derived_invalid_at.has_value())
            {
                return true;
            }
            for (const ScenarioComparison& comp : cond.all)
            {
                if (comp.rhs_variable &&
                    scenario_.variables[*comp.rhs_variable].participant == participant &&
                    variables_[*comp.rhs_variable].derived_invalid_at.has_value())
                {
                    return true;
                }
            }
        }
        return false;
    };
    const auto check_non_beside_completeness = [&]() -> bool {
        if (!every_step)
        {
            return true;
        }
        for (const WatchParticipantState& wp : watch.participants)
        {
            if (!wp.prior_missing_message.empty())
            {
                incomplete_observation(index, t,
                                       wp.prior_incomplete_code.empty() ? std::string("scenario-missing-sample")
                                                                        : wp.prior_incomplete_code,
                                       wp.prior_missing_message);
                return false;
            }
            if (sampling_[wp.participant].disconnected_at.has_value())
            {
                continue;
            }
            if (!watch.hold && has_watched_derived_invalid(wp.participant))
            {
                if (wp.seq_gap_in_window)
                {
                    incomplete_observation(index, t, "scenario-missing-sample",
                                           format_seq_gap(wp, scenario_.participants[wp.participant].name));
                    return false;
                }
                continue;
            }
            const std::string& peerName = scenario_.participants[wp.participant].name;
            const auto first_ns = observed_first_step_ns(wp.participant);
            if (!first_ns)
            {
                incomplete_observation(index, t, "scenario-first-step-unobserved",
                                       "cannot verify every_step coverage for participant '" + peerName + "' at " +
                                           ms_text(t) + " ms: its first step time has not been observed yet");
                return false;
            }
            if (wp.seq_gap_in_window)
            {
                incomplete_observation(index, t, "scenario-missing-sample", format_seq_gap(wp, peerName));
                return false;
            }
            const std::int64_t period_ns = scenario_.participants[wp.participant].step.count();
            if (period_ns > 0)
            {
                if (!wp.segment_from)
                {
                    const auto expected_at_from = detail::step_at_or_before_ns(to_ns(watch.from), *first_ns, period_ns);
                    if (expected_at_from && !wp.has_sample_at_from)
                    {
                        incomplete_observation(index, t, "scenario-missing-sample",
                                               format_missing_from(wp, peerName, *expected_at_from));
                        return false;
                    }
                    const std::uint64_t expected =
                        (has_strict_before && hi_ns > to_ns(watch.from))
                            ? detail::expected_steps_in_half_open_range(to_ns(watch.from), hi_ns, *first_ns, period_ns)
                            : std::uint64_t{0};
                    if (wp.grid_samples_in_window < expected)
                    {
                        incomplete_observation(index, t, "scenario-missing-sample",
                                               format_missing_count(wp, peerName, expected));
                        return false;
                    }
                }
                else
                {
                    const std::uint64_t expected =
                        has_strict_before
                            ? detail::expected_steps_in_closed_range(to_ns(*wp.segment_from), hi_ns, *first_ns, period_ns)
                            : std::uint64_t{0};
                    if (wp.grid_samples_in_window < expected)
                    {
                        incomplete_observation(index, t, "scenario-missing-sample",
                                               format_missing_count(wp, peerName, expected));
                        return false;
                    }
                }
            }
        }
        return true;
    };
    if (watch.hold)
    {
        if (!check_non_beside_completeness())
        {
            return;
        }
        pass(index, t, t);
    }
    else
    {
        if (!check_non_beside_completeness())
        {
            return;
        }
        if (step.condition_combinator == ConditionCombinator::Any)
        {
            bool any_true = false;
            std::vector<std::size_t> unhealthy;
            for (std::size_t i = 0; i < step.conditions.size(); ++i)
            {
                const AnyBranchState st = eval_any_branch(step.conditions[i], std::nullopt);
                if (st == AnyBranchState::Unhealthy)
                {
                    unhealthy.push_back(i);
                }
                else if (st == AnyBranchState::True)
                {
                    any_true = true;
                }
            }
            if (every_step && unhealthy.empty() && any_true)
            {
                incomplete_observation(
                    index, t, "scenario-missing-sample",
                    "cannot verify every_step coverage at " + ms_text(t) +
                        " ms: condition matched without a fresh on-grid sample for every watched participant");
                return;
            }
            std::vector<std::size_t> failed_branches = unhealthy;
            const bool unhealthy_only = !unhealthy.empty();
            if (!unhealthy_only)
            {
                failed_branches.reserve(step.conditions.size());
                for (std::size_t i = 0; i < step.conditions.size(); ++i)
                {
                    failed_branches.push_back(i);
                }
            }
            TimelineFailure failure = any_failure_values(step, failed_branches);
            const std::string unmetEnd = any_failure_text(step, failed_branches, unhealthy_only);
            const std::optional<SimTime> auth_at =
                (every_step && has_strict_before) ? std::optional<SimTime>(SimTime{SimDuration{hi_ns}}) : std::nullopt;
            const bool independent = !is_disconnect_only_failure(step, failure, std::nullopt, auth_at);
            if (step.kind == StepKind::WaitUntil)
            {
                fail(index, t, "scenario-timeout",
                     "timed out at " + ms_text(t) + " ms (" + std::to_string(*step.within_ms) + " ms after " +
                         ms_text(watch.from) + " ms): " + unmetEnd,
                     std::move(failure), true, independent);
            }
            else
            {
                fail(index, t, "scenario-failed",
                     "not true at any time within " + std::to_string(*step.within_ms) + " ms (from " +
                         ms_text(watch.from) + " ms to " + ms_text(t) + " ms): at the end " + unmetEnd,
                     std::move(failure), true, independent);
            }
            return;
        }
        std::optional<TransitionEval> close_transition{};
        if (transitions_ && step.conditions.size() == 1 && step.conditions[0].transition.has_value())
        {
            close_transition = resolve_watch_close_transition(step.conditions[0], index, t);
        }
        const TransitionEval* trans_ptr = close_transition ? &*close_transition : nullptr;
        const std::string unmetEnd = unmet(step, std::nullopt, std::nullopt, t, trans_ptr);
        if (every_step && unmetEnd.empty())
        {
            incomplete_observation(
                index, t, "scenario-missing-sample",
                "cannot verify every_step coverage at " + ms_text(t) +
                    " ms: condition matched without a fresh on-grid sample for every watched participant");
            return;
        }
        TimelineFailure failure = unmet_values(step, std::nullopt, std::nullopt, t, trans_ptr);
        const std::optional<SimTime> auth_at =
            (every_step && has_strict_before) ? std::optional<SimTime>(SimTime{SimDuration{hi_ns}}) : std::nullopt;
        const bool independent = !is_disconnect_only_failure(step, failure, std::nullopt, auth_at);
        if (step.kind == StepKind::WaitUntil)
        {
            fail(index, t, "scenario-timeout",
                 "timed out at " + ms_text(t) + " ms (" + std::to_string(*step.within_ms) + " ms after " + ms_text(watch.from) +
                     " ms): " + unmetEnd,
                 std::move(failure), true, independent);
        }
        else
        {
            fail(index, t, "scenario-failed",
                 "not true at any time within " + std::to_string(*step.within_ms) + " ms (from " + ms_text(watch.from) + " ms to " +
                     ms_text(t) + " ms): at the end " + unmetEnd,
                 std::move(failure), true, independent);
        }
    }
}

void ScenarioEngine::latch_watch_coverage_before_unavailable(std::size_t participant, SimTime t,
                                                             std::string_view event_label)
{
    const auto decided = [this](const Watch& w) { return w.step >= run_.steps.size(); };
    const ParticipantSampling& ps = sampling_[participant];
    const std::string& peerName = scenario_.participants[participant].name;
    const auto first_ns = observed_first_step_ns(participant);
    const std::int64_t period_ns = scenario_.participants[participant].step.count();
    const std::int64_t t_ev_ns = to_ns(t);
    const bool has_strict_before = (t_ev_ns > std::numeric_limits<std::int64_t>::min());
    const std::int64_t hi_ns = has_strict_before ? (t_ev_ns - 1) : t_ev_ns;
    for (Watch& w : watches_)
    {
        if (decided(w) || !w.opened || t <= w.from)
        {
            continue;
        }
        for (WatchParticipantState& wp : w.participants)
        {
            if (wp.participant != participant || !wp.prior_missing_message.empty())
            {
                continue;
            }
            const SimTime range_from = wp.segment_from.value_or(w.from);
            if (wp.seq_gap_in_window)
            {
                wp.prior_incomplete_code = "scenario-missing-sample";
                wp.prior_missing_message = format_seq_gap_message(
                    peerName, range_from, t, wp.seq_gap_from, wp.seq_gap_to, wp.seq_gap_at);
            }
            else if (!first_ns)
            {
                if (ps.last_sample_time.has_value())
                {
                    wp.prior_incomplete_code = "scenario-first-step-unobserved";
                    wp.prior_missing_message =
                        "cannot verify every_step coverage for participant '" + peerName + "' before " +
                        std::string(event_label) + " at " + ms_text(t) +
                        " ms: its first step time has not been observed yet";
                }
            }
            else if (has_strict_before && period_ns > 0)
            {
                const std::uint64_t observed_before =
                    (wp.last_counted_time == t && wp.grid_samples_in_window > 0)
                        ? (wp.grid_samples_in_window - 1)
                        : wp.grid_samples_in_window;
                if (!wp.segment_from)
                {
                    if (!w.beside)
                    {
                        const auto expected_at_from =
                            detail::step_at_or_before_ns(to_ns(w.from), *first_ns, period_ns);
                        if (expected_at_from && *expected_at_from <= hi_ns && !wp.has_sample_at_from)
                        {
                            wp.prior_incomplete_code = "scenario-missing-sample";
                            wp.prior_missing_message = format_missing_from_message(
                                peerName, *expected_at_from, w.from, ps.last_sample_time);
                            continue;
                        }
                        const std::uint64_t expected =
                            (hi_ns > to_ns(w.from))
                                ? detail::expected_steps_in_half_open_range(
                                      to_ns(w.from), hi_ns, *first_ns, period_ns)
                                : std::uint64_t{0};
                        if (observed_before < expected)
                        {
                            wp.prior_incomplete_code = "scenario-missing-sample";
                            wp.prior_missing_message = format_missing_count_message(
                                peerName, w.from, t, observed_before, expected);
                        }
                    }
                    else
                    {
                        const std::uint64_t expected = detail::expected_steps_in_closed_range(
                            to_ns(w.from), hi_ns, *first_ns, period_ns);
                        if (observed_before < expected)
                        {
                            wp.prior_incomplete_code = "scenario-missing-sample";
                            wp.prior_missing_message = format_missing_count_message(
                                peerName, w.from, t, observed_before, expected);
                        }
                    }
                }
                else
                {
                    const std::uint64_t expected = detail::expected_steps_in_closed_range(
                        to_ns(*wp.segment_from), hi_ns, *first_ns, period_ns);
                    if (observed_before < expected)
                    {
                        wp.prior_incomplete_code = "scenario-missing-sample";
                        wp.prior_missing_message = format_missing_count_message(
                            peerName, *wp.segment_from, t, observed_before, expected);
                    }
                }
            }
        }
    }
}

void ScenarioEngine::apply_observed_disconnect(std::size_t participant, SimTime t, bool update_watches)
{
    if (participant < sampling_.size())
    {
        ParticipantSampling& ps = sampling_[participant];
        if (!ps.last_sample_time || *ps.last_sample_time <= t)
        {
            if (update_watches && !ps.disconnected_at.has_value() && scenario_.samples == ScenarioSamples::EveryStep)
            {
                latch_watch_coverage_before_unavailable(participant, t, "disconnect");
            }
            ps.last_sample_time.reset();
            ps.last_grid_sample_time.reset();
            ps.last_sequence = 0;
            if (!ps.disconnected_at || t > *ps.disconnected_at)
            {
                ps.disconnected_at = t;
            }
        }
    }
    if (participant < peer_connected_.size())
    {
        peer_connected_[participant] = false;
    }
    if (derived_evaluator_ != nullptr)
    {
        for (InternalInputVar& ii : internal_inputs_)
        {
            if (ii.participant == participant)
            {
                ii.value.reset();
                ii.value_time.reset();
                ii.seq = 0;
            }
        }
    }
    for (std::size_t v = 0; v < variables_.size(); ++v)
    {
        Variable& variable = variables_[v];
        if (scenario_.variables[v].participant != participant)
        {
            continue;
        }
        const bool clearValue = !variable.value_time || *variable.value_time <= t;
        const bool clearAvail = !variable.availability_time || *variable.availability_time <= t;
        if (clearValue && clearAvail)
        {
            variable.value.reset();
            variable.value_time.reset();
            if (uses_availability_ && variable.observed_availability.has_value() && record_ != nullptr)
            {
                record_->availability(v, t, std::nullopt);
                last_seen_ = last_seen_ ? std::max(*last_seen_, t) : t;
            }
            variable.observed_availability.reset();
            variable.availability_time.reset();
            variable.availability_since_time.reset();
            if (!variable.disconnected_at || t > *variable.disconnected_at)
            {
                variable.disconnected_at = t;
            }
        }
    }
    if (transitions_)
    {
        transition_on_disconnect(participant, t);
    }
}

void ScenarioEngine::apply_observed_availability(std::size_t participant, SimTime t,
                                                 const control::AvailabilitySnapshot& snap)
{
    last_seen_ = last_seen_ ? std::max(*last_seen_, t) : t;
    for (std::size_t v = 0; v < variables_.size(); ++v)
    {
        Variable& variable = variables_[v];
        if (scenario_.variables[v].participant == participant && variable.availability_supported && variable.index &&
            *variable.index < snap.states.size())
        {
            const std::size_t idx = *variable.index;
            const control::Availability state = snap.states[idx];
            if (!variable.disconnected_at || t > *variable.disconnected_at)
            {
                variable.disconnected_at.reset();
                std::optional<SimTime> since = idx < snap.since.size() ? snap.since[idx] : std::nullopt;
                if (!since)
                {
                    since = (!variable.observed_availability || *variable.observed_availability != state)
                                ? t
                                : variable.availability_since_time.value_or(t);
                }
                variable.observed_availability = state;
                variable.availability_time = t;
                variable.availability_since_time = since;
                if (record_ != nullptr)
                {
                    record_->availability(v, t, state);
                }
            }
        }
    }
}

void ScenarioEngine::apply_observed_sample(std::size_t participant, SimTime t, const control::Snapshot& sample,
                                           bool update_watches)
{
    const auto decided = [this](const Watch& w) { return w.step >= run_.steps.size(); };
    last_seen_ = last_seen_ ? std::max(*last_seen_, t) : t;
    if (participant < sampling_.size())
    {
        ParticipantSampling& ps = sampling_[participant];
        if (!ps.disconnected_at || t > *ps.disconnected_at)
        {
            const bool reconnected = ps.disconnected_at.has_value();
            ps.disconnected_at.reset();
            if (participant < peer_connected_.size() &&
                (participant >= peer_stopped_.size() || !peer_stopped_[participant]))
            {
                if (reconnected || !peer_connected_[participant])
                {
                    peer_connected_[participant] = true;
                    if (participant < peer_generation_.size())
                    {
                        ++peer_generation_[participant];
                    }
                }
            }
            const std::optional<SimTime> prev_time = ps.last_sample_time;
            const std::uint64_t prev_seq = ps.last_sequence;
            if ((!ps.observed_first_step.has_value() || reconnected) && sample.sequence == 1 && t >= SimTime{})
            {
                if (ps.observed_first_step != t)
                {
                    ps.observed_first_step = t;
                }
                if (scenario_.has_peer_actions && participant < peer_connected_.size() &&
                    peer_connected_[participant] && !peer_first_step_[participant].has_value())
                {
                    peer_first_step_[participant] = t;
                }
            }
            const auto first_ns = observed_first_step_ns(participant);
            const std::int64_t period_ns = scenario_.participants[participant].step.count();
            const bool on_grid = first_ns.has_value() && period_ns > 0 &&
                                 detail::is_on_step_grid_ns(to_ns(t), *first_ns, period_ns);
            if (transitions_)
            {
                const std::uint64_t seq = sample.sequence;
                const bool implicit_reset =
                    !reconnected &&
                    ((prev_seq > 0 && seq > 0 && seq < prev_seq) ||
                     (prev_seq > 0 && seq == prev_seq && prev_time.has_value() && t > *prev_time) ||
                     (seq == 1 && prev_time.has_value() && t > *prev_time));
                transition_on_sample(participant, t, sample, reconnected, implicit_reset, on_grid, first_ns, period_ns);
            }
            if (update_watches && reconnected && scenario_.samples == ScenarioSamples::EveryStep)
            {
                const bool off_grid_without_seq1 =
                    (sample.sequence != 1 && first_ns.has_value() && period_ns > 0 && !on_grid);
                const std::string& peerName = scenario_.participants[participant].name;
                for (Watch& w : watches_)
                {
                    if (decided(w) || w.from > t)
                    {
                        continue;
                    }
                    for (WatchParticipantState& wp : w.participants)
                    {
                        if (wp.participant == participant)
                        {
                            // Never clear wp.prior_missing_message: pre-disconnect drops stay latched.
                            if (off_grid_without_seq1 && wp.prior_missing_message.empty())
                            {
                                wp.prior_incomplete_code = "scenario-missing-sample";
                                wp.prior_missing_message =
                                    "missing every_step sample(s) for participant '" + peerName + "' at " + ms_text(t) +
                                    " ms: post-reconnect sample arrived off the observed step grid without sequence 1";
                            }
                            wp.grid_samples_in_window = 0;
                            wp.last_counted_time.reset();
                            wp.seq_gap_in_window = false;
                            wp.seq_gap_at.reset();
                            wp.seq_gap_from = 0;
                            wp.seq_gap_to = 0;
                            wp.segment_from = t;
                            if (t > w.from)
                            {
                                wp.has_sample_at_from = true;
                            }
                        }
                    }
                }
            }
            const bool seq_gap = (prev_seq > 0 && sample.sequence > 0 && sample.sequence > prev_seq + 1);
            if (seq_gap && !ps.seq_gap)
            {
                ps.seq_gap = true;
                ps.seq_gap_from = prev_seq;
                ps.seq_gap_to = sample.sequence;
                ps.seq_gap_at = t;
            }
            ps.last_sample_time = t;
            if (sample.sequence > 0)
            {
                ps.last_sequence = sample.sequence;
            }
            if (on_grid)
            {
                ps.last_grid_sample_time = t;
            }
            if (update_watches && scenario_.samples == ScenarioSamples::EveryStep)
            {
                for (Watch& w : watches_)
                {
                    if (decided(w))
                    {
                        continue;
                    }
                    for (WatchParticipantState& wp : w.participants)
                    {
                        if (wp.participant != participant)
                        {
                            continue;
                        }
                        const bool in_window =
                            wp.segment_from ? (t >= *wp.segment_from && (!w.until || t <= *w.until))
                                            : (w.beside ? (t >= w.from && (!w.until || t <= *w.until))
                                                        : (t > w.from && (!w.until || t <= *w.until)));
                        if (!in_window)
                        {
                            continue;
                        }
                        if (on_grid && wp.last_counted_time != t)
                        {
                            ++wp.grid_samples_in_window;
                            wp.last_counted_time = t;
                        }
                        if (seq_gap && !wp.seq_gap_in_window)
                        {
                            bool gap_in_window = !w.beside;
                            if (w.beside)
                            {
                                const SimTime range_from = wp.segment_from.value_or(w.from);
                                if (prev_time && *prev_time >= range_from)
                                {
                                    gap_in_window = true;
                                }
                                else if (first_ns && period_ns > 0)
                                {
                                    constexpr std::int64_t kMax = std::numeric_limits<std::int64_t>::max();
                                    const auto s_first_in_window = parallel_conflict::checked_step_at_or_after(
                                        std::max(to_ns(range_from), *first_ns), *first_ns, period_ns, kMax);
                                    if (s_first_in_window && *s_first_in_window < to_ns(t))
                                    {
                                        gap_in_window = true;
                                    }
                                }
                            }
                            if (gap_in_window)
                            {
                                wp.seq_gap_in_window = true;
                                wp.seq_gap_at = t;
                                wp.seq_gap_from = prev_seq;
                                wp.seq_gap_to = sample.sequence;
                            }
                        }
                    }
                }
            }
        }
    }
    for (std::size_t v = 0; v < variables_.size(); ++v)
    {
        Variable& variable = variables_[v];
        if (scenario_.variables[v].participant == participant && variable.index && *variable.index < sample.values.size())
        {
            if (!variable.disconnected_at || t > *variable.disconnected_at)
            {
                variable.disconnected_at.reset();
                variable.value = sample.values[*variable.index];
                variable.value_time = t;
            }
            if (record_ != nullptr)
            {
                record_->sampled(v, t, sample.values[*variable.index]);
            }
        }
    }
    if (derived_evaluator_ != nullptr)
    {
        for (InternalInputVar& ii : internal_inputs_)
        {
            if (ii.participant == participant && ii.schema_index && *ii.schema_index < sample.values.size())
            {
                const control::Value& val = sample.values[*ii.schema_index];
                if (const auto* d = std::get_if<double>(&val))
                {
                    ii.value = std::isfinite(*d) ? std::optional<double>(*d) : std::nullopt;
                }
                else if (const auto* iv = std::get_if<std::int64_t>(&val))
                {
                    ii.value = static_cast<double>(*iv);
                }
                else if (const auto* b = std::get_if<bool>(&val))
                {
                    ii.value = *b ? 1.0 : 0.0;
                }
                if (ii.value.has_value())
                {
                    ii.value_time = t;
                    ii.seq = sample.sequence;
                }
                else
                {
                    ii.value_time.reset();
                    ii.seq = 0;
                }
            }
        }
    }
    if (record_ != nullptr)
    {
        for (const ExtraVariable& ev : extra_variables_)
        {
            if (ev.scenario_participant == participant && ev.index && *ev.index < sample.values.size())
            {
                record_->sampled(ev.timeline_index, t, sample.values[*ev.index]);
            }
        }
    }
}

void ScenarioEngine::observe(SimTime p, bool final_boundary, bool inclusive_p)
{
    // The samples and peer disconnects before p (or <= p for settled participants that are not
    // shared with an active mixed watch whose other peer is unsettled, when inclusive_p is true),
    // by time; at one time samples precede disconnects, and within each kind entries follow the
    // order of Scenario::participants.
    const std::vector<bool> can_consume_at_p =
        inclusive_p ? consumable_participants_at(p) : std::vector<bool>{};
    const auto participant_time_eligible = [&](std::size_t participant, SimTime t) noexcept {
        return t < p ||
               (inclusive_p && t == p && participant < can_consume_at_p.size() && can_consume_at_p[participant]);
    };
    std::vector<TakenEvent> batch;
    for (std::size_t i = 0; i < samples_.size(); ++i)
    {
        if (i >= participants_read_.size() || !participants_read_[i])
        {
            while (i < availabilities_.size() && !availabilities_[i].empty() &&
                   participant_time_eligible(i, availabilities_[i].front()->time))
            {
                availabilities_[i].pop_front();
            }
            while (i < disconnects_.size() && !disconnects_[i].empty() &&
                   participant_time_eligible(i, disconnects_[i].front()))
            {
                disconnects_[i].pop_front();
            }
            continue;
        }
        while (!samples_[i].empty() && participant_time_eligible(i, samples_[i].front()->time))
        {
            batch.push_back(TakenEvent{samples_[i].front()->time, EventKind::ValueSample, i,
                                       std::move(samples_[i].front()), {}});
            samples_[i].pop_front();
        }
        while (uses_availability_ && i < availabilities_.size() && !availabilities_[i].empty() &&
               participant_time_eligible(i, availabilities_[i].front()->time))
        {
            batch.push_back(TakenEvent{availabilities_[i].front()->time, EventKind::Availability, i, {},
                                       std::move(availabilities_[i].front())});
            availabilities_[i].pop_front();
        }
        while (i < disconnects_.size() && !disconnects_[i].empty() &&
               participant_time_eligible(i, disconnects_[i].front()))
        {
            batch.push_back(TakenEvent{disconnects_[i].front(), EventKind::Disconnect, i, {}, {}});
            disconnects_[i].pop_front();
        }
    }
    std::stable_sort(batch.begin(), batch.end(), taken_event_before);

    // Extract eligible CAN/J1939 observations (< p, or <= p on final_boundary / settled CAN)
    // preserving exact arrival order within each timestamp (NEVER coalesce by timestamp).
    const bool can_inclusive = final_boundary || (inclusive_p && settled_can_at_p_);
    std::vector<QueuedCanObservation> can_batch;
    if (!can_observations_.empty())
    {
        std::deque<QueuedCanObservation> remaining;
        for (QueuedCanObservation& q : can_observations_)
        {
            if (q.obs.observable_at < p || (can_inclusive && q.obs.observable_at == p))
            {
                can_batch.push_back(std::move(q));
            }
            else
            {
                remaining.push_back(std::move(q));
            }
        }
        can_observations_ = std::move(remaining);
        std::stable_sort(can_batch.begin(), can_batch.end(),
                         [](const QueuedCanObservation& a, const QueuedCanObservation& b) noexcept {
                             if (a.obs.observable_at != b.obs.observable_at)
                             {
                                 return a.obs.observable_at < b.obs.observable_at;
                             }
                             return a.arrival_seq < b.arrival_seq;
                         });
    }

    const auto decided = [this](const Watch& w) { return w.step >= run_.steps.size(); };
    const auto can_decided = [](const CanWatch& w) { return w.decided; };
    std::size_t next = 0;
    std::size_t can_next = 0;
    while (phase_ == Phase::Running)
    {
        watches_.erase(std::remove_if(watches_.begin(), watches_.end(), decided), watches_.end());
        can_watches_.erase(std::remove_if(can_watches_.begin(), can_watches_.end(), can_decided), can_watches_.end());

        // Find earliest timestamp across variable events, CAN observations, and watch boundaries.
        std::optional<SimTime> nextTime;
        const auto consider = [&nextTime](SimTime candidate) {
            if (!nextTime || candidate < *nextTime)
            {
                nextTime = candidate;
            }
        };
        if (next < batch.size())
        {
            consider(batch[next].time);
        }
        if (can_next < can_batch.size())
        {
            consider(can_batch[can_next].obs.observable_at);
        }
        for (const Watch& w : watches_)
        {
            const std::optional<SimTime> at = !w.opened ? std::optional<SimTime>(w.from) : w.until;
            const bool watch_inc = inclusive_p && watch_participants_in_mask(scenario_, w, can_consume_at_p);
            if (at && (*at < p || (final_boundary && w.opened && *at == p) || (watch_inc && *at == p)))
            {
                consider(*at);
            }
        }
        for (const CanWatch& cw : can_watches_)
        {
            const SimTime at = !cw.opened ? cw.from : cw.until;
            if (at < p || (final_boundary && cw.opened && at == p) || (inclusive_p && settled_can_at_p_ && at == p))
            {
                consider(at);
            }
        }
        if (!nextTime)
        {
            break;
        }
        const SimTime t = *nextTime;

        // 1. Variable samples/disconnects or variable watch boundaries at timestamp t.
        if (next < batch.size() && batch[next].time == t)
        {
            bool derived_event_at_t = false;
            for (; next < batch.size() && batch[next].time == t; ++next)
            {
                const TakenEvent& taken = batch[next];
                if (taken.kind == EventKind::Disconnect)
                {
                    apply_observed_disconnect(taken.participant, t, /*update_watches=*/true);
                    derived_event_at_t = true;
                }
                else if (taken.kind == EventKind::Availability)
                {
                    apply_observed_availability(taken.participant, t, *taken.availability);
                }
                else
                {
                    apply_observed_sample(taken.participant, t, *taken.sample, /*update_watches=*/true);
                    derived_event_at_t = true;
                }
            }
            if (derived_evaluator_ != nullptr && derived_event_at_t && phase_ == Phase::Running)
            {
                evaluate_derived(t, p);
                if (phase_ != Phase::Running)
                {
                    return;
                }
            }
            // Index loop: a watch that becomes true issues the steps after it (new watches).
            for (std::size_t i = 0; i < watches_.size() && phase_ == Phase::Running; ++i)
            {
                if (decided(watches_[i]))
                {
                    continue;
                }
                if (inclusive_p && t == p && !watch_participants_in_mask(scenario_, watches_[i], can_consume_at_p))
                {
                    continue;
                }
                if (!watches_[i].opened && watches_[i].from <= t)
                {
                    open_watch(watches_[i]);
                }
                if (watches_[i].opened)
                {
                    evaluate(watches_[i], t);
                    // Its last moment: decided here, so that the steps are decided in their order.
                    if (phase_ == Phase::Running && !decided(watches_[i]) && watches_[i].until == t)
                    {
                        close(watches_[i], t);
                    }
                    issue(now_ + tick_, /*observing=*/true);
                }
            }
        }
        else
        {
            for (std::size_t i = 0; i < watches_.size() && phase_ == Phase::Running; ++i)
            {
                if (decided(watches_[i]))
                {
                    continue;
                }
                if (inclusive_p && t == p && !watch_participants_in_mask(scenario_, watches_[i], can_consume_at_p))
                {
                    continue;
                }
                if (!watches_[i].opened && watches_[i].from == t && (!final_boundary || t < p))
                {
                    open_watch(watches_[i]);
                    evaluate(watches_[i], t);
                    issue(now_ + tick_, /*observing=*/true);
                }
                else if (watches_[i].opened && watches_[i].until == t)
                {
                    close(watches_[i], t, final_boundary && t == p);
                    if (!final_boundary || t < p)
                    {
                        issue(now_ + tick_, /*observing=*/true);
                    }
                }
            }
        }

        // 2. Open CAN watches at `from == t` BEFORE feeding CAN observations at `t`.
        for (std::size_t i = 0; i < can_watches_.size() && phase_ == Phase::Running; ++i)
        {
            if (inclusive_p && t == p && !settled_can_at_p_)
            {
                continue;
            }
            if (!can_watches_[i].decided && !can_watches_[i].opened && can_watches_[i].from == t &&
                (!final_boundary || t < p))
            {
                can_watches_[i].opened = true;
                started(can_watches_[i].step);
            }
        }

        // 3. Feed CAN observations at `t` individually in exact arrival order (never coalesced).
        while (phase_ == Phase::Running && can_next < can_batch.size() &&
               can_batch[can_next].obs.observable_at == t)
        {
            const CanObservation& obs = can_batch[can_next++].obs;
            last_seen_ = last_seen_ ? std::max(*last_seen_, t) : t;
            for (std::size_t i = 0; i < can_watches_.size() && phase_ == Phase::Running; ++i)
            {
                if (!can_watches_[i].decided && can_watches_[i].opened)
                {
                    evaluate_can_observation(can_watches_[i], obs);
                    if (phase_ == Phase::Running)
                    {
                        issue(now_ + tick_, /*observing=*/true);
                    }
                }
            }
        }

        // 4. Close CAN watches at `until == t` AFTER feeding all CAN observations at `t`.
        for (std::size_t i = 0; i < can_watches_.size() && phase_ == Phase::Running; ++i)
        {
            if (inclusive_p && t == p && !settled_can_at_p_)
            {
                continue;
            }
            if (!can_watches_[i].decided && can_watches_[i].opened && can_watches_[i].until == t)
            {
                close_can_watch(can_watches_[i], t);
                if (phase_ == Phase::Running)
                {
                    issue(now_ + tick_, /*observing=*/true);
                }
            }
        }
    }
    if (phase_ == Phase::FailingTail)
    {
        // Restore unconsumed batch events (< p) to the front of each participant's deque
        // in chronological order so observe_tail() drains them without loss.
        for (std::size_t idx = batch.size(); idx > next; --idx)
        {
            TakenEvent& item = batch[idx - 1];
            if (item.kind == EventKind::ValueSample)
            {
                samples_[item.participant].push_front(std::move(item.sample));
            }
            else if (item.kind == EventKind::Availability)
            {
                availabilities_[item.participant].push_front(std::move(item.availability));
            }
            else
            {
                disconnects_[item.participant].push_front(item.time);
            }
        }
    }
    else if (phase_ == Phase::Over && record_ != nullptr && !record_closed_)
    {
        // Taken out of samples_/availabilities_/disconnects_ above and not looked at: for the record, as finish() does.
        for (; next < batch.size(); ++next)
        {
            if (batch[next].kind == EventKind::ValueSample)
            {
                left_.emplace_back(batch[next].participant, std::move(batch[next].sample));
            }
            else if (batch[next].kind == EventKind::Availability && uses_availability_)
            {
                avail_left_.emplace_back(batch[next].participant, std::move(batch[next].availability));
            }
            else if (batch[next].kind == EventKind::Disconnect && uses_availability_)
            {
                disconnect_left_.emplace_back(batch[next].participant, batch[next].time);
            }
        }
    }
}

void ScenarioEngine::observe_extra(SimTime p, bool inclusive_p)
{
    // Drain samples from written-only scenario participants (those not read by scenario conditions
    // or sample-based motions) without advancing last_seen_ or triggering watch evaluations.
    std::vector<TakenSample> writtenOnlyBatch;
    for (std::size_t i = 0; i < samples_.size(); ++i)
    {
        if (i < participants_read_.size() && participants_read_[i])
        {
            continue;
        }
        const bool inc = inclusive_p && i < settled_participants_at_p_.size() && settled_participants_at_p_[i];
        while (!samples_[i].empty() && (samples_[i].front()->time < p || (inc && samples_[i].front()->time == p)))
        {
            const std::shared_ptr<const control::Snapshot>& front = samples_[i].front();
            const SimTime sample_time = front->time;
            if (scenario_.has_peer_actions && i < peer_connected_.size() && peer_connected_[i] &&
                front->sequence == 1 && sample_time >= SimTime{})
            {
                if (!peer_first_step_[i].has_value())
                {
                    peer_first_step_[i] = sample_time;
                }
                if (i < sampling_.size() && !sampling_[i].observed_first_step.has_value())
                {
                    sampling_[i].observed_first_step = sample_time;
                }
            }
            if (record_ != nullptr)
            {
                writtenOnlyBatch.push_back(TakenSample{sample_time, i, std::move(samples_[i].front())});
            }
            samples_[i].pop_front();
        }
    }
    const auto advance_last_seen = [this](SimTime t) {
        if (!any_read_)
        {
            last_seen_ = last_seen_ ? std::max(*last_seen_, t) : t;
        }
    };
    if (record_ != nullptr && !writtenOnlyBatch.empty())
    {
        std::stable_sort(writtenOnlyBatch.begin(), writtenOnlyBatch.end(), taken_before);
        for (const TakenSample& taken : writtenOnlyBatch)
        {
            advance_last_seen(taken.time);
            detail::record_scenario_participant_sample(scenario_, variables_, extra_variables_, *record_,
                                                       taken.participant, taken.time, *taken.sample);
        }
    }
    if (extra_samples_.empty())
    {
        return;
    }
    std::vector<TakenSample> batch;
    for (std::size_t i = 0; i < extra_samples_.size(); ++i)
    {
        while (!extra_samples_[i].empty() && extra_samples_[i].front()->time < p)
        {
            if (record_ != nullptr)
            {
                batch.push_back(TakenSample{extra_samples_[i].front()->time, i, std::move(extra_samples_[i].front())});
            }
            extra_samples_[i].pop_front();
        }
    }
    if (record_ == nullptr || batch.empty())
    {
        return;
    }
    std::stable_sort(batch.begin(), batch.end(), taken_before);
    for (const TakenSample& taken : batch)
    {
        advance_last_seen(taken.time);
        detail::record_extra_participant_sample(extra_variables_, *record_, taken.participant, taken.time, *taken.sample);
    }
}

void ScenarioEngine::observe_started_peer_before_p(std::string_view name, SimTime p)
{
    if (phase_ != Phase::Running)
    {
        return;
    }
    const auto advance_extra_last_seen = [this](SimTime t) {
        if (!any_read_)
        {
            last_seen_ = last_seen_ ? std::max(*last_seen_, t) : t;
        }
    };

    for (std::size_t participant = 0; participant < scenario_.participants.size(); ++participant)
    {
        if (scenario_.participants[participant].name != name)
        {
            continue;
        }
        std::vector<std::size_t> affected_derived_vars;
        std::vector<DerivedBeforePUpdate> affected_derived_peers;
        const bool is_derived_source =
            derived_evaluator_ != nullptr &&
            std::find(derived_source_participants_.begin(), derived_source_participants_.end(), participant) !=
                derived_source_participants_.end();
        const std::vector<bool>* protect_healthy_vars =
            (before_p_derived_valid_ && before_p_derived_boundary_ == p) ? &before_p_derived_var_healthy_ : nullptr;
        if (participant >= participants_read_.size() || !participants_read_[participant])
        {
            while (participant < availabilities_.size() && !availabilities_[participant].empty() &&
                   availabilities_[participant].front()->time < p)
            {
                availabilities_[participant].pop_front();
            }
            while (participant < disconnects_.size() && !disconnects_[participant].empty() &&
                   disconnects_[participant].front() < p)
            {
                disconnects_[participant].pop_front();
            }
            while (participant < samples_.size() && !samples_[participant].empty() &&
                   samples_[participant].front()->time < p)
            {
                std::shared_ptr<const control::Snapshot> front = std::move(samples_[participant].front());
                samples_[participant].pop_front();
                const SimTime sample_time = front->time;
                if (scenario_.has_peer_actions && participant < peer_connected_.size() &&
                    peer_connected_[participant] && front->sequence == 1 && sample_time >= SimTime{})
                {
                    if (!peer_first_step_[participant].has_value())
                    {
                        peer_first_step_[participant] = sample_time;
                    }
                    if (participant < sampling_.size() && !sampling_[participant].observed_first_step.has_value())
                    {
                        sampling_[participant].observed_first_step = sample_time;
                    }
                }
                if (record_ != nullptr)
                {
                    advance_extra_last_seen(sample_time);
                    detail::record_scenario_participant_sample(scenario_, variables_, extra_variables_, *record_,
                                                               participant, sample_time, *front);
                }
            }
        }
        else
        {
            std::vector<TakenEvent> batch;
            while (participant < samples_.size() && !samples_[participant].empty() &&
                   samples_[participant].front()->time < p)
            {
                batch.push_back(TakenEvent{samples_[participant].front()->time, EventKind::ValueSample, participant,
                                           std::move(samples_[participant].front()), {}});
                samples_[participant].pop_front();
            }
            while (uses_availability_ && participant < availabilities_.size() &&
                   !availabilities_[participant].empty() && availabilities_[participant].front()->time < p)
            {
                batch.push_back(TakenEvent{availabilities_[participant].front()->time, EventKind::Availability,
                                           participant, {}, std::move(availabilities_[participant].front())});
                availabilities_[participant].pop_front();
            }
            while (participant < disconnects_.size() && !disconnects_[participant].empty() &&
                   disconnects_[participant].front() < p)
            {
                batch.push_back(TakenEvent{disconnects_[participant].front(), EventKind::Disconnect, participant, {}, {}});
                disconnects_[participant].pop_front();
            }
            std::stable_sort(batch.begin(), batch.end(), taken_event_before);

            std::size_t next = 0;
            while (phase_ == Phase::Running && next < batch.size())
            {
                const SimTime t = batch[next].time;
                bool derived_event_at_t = false;
                for (; next < batch.size() && batch[next].time == t; ++next)
                {
                    const TakenEvent& taken = batch[next];
                    if (taken.kind == EventKind::Disconnect)
                    {
                        apply_observed_disconnect(taken.participant, t, /*update_watches=*/false);
                        derived_event_at_t = true;
                    }
                    else if (taken.kind == EventKind::Availability)
                    {
                        apply_observed_availability(taken.participant, t, *taken.availability);
                    }
                    else
                    {
                        apply_observed_sample(taken.participant, t, *taken.sample, /*update_watches=*/false);
                        derived_event_at_t = true;
                    }
                }
                if (is_derived_source && derived_event_at_t && phase_ == Phase::Running)
                {
                    evaluate_derived_for_started_peer(participant, t, p, /*use_before_p_for_others=*/true,
                                                      protect_healthy_vars, &affected_derived_vars,
                                                      &affected_derived_peers);
                    if (phase_ != Phase::Running)
                    {
                        return;
                    }
                }
            }
        }

        if (scenario_.has_conditional_steps && before_p_valid_ && before_p_boundary_ == p)
        {
            snapshot_before_p_participant(participant);
            for (const std::size_t v : affected_derived_vars)
            {
                snapshot_before_p_variable(v);
            }
            for (const DerivedBeforePUpdate& upd : affected_derived_peers)
            {
                if (upd.participant >= before_p_peers_.size() || upd.participant >= scenario_.participants.size())
                {
                    continue;
                }
                BeforePParticipant& bp = before_p_peers_[upd.participant];
                bp.generation = upd.participant < peer_generation_.size() ? peer_generation_[upd.participant] : 0;
                if (upd.stepped)
                {
                    bp.disconnected_at.reset();
                    if (!bp.observed_first_step || upd.at < *bp.observed_first_step)
                    {
                        bp.observed_first_step = upd.at;
                    }
                    if (!bp.last_sample_time || upd.at > *bp.last_sample_time)
                    {
                        bp.last_sample_time = upd.at;
                    }
                    const std::int64_t period_ns = scenario_.participants[upd.participant].step.count();
                    const std::int64_t t_ns = to_ns(upd.at);
                    if (bp.observed_first_step && period_ns > 0 &&
                        detail::is_on_step_grid_ns(t_ns, to_ns(*bp.observed_first_step), period_ns) &&
                        (!bp.last_grid_sample_time || upd.at > *bp.last_grid_sample_time))
                    {
                        bp.last_grid_sample_time = upd.at;
                    }
                }
                else
                {
                    bool any_valid_before_p_var = false;
                    for (std::size_t v = 0; v < before_p_vars_.size() && v < scenario_.variables.size(); ++v)
                    {
                        if (scenario_.variables[v].participant == upd.participant && before_p_vars_[v].value.has_value())
                        {
                            any_valid_before_p_var = true;
                            break;
                        }
                    }
                    if (!any_valid_before_p_var)
                    {
                        bp.observed_first_step.reset();
                        bp.last_sample_time.reset();
                        bp.last_grid_sample_time.reset();
                    }
                }
            }
        }

        if (derived_evaluator_ != nullptr && before_p_derived_valid_ && before_p_derived_boundary_ == p)
        {
            const auto& wvars = derived_evaluator_->watched_variables();
            if (before_p_derived_inputs_.size() == wvars.size())
            {
                bool other_became_unhealthy = false;
                const auto is_healthy_input = [](const DerivedInputSample& s) noexcept {
                    return (s.flags & 1u) != 0 && (s.flags & 2u) == 0 && (s.flags & 4u) != 0 && s.value.has_value() &&
                           s.sample_ns.has_value();
                };
                for (std::size_t wi = 0; wi < wvars.size(); ++wi)
                {
                    const std::string& full = wvars[wi];
                    const auto dot = full.find('.');
                    const bool is_started_var =
                        (dot != std::string::npos && std::string_view(full).substr(0, dot) == name);
                    if (is_started_var)
                    {
                        before_p_derived_inputs_[wi] = build_derived_input_sample(full);
                    }
                    else if (is_derived_source && settled_at_now_ && is_healthy_input(before_p_derived_inputs_[wi]) &&
                             !is_healthy_input(build_derived_input_sample(full)))
                    {
                        other_became_unhealthy = true;
                    }
                }
                if (other_became_unhealthy && phase_ == Phase::Running)
                {
                    // Another source peer became unhealthy at t == p while settling; reconcile live
                    // dependent derived plugins at t == p without modifying before_p_*.
                    evaluate_derived_for_started_peer(participant, p, p, /*use_before_p_for_others=*/false,
                                                      protect_healthy_vars, /*affected_vars=*/nullptr,
                                                      /*affected_peers=*/nullptr);
                    if (phase_ != Phase::Running)
                    {
                        return;
                    }
                }
            }
        }
    }

    for (std::size_t ep = 0; ep < extra_participants_.size() && ep < extra_samples_.size(); ++ep)
    {
        if (extra_participants_[ep] != name)
        {
            continue;
        }
        while (!extra_samples_[ep].empty() && extra_samples_[ep].front()->time < p)
        {
            std::shared_ptr<const control::Snapshot> front = std::move(extra_samples_[ep].front());
            extra_samples_[ep].pop_front();
            if (record_ != nullptr)
            {
                advance_extra_last_seen(front->time);
                detail::record_extra_participant_sample(extra_variables_, *record_, ep, front->time, *front);
            }
        }
    }
}

} // namespace vehicle_sil::scenario
