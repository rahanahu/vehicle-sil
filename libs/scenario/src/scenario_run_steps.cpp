// SPDX-License-Identifier: MIT
//
// Step progression state machine of ScenarioEngine (scenario_run.hpp):
// scheduling steps when their base time is known, validating variable usability,
// starting/passing/failing/skipping steps, and transitioning to Over.
#include "scenario_run_internal.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <limits>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {

using detail::at_ms;
using detail::kNanosPerMilli;

namespace {

/// Resolves the specific 1-based clause/write/motion line that caused `failure`, or 0 when the
/// step's own line is sufficient.
std::size_t failed_line_for(const ScenarioStep& def, const TimelineFailure& failure)
{
    const auto& conds = def.conditions.empty() ? def.if_conditions : def.conditions;
    if (!failure.conditions.empty() && detail::has_distinct_lines(conds))
    {
        if (def.condition_combinator == ConditionCombinator::Any &&
            failure.conditions.size() == def.conditions.size() && def.conditions.size() > 1)
        {
            return 0;
        }
        const std::size_t condIdx = failure.conditions.front().condition;
        if (condIdx < conds.size() && conds[condIdx].line > 0 && conds[condIdx].line != def.line)
        {
            return conds[condIdx].line;
        }
    }
    else if (failure.write && *failure.write < failure.writes.size())
    {
        const std::size_t var = failure.writes[*failure.write].variable;
        if (detail::has_distinct_lines(def.writes))
        {
            for (const ScenarioWrite& w : def.writes)
            {
                if (w.variable == var && w.line > 0 && w.line != def.line)
                {
                    return w.line;
                }
            }
        }
        else if (detail::has_distinct_lines(def.motions))
        {
            for (const ScenarioMotion& m : def.motions)
            {
                if (m.variable == var && m.line > 0 && m.line != def.line)
                {
                    return m.line;
                }
            }
        }
    }
    return 0;
}

struct RuntimeParallelSpanMeta
{
    std::size_t variable = 0;
    std::uint32_t branch = 0;
    std::uint32_t leaf_in_branch = 0;
    std::size_t line = 0;
    std::int64_t start_ms = 0;
    std::int64_t end_ms = 0;
    std::int64_t period_ns = 0;
    std::int64_t first_step_ns = 0;
};

std::string format_runtime_parallel_conflict(const Scenario& scenario, SimTime group_origin,
                                             const RuntimeParallelSpanMeta& first,
                                             const RuntimeParallelSpanMeta& second,
                                             const parallel_conflict::ConflictHit& hit)
{
    const ScenarioVariable& first_var = scenario.variables[first.variable];
    const ScenarioVariable& second_var = scenario.variables[second.variable];
    const std::string& participant = scenario.participants[first_var.participant].name;
    const std::string_view real_io = first_var.source.empty() ? std::string_view(first_var.name) : std::string_view(first_var.source);
    const std::string var_desc = first_var.text == second_var.text
                                     ? first_var.text
                                     : first_var.text + " and " + second_var.text + " (same real I/O " + participant +
                                           "." + std::string(real_io) + ")";
    const auto format_loc = [](const RuntimeParallelSpanMeta& m) {
        std::string out = "branch " + std::to_string(m.branch) + "/leaf " + std::to_string(m.leaf_in_branch) +
                          " (line " + std::to_string(m.line) + ", requested ";
        if (m.start_ms == m.end_ms)
        {
            out += std::to_string(m.start_ms) + " ms";
        }
        else
        {
            out += std::to_string(m.start_ms) + ".." + std::to_string(m.end_ms) + " ms";
        }
        out += ")";
        return out;
    };

    std::string msg = "parallel conflict on " + var_desc + ": " + format_loc(first) + " and " + format_loc(second) +
                      " collide on ECU period P=" + detail::ms_text(SimTime{SimDuration{first.period_ns}}) +
                      " ms, first step f=" + detail::ms_text(SimTime{SimDuration{first.first_step_ns}}) +
                      " ms, origin G=" + detail::ms_text(group_origin) + " ms";
    if (hit.common_apply_ns)
    {
        msg += ", common reflected apply time " + detail::ms_text(SimTime{SimDuration{*hit.common_apply_ns}}) + " ms";
    }
    if (hit.suggested_next_start_ns)
    {
        msg += "; move the later write to start at >= " +
               detail::ms_text(SimTime{SimDuration{*hit.suggested_next_start_ns}}) +
               " ms (relative to the parallel block)";
    }
    return msg;
}

} // namespace

void ScenarioEngine::issue(std::optional<SimTime> window_end, bool observing)
{
    while (phase_ == Phase::Running && base_ && next_ < scenario_.steps.size())
    {
        if (!active_group_ && !scenario_.parallel_groups.empty())
        {
            if (const auto gi = scenario_.parallel_group_index(next_);
                gi && next_ == scenario_.parallel_groups[*gi].first_step)
            {
                const ScenarioParallelGroup& grp = scenario_.parallel_groups[*gi];
                std::optional<std::int64_t> group_start_ns;
                if (grp.at_ms)
                {
                    const auto rel_ns = parallel_conflict::checked_mul(*grp.at_ms, kNanosPerMilli);
                    group_start_ns = rel_ns ? parallel_conflict::checked_add(to_ns(origin_), *rel_ns) : std::nullopt;
                }
                else
                {
                    const auto rel_ns = parallel_conflict::checked_mul(grp.after_ms, kNanosPerMilli);
                    group_start_ns = rel_ns ? parallel_conflict::checked_add(to_ns(*base_), *rel_ns) : std::nullopt;
                }
                const auto fail_group_overflow = [&]() {
                    run_.code = "scenario-time-overflow";
                    run_.message = "parallel group at line " + std::to_string(grp.line) +
                                   " exceeds maximum virtual time (" + std::to_string(config::kMaxMillis) + " ms)";
                    run_.failed_file = grp.file;
                    run_.failed_line = grp.line;
                    run_.failed_name = grp.name;
                    run_.failed_call_stack = grp.call_stack;
                    run_.failed_at = now_;
                    if (*gi < run_.parallel_groups.size())
                    {
                        run_.parallel_groups[*gi].status = StepStatus::Failed;
                    }
                    independent_failure_established_ = true;
                    finish(ScenarioStatus::Failed);
                };
                if (!group_start_ns)
                {
                    fail_group_overflow();
                    return;
                }
                const SimTime G = SimTime{} + SimDuration(*group_start_ns);
                if (window_end && G > *window_end)
                {
                    break;
                }
                if (stop_at_ && G >= *stop_at_)
                {
                    break;
                }
                // Preflight parallel branches before any branch write is issued: a full conflict
                // scan requires known first steps for all active branch writes/motions/overlays.
                if (scenario_.has_peer_actions)
                {
                    if (observing)
                    {
                        const auto has_unknown_grid = [this](const auto& item) {
                            return !variables_[item.variable].peer_disconnected_at_bind &&
                                   !variable_first_step_ns(item.variable);
                        };
                        for (const ParallelStartEntry& entry : grp.start_order)
                        {
                            if (entry.leaf_index >= scenario_.steps.size())
                            {
                                continue;
                            }
                            const ScenarioStep& leaf = scenario_.steps[entry.leaf_index];
                            if (!leaf.skipped.empty())
                            {
                                continue;
                            }
                            const auto off_ns = parallel_conflict::checked_mul(entry.offset_ms, kNanosPerMilli);
                            const auto leaf_ns =
                                off_ns ? parallel_conflict::checked_add(*group_start_ns, *off_ns) : std::nullopt;
                            if (!leaf_ns)
                            {
                                fail_group_overflow();
                                return;
                            }
                            const SimTime leaf_time = SimTime{SimDuration{*leaf_ns}};
                            if (stop_at_ && leaf_time >= *stop_at_)
                            {
                                continue;
                            }
                            if (std::any_of(leaf.writes.begin(), leaf.writes.end(), has_unknown_grid) ||
                                std::any_of(leaf.motions.begin(), leaf.motions.end(), has_unknown_grid) ||
                                std::any_of(leaf.overlays.begin(), leaf.overlays.end(), has_unknown_grid))
                            {
                                // Wait until observe(p) and observe_extra(p) finish consuming all < p samples.
                                return;
                            }
                        }
                    }
                    for (const ParallelStartEntry& entry : grp.start_order)
                    {
                        if (entry.leaf_index >= scenario_.steps.size())
                        {
                            continue;
                        }
                        const ScenarioStep& leaf = scenario_.steps[entry.leaf_index];
                        if (!leaf.skipped.empty())
                        {
                            continue;
                        }
                        const auto off_ns = parallel_conflict::checked_mul(entry.offset_ms, kNanosPerMilli);
                        const auto leaf_ns =
                            off_ns ? parallel_conflict::checked_add(*group_start_ns, *off_ns) : std::nullopt;
                        if (!leaf_ns)
                        {
                            fail_group_overflow();
                            return;
                        }
                        const SimTime leaf_time = SimTime{SimDuration{*leaf_ns}};
                        if (stop_at_ && leaf_time >= *stop_at_)
                        {
                            continue;
                        }
                        const auto needs_preflight = [this](const auto& item) {
                            return variables_[item.variable].peer_disconnected_at_bind ||
                                   !variable_first_step_ns(item.variable);
                        };
                        if (std::any_of(leaf.writes.begin(), leaf.writes.end(), needs_preflight) ||
                            std::any_of(leaf.motions.begin(), leaf.motions.end(), needs_preflight) ||
                            std::any_of(leaf.overlays.begin(), leaf.overlays.end(), needs_preflight))
                        {
                            run_.steps[entry.leaf_index].start = leaf_time;
                            if (unusable(entry.leaf_index, leaf_time))
                            {
                                return;
                            }
                        }
                    }
                }
                if (!detail::parallel_group_fits_within_max_time(
                        scenario_, grp, *group_start_ns, tick_,
                        detail::FirstStepLookup{nullptr, &peer_first_step_},
                        /*require_observed_first_step=*/false, stop_at_))
                {
                    fail_group_overflow();
                    return;
                }
                {
                    // Re-check cross-branch reflection conflicts at concrete runtime origin G using each
                    // participant's observed actual first step before opening the group or issuing writes.
                    // Unusable variables (disconnected, schema mismatch, unobserved/negative first_step)
                    // are skipped here so unusable() reports scenario-write rather than substituting 0.
                    std::map<std::pair<std::size_t, std::string_view>, std::size_t> canonical_io_ids;
                    std::vector<parallel_conflict::Span> spans;
                    std::vector<RuntimeParallelSpanMeta> span_metas;
                    const auto intern_canonical_io = [&](std::size_t var_index) {
                        const ScenarioVariable& var = scenario_.variables[var_index];
                        const std::string_view real_io =
                            var.source.empty() ? std::string_view(var.name) : std::string_view(var.source);
                        const auto [it, inserted] =
                            canonical_io_ids.emplace(std::make_pair(var.participant, real_io), canonical_io_ids.size());
                        return it->second;
                    };
                    for (const ParallelStartEntry& entry : grp.start_order)
                    {
                        if (entry.leaf_index >= scenario_.steps.size())
                        {
                            continue;
                        }
                        const ScenarioStep& leaf = scenario_.steps[entry.leaf_index];
                        if (!leaf.skipped.empty())
                        {
                            continue;
                        }
                        const ParallelLeafRef ref = scenario_.parallel_leaf_ref(entry.leaf_index);
                        const std::size_t branch_zero =
                            ref.branch > 0 ? static_cast<std::size_t>(ref.branch - 1) : std::size_t{0};
                        const auto add_span = [&](std::size_t var_index, std::size_t entry_line,
                                                  std::int64_t length_ms) {
                            if (var_index >= scenario_.variables.size() || !variables_[var_index].problem.empty())
                            {
                                return;
                            }
                            const std::optional<std::int64_t> first_step_ns = variable_first_step_ns(var_index);
                            if (!first_step_ns)
                            {
                                return;
                            }
                            const std::int64_t period_ns =
                                detail::participant_effective_step_ns(scenario_, var_index, tick_);
                            if (period_ns <= 0)
                            {
                                return;
                            }
                            const std::int64_t start_ns = entry.offset_ms * kNanosPerMilli;
                            std::int64_t end_ns = (entry.offset_ms + length_ms) * kNanosPerMilli;
                            if (stop_at_)
                            {
                                const SimTime abs_start = SimTime{SimDuration{*group_start_ns + start_ns}};
                                if (!applies_before_stop(abs_start, var_index))
                                {
                                    return;
                                }
                                const SimTime abs_end = SimTime{SimDuration{*group_start_ns + end_ns}};
                                if (!applies_before_stop(abs_end, var_index))
                                {
                                    const std::int64_t stop_ns = to_ns(*stop_at_);
                                    const std::int64_t last_step_ns =
                                        *first_step_ns + ((stop_ns - 1 - *first_step_ns) / period_ns) * period_ns;
                                    end_ns = std::max(start_ns, last_step_ns - *group_start_ns);
                                }
                            }
                            const std::size_t item_id = span_metas.size();
                            span_metas.push_back(RuntimeParallelSpanMeta{
                                var_index, ref.branch, ref.leaf, entry_line > 0 ? entry_line : leaf.line,
                                entry.offset_ms, entry.offset_ms + length_ms, period_ns, *first_step_ns});
                            spans.push_back(parallel_conflict::Span{
                                intern_canonical_io(var_index), branch_zero, start_ns, end_ns, period_ns, item_id,
                                *first_step_ns});
                        };
                        for (const ScenarioWrite& w : leaf.writes)
                        {
                            add_span(w.variable, w.line, 0);
                        }
                        for (const ScenarioMotion& m : leaf.motions)
                        {
                            add_span(m.variable, m.line, m.length_ms);
                        }
                        for (const ScenarioOverlay& ov : leaf.overlays)
                        {
                            add_span(ov.variable, ov.line, 0);
                        }
                    }
                    if (spans.size() >= 2)
                    {
                        const parallel_conflict::ScanResult scan = parallel_conflict::scan_parent_conflicts(
                            std::move(spans), *group_start_ns, /*phase_step_ns=*/0);
                        if (scan.error == parallel_conflict::ScanResult::Error::Overflow)
                        {
                            fail_group_overflow();
                            return;
                        }
                        for (const parallel_conflict::ConflictHit& hit : scan.hits)
                        {
                            if (hit.verdict == parallel_conflict::Verdict::Safe ||
                                hit.first_item >= span_metas.size() || hit.second_item >= span_metas.size())
                            {
                                continue;
                            }
                            run_.code = "scenario-parallel-conflict";
                            run_.message = format_runtime_parallel_conflict(
                                scenario_, G, span_metas[hit.first_item], span_metas[hit.second_item], hit);
                            run_.failed_file = grp.file;
                            run_.failed_line = grp.line;
                            run_.failed_name = grp.name;
                            run_.failed_call_stack = grp.call_stack;
                            run_.failed_at = now_;
                            if (*gi < run_.parallel_groups.size())
                            {
                                run_.parallel_groups[*gi].status = StepStatus::Failed;
                            }
                            independent_failure_established_ = true;
                            finish(ScenarioStatus::Failed);
                            return;
                        }
                    }
                }
                const SimTime join = SimTime{} + SimDuration(*group_start_ns + grp.length_ms * kNanosPerMilli);
                active_group_ = *gi;
                active_group_origin_ = G;
                active_group_join_ = join;
                if (*gi < run_.parallel_groups.size())
                {
                    run_.parallel_groups[*gi].origin = G;
                    run_.parallel_groups[*gi].join = join;
                }
                max_parallel_join_ = max_parallel_join_ ? std::max(*max_parallel_join_, join) : join;
            }
        }
        if (active_group_)
        {
            const ScenarioParallelGroup& grp = scenario_.parallel_groups[*active_group_];
            const std::size_t group_end = grp.first_step + grp.step_count;
            while (phase_ == Phase::Running && next_ < group_end)
            {
                const std::size_t row = next_ - grp.first_step;
                if (row >= grp.start_order.size())
                {
                    next_ = group_end;
                    break;
                }
                const ParallelStartEntry& entry = grp.start_order[row];
                const SimTime leaf_time = active_group_origin_ + std::chrono::milliseconds(entry.offset_ms);
                if (window_end && leaf_time > *window_end)
                {
                    return;
                }
                if (stop_at_ && leaf_time >= *stop_at_)
                {
                    return;
                }
                ++next_;
                issue_step(entry.leaf_index, leaf_time, /*update_base=*/false);
            }
            if (phase_ != Phase::Running)
            {
                return;
            }
            if (next_ == group_end)
            {
                base_ = active_group_join_;
                max_parallel_join_ =
                    max_parallel_join_ ? std::max(*max_parallel_join_, active_group_join_) : active_group_join_;
                active_group_.reset();
                if (done_ == run_.steps.size() && writes_drained() && next_ == scenario_.steps.size() &&
                    (!max_parallel_join_ || std::max(now_, origin_) >= *max_parallel_join_) &&
                    (!end_ms_ || (std::max(now_, origin_) >= *end_ms_ && sent_.empty())))
                {
                    finish(ScenarioStatus::Passed);
                    return;
                }
            }
            continue;
        }
        const std::size_t index = next_;
        const ScenarioStep& step = scenario_.steps[index];
        std::optional<std::int64_t> step_start_ns;
        if (step.at_ms)
        {
            const auto rel_ns = parallel_conflict::checked_mul(*step.at_ms, kNanosPerMilli);
            step_start_ns = rel_ns ? parallel_conflict::checked_add(to_ns(origin_), *rel_ns) : std::nullopt;
        }
        else
        {
            const auto rel_ns = parallel_conflict::checked_mul(step.after_ms, kNanosPerMilli);
            step_start_ns = rel_ns ? parallel_conflict::checked_add(to_ns(*base_), *rel_ns) : std::nullopt;
        }
        if (!step_start_ns)
        {
            independent_failure_established_ = true;
            fail(index, now_, "scenario-time-overflow",
                 "step at line " + std::to_string(step.line) + " exceeds maximum virtual time (" +
                     std::to_string(config::kMaxMillis) + " ms)");
            return;
        }
        const SimTime time = SimTime{SimDuration{*step_start_ns}};
        if (stop_at_ && time >= *stop_at_)
        {
            // Later relative steps depend on this step; they must not use the previous base.
            // A suffix of steps already known to be skipped has no work and does not extend a
            // scenario past its last actual step, even if its nominal time is beyond the stop.
            // Parallel groups retain their planned join G + L and are not fast-forwarded past stop.
            const bool has_later_parallel = std::any_of(
                scenario_.parallel_groups.begin(), scenario_.parallel_groups.end(),
                [this](const ScenarioParallelGroup& grp) { return grp.first_step >= next_; });
            const auto first = scenario_.steps.begin() + static_cast<std::ptrdiff_t>(next_);
            if (!has_later_parallel &&
                std::all_of(first, scenario_.steps.end(), [](const ScenarioStep& s) { return !s.skipped.empty(); }))
            {
                // Use the normal skipped path: it records nominal start/end and notifies the
                // observer, without waiting for these steps to occur in the simulation.
                while (phase_ == Phase::Running && next_ < scenario_.steps.size())
                {
                    const std::size_t skipped = next_++;
                    const ScenarioStep& item = scenario_.steps[skipped];
                    const SimTime nominal = item.at_ms ? (origin_ + std::chrono::milliseconds(*item.at_ms))
                                                       : *base_ + std::chrono::milliseconds(item.after_ms);
                    issue_step(skipped, nominal);
                }
            }
            break;
        }
        if (step.skipped.empty() && detail::is_peer_action(step.kind))
        {
            // Peer lifecycle steps act as sequential barriers: never issue during observation,
            // before their due time, or while any earlier step is still open.
            if (observing || now_ < time || done_ != index)
            {
                return;
            }
            if (step.kind == StepKind::Stop)
            {
                stopping_ = step.ecu;
                for (const Write& ticket : sent_)
                {
                    const bool touches_target = std::any_of(
                        ticket.writes.begin(), ticket.writes.end(), [this](const ScenarioWrite& w) {
                            return scenario_.participants[scenario_.variables[w.variable].participant].name ==
                                   stopping_;
                        });
                    if (touches_target)
                    {
                        return;
                    }
                }
            }
            const bool submit_now = !run_.steps[index].start.has_value();
            if (submit_now)
            {
                run_.steps[index].start = now_;
                started(index);
            }
            const PeerActionResult result = port_.peer_action(step, submit_now);
            switch (result.status)
            {
            case PeerActionStatus::Pending:
                return;
            case PeerActionStatus::Failure:
                fail(index, now_, "scenario-peer",
                     result.reason.empty() ? std::string("peer action failed") : result.reason, {},
                     /*allow_tail=*/false, /*independent_failure=*/true);
                return;
            case PeerActionStatus::Cancelled:
                // Unresolved cancellation cannot pass and does not retire target state.
                finish(ScenarioStatus::Incomplete);
                return;
            case PeerActionStatus::Success:
                if (step.kind == StepKind::Stop)
                {
                    retire_peer(step.ecu);
                    if (phase_ != Phase::Running)
                    {
                        return;
                    }
                }
                else if (step.kind == StepKind::Start)
                {
                    observe_started_peer_before_p(step.ecu, now_);
                    if (phase_ != Phase::Running)
                    {
                        return;
                    }
                }
                ++next_;
                // Completion is observed on this tick; end at the next writable tick boundary.
                base_ = next_tick_after(now_);
                pass(index, now_, *base_);
                continue;
            }
            return;
        }
        if (scenario_.has_peer_actions && (observing || (window_end && time > *window_end)))
        {
            const auto unknown_grid = [this](const auto& item) {
                return !variables_[item.variable].peer_disconnected_at_bind && !variable_first_step_ns(item.variable);
            };
            if (std::any_of(step.writes.begin(), step.writes.end(), unknown_grid) ||
                std::any_of(step.motions.begin(), step.motions.end(), unknown_grid) ||
                std::any_of(step.overlays.begin(), step.overlays.end(), unknown_grid))
            {
                return;
            }
        }
        ++next_;
        issue_step(index, time);
    }
}

bool ScenarioEngine::unusable(std::size_t index, SimTime time)
{
    const ScenarioStep& step = scenario_.steps[index];
    std::vector<std::pair<std::size_t, bool>> used; // the variable, and whether the step writes it
    const auto consider_write = [&](std::size_t var) {
        // Check stopped peers (in lifecycle scenarios) and unobserved or negative first_step before
        // stop_at_ filtering so stopped or unobserved late-joining participants are never silently
        // skipped or treated as 0-origin.
        if ((scenario_.has_peer_actions && variables_[var].peer_disconnected_at_bind) || !variable_first_step_ns(var) ||
            applies_before_stop(time, var))
        {
            used.emplace_back(var, true);
        }
    };
    for (const auto& w : step.writes)
    {
        consider_write(w.variable);
    }
    for (const auto& r : step.motions)
    {
        consider_write(r.variable);
    }
    for (const auto& o : step.overlays)
    {
        consider_write(o.variable);
    }
    for (const auto& c : step.conditions)
    {
        used.emplace_back(c.variable, false);
        for (const auto& comp : c.all)
        {
            if (comp.rhs_variable)
            {
                used.emplace_back(*comp.rhs_variable, false);
            }
        }
    }
    for (const auto& c : step.if_conditions)
    {
        used.emplace_back(c.variable, false);
        for (const auto& comp : c.all)
        {
            if (comp.rhs_variable)
            {
                used.emplace_back(*comp.rhs_variable, false);
            }
        }
    }
    for (const auto& [v, writes] : used)
    {
        if (scenario_.has_peer_actions && variables_[v].peer_disconnected_at_bind)
        {
            fail(index, now_, "scenario-peer",
                 "cannot access " + scenario_.variables[v].text + " while its ECU is stopped", {},
                 /*allow_tail=*/false, /*independent_failure=*/true);
            return true;
        }
        std::string problem = variables_[v].problem;
        bool first_step_problem = false;
        if (problem.empty() && writes && !variable_first_step_ns(v))
        {
            first_step_problem = true;
            const std::size_t p = scenario_.variables[v].participant;
            const std::string& participant = scenario_.participants[p].name;
            if (p < peer_first_step_.size() && peer_first_step_[p].has_value() && *peer_first_step_[p] < SimTime{})
            {
                problem = "participant '" + participant + "' has an invalid negative first step time (" +
                          detail::ms_text(*peer_first_step_[p]) + " ms)";
            }
            else
            {
                problem = "participant '" + participant + "' has no observed first step time yet";
            }
        }
        if (!problem.empty())
        {
            TimelineFailure failure;
            if (writes)
            {
                const auto set = std::find_if(step.writes.begin(), step.writes.end(),
                                              [variable = v](const ScenarioWrite& w) { return w.variable == variable; });
                // Nothing was sent: the one write the step could not make.
                failure.writes.push_back(TimelineFailedWrite{
                    v, time, set == step.writes.end() ? std::nullopt : std::optional<control::Value>(set->value),
                    std::nullopt, false, problem});
                failure.write = 0;
            }
            else
            {
                const auto& condList = step.conditions.empty() ? step.if_conditions : step.conditions;
                for (std::size_t c = 0; c < condList.size(); ++c)
                {
                    const ScenarioCondition& cond = condList[c];
                    const bool usesVar =
                        cond.variable == v ||
                        std::any_of(cond.all.begin(), cond.all.end(),
                                    [variable = v](const ScenarioComparison& comp) { return comp.rhs_variable == variable; });
                    if (usesVar)
                    {
                        TimelineFailedCondition fc{c, std::nullopt, std::nullopt};
                        if (cond.availability.has_value())
                        {
                            const Variable& lhs = variables_[cond.variable];
                            fc.expected_availability = cond.availability;
                            if (lhs.peer_disconnected_at_bind)
                            {
                                fc.availability_reason = AvailabilityReason::Disconnected;
                            }
                            else if (!lhs.problem.empty() || !lhs.availability_supported)
                            {
                                fc.availability_reason = AvailabilityReason::NotReported;
                            }
                            else if (lhs.disconnected_at)
                            {
                                fc.availability_reason = AvailabilityReason::Disconnected;
                            }
                            else if (!lhs.observed_availability)
                            {
                                fc.availability_reason = AvailabilityReason::NoSampleYet;
                            }
                            else
                            {
                                fc.actual_availability = lhs.observed_availability;
                                fc.availability_ms = lhs.availability_time;
                                fc.availability_since_ms = lhs.availability_since_time;
                                if (*lhs.observed_availability != *cond.availability)
                                {
                                    fc.availability_reason = AvailabilityReason::Mismatch;
                                }
                                else if (!cond.all.empty() &&
                                         (!lhs.value.has_value() || !lhs.value_time || !lhs.availability_since_time ||
                                          *lhs.value_time < *lhs.availability_since_time))
                                {
                                    fc.availability_reason = AvailabilityReason::NoValueSinceAvailability;
                                }
                            }
                        }
                        if (cond.transition.has_value())
                        {
                            const Variable& lhs = variables_[cond.variable];
                            fc.expected_transition = cond.transition;
                            if (lhs.peer_disconnected_at_bind || lhs.disconnected_at)
                            {
                                fc.transition_reason = TransitionReason::Disconnected;
                            }
                            else
                            {
                                fc.transition_reason = TransitionReason::NoPriorSample;
                            }
                        }
                        for (const ScenarioComparison& comp : cond.all)
                        {
                            if (comp.rhs_variable &&
                                std::none_of(fc.compared.begin(), fc.compared.end(),
                                             [rhs = *comp.rhs_variable](const TimelineComparedValue& cv) {
                                                 return cv.variable == rhs;
                                             }))
                            {
                                fc.compared.push_back(TimelineComparedValue{*comp.rhs_variable, std::nullopt, std::nullopt});
                            }
                        }
                        failure.conditions.push_back(std::move(fc));
                    }
                }
            }
            if (first_step_problem || !variables_[v].peer_disconnected_at_bind)
            {
                independent_failure_established_ = true;
            }
            fail(index, time, writes ? "scenario-write" : "scenario-failed",
                 scenario_.variables[v].text + " cannot be " + (writes ? "written" : "read") + ": " + problem,
                 std::move(failure));
            return true;
        }
    }
    return false;
}

void ScenarioEngine::issue_step(std::size_t index, SimTime time, bool update_base)
{
    const ScenarioStep& step = scenario_.steps[index];
    run_.steps[index].start = time;
    if (!step.skipped.empty())
    {
        // Nothing to do. It ends after the time its text says (0 for a set or a wait), and the
        // next step counts from there, as in a configuration where the step runs. No `at`: it
        // was decided before the run, not at a time of the simulation.
        run_.steps[index].end = time + std::chrono::milliseconds(step.skipped_ms);
        if (update_base)
        {
            base_ = run_.steps[index].end;
        }
        ++done_;
        bool defer_notify = false;
        if (run_.steps[index].parallel.active())
        {
            const auto gi = scenario_.parallel_group_index(index);
            const std::size_t limit = gi ? scenario_.parallel_groups[*gi].first_step : index;
            defer_notify =
                std::any_of(to_send_.begin(), to_send_.end(), [limit](const Write& w) { return w.step < limit; }) ||
                std::any_of(lines_->active_motions.begin(), lines_->active_motions.end(),
                            [this, limit](std::size_t mi) { return motions_[mi].step < limit; });
        }
        if (defer_notify)
        {
            lines_->deferred_skipped_steps.push_back(index);
        }
        else if (on_step_)
        {
            on_step_(run_.steps[index]);
        }
        if (done_ == run_.steps.size() && writes_drained() && !active_group_ &&
            (!max_parallel_join_ || std::max(now_, origin_) >= *max_parallel_join_) &&
            (!end_ms_ || (std::max(now_, origin_) >= *end_ms_ && sent_.empty())))
        {
            finish(ScenarioStatus::Passed);
        }
        return;
    }
    if (unusable(index, time))
    {
        return;
    }
    {
        // Guard active writes, overlays, and motions against exceeding config::kMaxMillis after
        // reflecting onto each ECU's actual step grid (keeping wait_until/hold_for_ms checked only
        // against int64_t overflow so an early-resolving wait near kMaxMillis still runs).
        const std::int64_t abs_start_ns = to_ns(time);
        const auto fits_target_at = [&](std::size_t var, std::int64_t req_ns) noexcept -> bool {
            const auto first_ns = variable_first_step_ns(var);
            if (!first_ns)
            {
                return true;
            }
            const SimDuration period = step_of(var);
            if (stop_at_ && !detail::applies_before_stop(SimTime{SimDuration{req_ns}}, period,
                                                         SimTime{SimDuration{*first_ns}}, stop_at_))
            {
                return true;
            }
            return parallel_conflict::checked_step_at_or_after(req_ns, *first_ns, period.count()).has_value();
        };
        bool overflows = false;
        for (const ScenarioWrite& w : step.writes)
        {
            if (!fits_target_at(w.variable, abs_start_ns))
            {
                overflows = true;
                break;
            }
        }
        for (const ScenarioOverlay& ov : step.overlays)
        {
            if (!overflows && !fits_target_at(ov.variable, abs_start_ns))
            {
                overflows = true;
                break;
            }
        }
        for (const ScenarioMotion& m : step.motions)
        {
            const auto len_ns = parallel_conflict::checked_mul(m.length_ms, kNanosPerMilli);
            const auto end_ns = len_ns ? parallel_conflict::checked_add(abs_start_ns, *len_ns) : std::nullopt;
            if (!end_ns || !fits_target_at(m.variable, abs_start_ns) || !fits_target_at(m.variable, *end_ns))
            {
                overflows = true;
                break;
            }
        }
        if (overflows)
        {
            independent_failure_established_ = true;
            fail(index, now_, "scenario-time-overflow",
                 "step at line " + std::to_string(step.line) + " exceeds maximum virtual time (" +
                     std::to_string(config::kMaxMillis) + " ms)");
            return;
        }
    }
    switch (step.kind)
    {
    case StepKind::Start:
    case StepKind::Stop:
        fail(index, time, "scenario-peer", "peer actions must be sequential", {}, /*allow_tail=*/false,
             /*independent_failure=*/true);
        return;
    case StepKind::Set:
    {
        // Group writes by the ECU step that applies them so writes for strictly-future ECU steps
        // are not sent prematurely before a pending failure check at an earlier tick.
        std::vector<Write> groups;
        for (std::size_t i = 0; i < step.writes.size(); ++i)
        {
            const ScenarioWrite& w = step.writes[i];
            const SimTime due = variable_applied_step(time, w.variable);
            auto it = std::find_if(groups.begin(), groups.end(), [due](const Write& g) { return g.due_at == due; });
            if (it == groups.end())
            {
                Write g;
                g.step = index;
                g.at = time;
                g.due_at = due;
                groups.push_back(std::move(g));
                it = groups.end() - 1;
            }
            it->writes.push_back(w);
            it->parts.push_back(i);
        }
        std::stable_sort(groups.begin(), groups.end(), [](const Write& a, const Write& b) { return a.due_at < b.due_at; });
        open_writes_[index] = groups.size();
        for (Write& g : groups)
        {
            to_send_.push_back(std::move(g));
        }
        if (!step.if_conditions.empty())
        {
            pending_conditions_.push_back(PendingCondition{index, time});
        }
        run_.steps[index].end = time;
        if (update_base)
        {
            base_ = time;
        }
        break;
    }
    case StepKind::Dither:
    {
        // Group overlay targets by the ECU step that applies them (same deferral rule as Set).
        std::vector<Write> groups;
        for (std::size_t i = 0; i < step.overlays.size(); ++i)
        {
            const SimTime due = variable_applied_step(time, step.overlays[i].variable);
            auto it = std::find_if(groups.begin(), groups.end(), [due](const Write& g) { return g.due_at == due; });
            if (it == groups.end())
            {
                Write g;
                g.step = index;
                g.at = time;
                g.due_at = due;
                g.dither = true;
                groups.push_back(std::move(g));
                it = groups.end() - 1;
            }
            it->parts.push_back(i);
        }
        std::stable_sort(groups.begin(), groups.end(), [](const Write& a, const Write& b) { return a.due_at < b.due_at; });
        open_writes_[index] = groups.size();
        for (Write& g : groups)
        {
            to_send_.push_back(std::move(g));
        }
        run_.steps[index].end = time;
        if (update_base)
        {
            base_ = time;
        }
        break;
    }
    case StepKind::Ramp:
    case StepKind::Wave:
    {
        std::int64_t longest = 0;
        SimTime lastApplied = time; // the latest step of an ECU that applies an end value
        for (const ScenarioMotion& r : step.motions)
        {
            Motion motion;
            motion.step = index;
            motion.motion = r;
            motion.part = static_cast<std::size_t>(&r - step.motions.data());
            motion.from_time = time;
            motion.period = scenario_.participants[scenario_.variables[r.variable].participant].step;
            if (motion.period <= SimDuration::zero())
            {
                motion.period = tick_;
            }
            // One write per period before the end, and the last one at the end (overflow-safe).
            const std::int64_t over = r.length_ms * kNanosPerMilli;
            const std::int64_t period_ns = motion.period.count();
            const std::int64_t over_steps = over / period_ns + (over % period_ns == 0 ? 0 : 1);
            open_writes_[index] += static_cast<std::size_t>(over_steps) + 1;
            // The ECU's first step at or after the end applies the end value (overflow-safe).
            constexpr std::int64_t kMax = std::numeric_limits<std::int64_t>::max();
            const auto end_ns = parallel_conflict::checked_add(to_ns(time), over, kMax);
            const auto first_step_ns = variable_first_step_ns(r.variable);
            const auto reflected =
                (end_ns && first_step_ns)
                    ? parallel_conflict::checked_step_at_or_after(*end_ns, *first_step_ns, period_ns, kMax)
                    : std::nullopt;
            lastApplied = std::max(lastApplied, reflected ? SimTime{SimDuration{*reflected}} : SimTime{SimDuration{kMax}});
            const std::size_t motion_index = motions_.size();
            motions_.push_back(std::move(motion));
            lines_->placed.emplace_back();
            lines_->active_motions.push_back(motion_index);
            longest = std::max(longest, r.length_ms);
        }
        run_.steps[index].end = time + std::chrono::milliseconds(longest);
        if (update_base)
        {
            base_ = run_.steps[index].end;
        }
        if (!step.conditions.empty())
        {
            // The expect beside it: true at every sample from T up to the step that applies the
            // end value (E, or the ECU's next step if E is between two), and one more thing that
            // decides the step.
            Watch watch;
            watch.step = index;
            watch.from = time;
            watch.until = lastApplied;
            watch.hold = true;
            watch.beside = true;
            populate_watch_participants(watch, step);
            watches_.push_back(std::move(watch));
            if (record_ != nullptr)
            {
                record_->watch(index, TimelineRecord::Watch{WatchMode::During, watches_.back().from, watches_.back().until});
            }
            ++open_writes_[index];
        }
        break;
    }
    case StepKind::Expect:
    case StepKind::WaitUntil:
    {
        Watch watch;
        watch.step = index;
        watch.from = time;
        if (step.within_ms)
        {
            watch.until = time + std::chrono::milliseconds(*step.within_ms);
            if (update_base)
            {
                base_.reset(); // known when it becomes true
            }
        }
        else if (step.hold_for_ms)
        {
            watch.until = time + std::chrono::milliseconds(*step.hold_for_ms);
            watch.hold = true;
            run_.steps[index].end = *watch.until;
            if (update_base)
            {
                base_ = *watch.until;
            }
        }
        else
        {
            run_.steps[index].end = time;
            if (update_base)
            {
                base_ = time;
            }
        }
        populate_watch_participants(watch, step);
        watches_.push_back(std::move(watch));
        if (record_ != nullptr)
        {
            const Watch& added = watches_.back();
            record_->watch(index, TimelineRecord::Watch{!added.until ? WatchMode::At : added.hold ? WatchMode::Always : WatchMode::Once,
                                                        added.from, added.until});
        }
        break;
    }
    case StepKind::ExpectCan:
    {
        CanWatch watch;
        watch.step = index;
        watch.from = time;
        watch.until = time + std::chrono::milliseconds(step.within_ms.value_or(0));
        if (update_base)
        {
            base_.reset(); // known when a matching message satisfies the expectation
        }
        can_watches_.push_back(std::move(watch));
        if (record_ != nullptr)
        {
            record_->watch(index, TimelineRecord::Watch{WatchMode::Once, time, time + std::chrono::milliseconds(step.within_ms.value_or(0))});
        }
        break;
    }
    }
}

void ScenarioEngine::populate_watch_participants(Watch& watch, const ScenarioStep& step) const
{
    if (scenario_.samples != ScenarioSamples::EveryStep)
    {
        return;
    }
    const auto add_participant = [&](std::size_t var_index) {
        if (var_index >= scenario_.variables.size())
        {
            return;
        }
        const std::size_t participant = scenario_.variables[var_index].participant;
        if (std::none_of(watch.participants.begin(), watch.participants.end(),
                         [participant](const WatchParticipantState& wp) { return wp.participant == participant; }))
        {
            WatchParticipantState wp;
            wp.participant = participant;
            watch.participants.push_back(wp);
        }
    };
    for (const ScenarioCondition& condition : step.conditions)
    {
        if (condition.all.empty() && !condition.transition.has_value())
        {
            continue;
        }
        add_participant(condition.variable);
        for (const ScenarioComparison& comp : condition.all)
        {
            if (comp.rhs_variable)
            {
                add_participant(*comp.rhs_variable);
            }
        }
    }
}

void ScenarioEngine::started(std::size_t index)
{
    ScenarioStepRun& step = run_.steps[index];
    if (step.status == StepStatus::NotRun)
    {
        step.status = StepStatus::Running;
        if (on_step_)
        {
            on_step_(step);
        }
    }
}

void ScenarioEngine::pass(std::size_t index, SimTime at, SimTime end)
{
    started(index);
    ScenarioStepRun& step = run_.steps[index];
    step.status = StepStatus::Passed;
    step.at = at;
    step.end = end;
    ++done_;
    if (on_step_)
    {
        on_step_(step);
    }
    if (done_ == run_.steps.size() && writes_drained() && !active_group_ &&
        (!max_parallel_join_ || now_ >= *max_parallel_join_) &&
        (!end_ms_ || (now_ >= *end_ms_ && sent_.empty())))
    {
        finish(ScenarioStatus::Passed);
    }
}

void ScenarioEngine::fail(std::size_t index, SimTime at, std::string code, std::string message, TimelineFailure failure,
                          bool allow_tail, std::optional<bool> independent_failure)
{
    const std::size_t failedLine = failed_line_for(scenario_.steps[index], failure);
    StepFailure detail = detail::describe_failure(scenario_, scenario_.steps[index], failure);
    if (record_ != nullptr)
    {
        record_->failed(index, std::move(failure));
    }
    started(index);
    ScenarioStepRun& step = run_.steps[index];
    step.status = StepStatus::Failed;
    step.at = at;
    run_.failed_at = at;
    step.failed_line = failedLine;
    if (step.kind == StepKind::WaitUntil || scenario_.steps[index].within_ms)
    {
        step.end.reset();
    }
    step.code = std::move(code);
    step.message = std::move(message);
    step.failure = std::move(detail);
    if (on_step_)
    {
        on_step_(step);
    }
    if (independent_failure.value_or(allow_tail))
    {
        independent_failure_established_ = true;
    }
    if (allow_tail && record_ != nullptr && record_after_fail_.has_value())
    {
        begin_failing_tail(at);
        return;
    }
    finish(ScenarioStatus::Failed);
}

void ScenarioEngine::incomplete_observation(std::size_t index, SimTime at, std::string code, std::string message)
{
    started(index);
    run_.code = code;
    run_.message = message;
    ScenarioStepRun& step = run_.steps[index];
    step.at = at;
    step.code = std::move(code);
    step.message = std::move(message);
    finish(ScenarioStatus::Incomplete);
}

void ScenarioEngine::finish(ScenarioStatus status)
{
    phase_ = Phase::Over;
    run_.status = status;
    pending_conditions_.clear();
    detail::finalize_open_steps(run_);
    detail::finalize_parallel_groups(run_, scenario_, std::max(now_, origin_), lines_->deferred_skipped_steps);
    if (record_ != nullptr && !record_closed_)
    {
        // Not looked at, and nothing is decided by them any more: for the record (close_record()).
        for (std::size_t i = 0; i < samples_.size(); ++i)
        {
            for (auto& sample : samples_[i])
            {
                left_.emplace_back(i, std::move(sample));
            }
        }
        for (std::size_t i = 0; i < extra_samples_.size(); ++i)
        {
            for (auto& sample : extra_samples_[i])
            {
                extra_left_.emplace_back(i, std::move(sample));
            }
        }
        if (uses_availability_)
        {
            for (std::size_t i = 0; i < availabilities_.size(); ++i)
            {
                for (auto& avail : availabilities_[i])
                {
                    avail_left_.emplace_back(i, std::move(avail));
                }
            }
            for (std::size_t i = 0; i < disconnects_.size(); ++i)
            {
                for (const SimTime t_disc : disconnects_[i])
                {
                    disconnect_left_.emplace_back(i, t_disc);
                }
            }
        }
    }
    to_send_.clear();
    motions_.clear();
    lines_->placed.clear();
    lines_->active_motions.clear();
    lines_->deferred_skipped_steps.clear();
    lines_->pending_due_steps.clear();
    lines_->pending_due_cursor = 0;
    sent_.clear();
    watches_.clear();
    can_watches_.clear();
    can_observations_.clear();
    stopping_ = {};
    base_.reset();
    active_group_.reset();
    samples_.clear();
    samples_.resize(scenario_.participants.size());
    availabilities_.clear();
    availabilities_.resize(scenario_.participants.size());
    disconnects_.clear();
    disconnects_.resize(scenario_.participants.size());
    extra_samples_.clear();
    extra_samples_.resize(extra_participants_.size());
}

} // namespace vehicle_sil::scenario
