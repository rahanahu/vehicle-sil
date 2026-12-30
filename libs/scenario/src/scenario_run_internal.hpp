// SPDX-License-Identifier: MIT
//
// Shared internal state and helpers for the ScenarioEngine translation units:
// - scenario_run.cpp: orchestrator, public lifecycle, ScenarioRun status helpers, time grid
// - scenario_run_steps.cpp: step progression state machine
// - scenario_run_writes.cpp: input lines, dithers, write batching, and write-result judgment
// - scenario_run_observe.cpp: sample observation and Watch condition evaluation
// - scenario_run_record.cpp: post-failure tail recording and timeline closure
#pragma once

#include "scenario_failure.hpp"
#include "scenario_parallel_conflict.hpp"
#include "vehicle_sil/scenario/detail/scenario_line.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <vector>

namespace vehicle_sil::scenario {

struct ScenarioEngine::Lines
{
    std::vector<detail::Line> lines;                       ///< per variable of the scenario
    std::vector<std::optional<detail::LineMotion>> placed; ///< per motion of motions_; empty until its time
    /// Indices into motions_ that still have ungenerated writes, in strictly ascending registration order.
    std::vector<std::size_t> active_motions;
    /// Per variable: the dither that is on its line (the line's overlay is its shape), or null.
    std::vector<const ScenarioOverlay*> dither;
    /// The variables that the scenario ever puts a dither on, in the order of Scenario::variables.
    std::vector<std::size_t> dithered;
    /// Skipped parallel leaf indices whose `on_step_` notification is deferred until earlier
    /// unsubmitted writes in the same window are accepted by `submit()` / `taken_at_once()`.
    std::vector<std::size_t> deferred_skipped_steps;
    /// Step indices of writes moved from `to_send_`/`active_motions` into `submit()`'s local `due`
    /// batch that have not yet been handed to `port_.write()` (slice `[pending_due_cursor, end)`).
    std::vector<std::size_t> pending_due_steps;
    std::size_t pending_due_cursor = 0;
};

struct ScenarioEngine::TransitionEval
{
    bool ok = true;
    std::optional<Transition> expected{};
    std::optional<control::Value> actual{};
    std::optional<SimTime> sample_ms{};
    std::optional<control::Value> previous{};
    std::optional<SimTime> previous_sample_ms{};
    std::optional<TransitionReason> reason{};
};

/// Sparse per-variable consecutive-sample history allocated ONLY when `scenario.uses_transitions()`.
struct ScenarioEngine::TransitionState
{
    struct SamplePoint
    {
        control::Value value{};
        SimTime time{};
        std::uint64_t seq = 0;
        std::uint64_t gen = 0;
    };
    enum class Invalidation : std::uint8_t
    {
        None = 0,
        GenerationReset,
        SequenceGap,
        Disconnected,
    };
    struct Entry
    {
        std::size_t variable = 0;
        std::size_t participant = 0;
        std::optional<SamplePoint> prev{};
        std::optional<SamplePoint> curr{};
        Invalidation invalidation = Invalidation::None;
        std::uint64_t generation = 1;
        bool had_sample = false;
    };
    std::vector<Entry> entries{}; ///< Only variables referenced by non-skipped transition conditions.
    std::vector<std::pair<std::size_t, TransitionEval>> watch_evals{}; ///< Last in-window eval keyed by step index.

    [[nodiscard]] Entry* find(std::size_t var) noexcept
    {
        for (Entry& e : entries)
        {
            if (e.variable == var)
            {
                return &e;
            }
        }
        return nullptr;
    }
    [[nodiscard]] const Entry* find(std::size_t var) const noexcept
    {
        for (const Entry& e : entries)
        {
            if (e.variable == var)
            {
                return &e;
            }
        }
        return nullptr;
    }
};

namespace detail {

constexpr std::int64_t kNanosPerMilli = 1'000'000;

[[nodiscard]] inline constexpr bool is_peer_action(StepKind kind) noexcept
{
    return kind == StepKind::Start || kind == StepKind::Stop;
}

[[nodiscard]] inline SimTime at_ms(std::int64_t ms) noexcept
{
    return SimTime{} + std::chrono::milliseconds(ms);
}

/// Smallest `first_step_ns + n * period_ns` (`n >= 0`) strictly greater than `from_exclusive_ns`,
/// checked against `cap` (`first_step_ns >= 0`, `period_ns > 0`, `cap >= 0`).
/// `from_exclusive_ns` may be negative (e.g. -1 at start), returning `first_step_ns` if `<= cap`.
[[nodiscard]] inline std::optional<std::int64_t> checked_first_step_after_ns(
    std::int64_t from_exclusive_ns, std::int64_t first_step_ns, std::int64_t period_ns,
    std::int64_t cap = std::numeric_limits<std::int64_t>::max()) noexcept
{
    if (first_step_ns < 0 || period_ns <= 0 || cap < 0)
    {
        return std::nullopt;
    }
    if (from_exclusive_ns < first_step_ns)
    {
        return first_step_ns <= cap ? std::optional<std::int64_t>(first_step_ns) : std::nullopt;
    }
    const std::int64_t rem = (from_exclusive_ns - first_step_ns) % period_ns;
    const std::int64_t add = period_ns - rem;
    return parallel_conflict::checked_add(from_exclusive_ns, add, cap);
}

/// True when `t_ns` falls on the ECU step grid `first_step_ns + n * period_ns` (`n >= 0`).
[[nodiscard]] inline bool is_on_step_grid_ns(std::int64_t t_ns, std::int64_t first_step_ns,
                                             std::int64_t period_ns) noexcept
{
    return first_step_ns >= 0 && period_ns > 0 && t_ns >= first_step_ns &&
           (t_ns - first_step_ns) % period_ns == 0;
}

/// Largest `first_step_ns + n * period_ns` (`n >= 0`) less than or equal to `t_ns`,
/// or `std::nullopt` if `t_ns < first_step_ns` or arguments are invalid (`first_step_ns < 0 || period_ns <= 0`).
[[nodiscard]] inline std::optional<std::int64_t> step_at_or_before_ns(
    std::int64_t t_ns, std::int64_t first_step_ns, std::int64_t period_ns) noexcept
{
    if (first_step_ns < 0 || period_ns <= 0 || t_ns < first_step_ns)
    {
        return std::nullopt;
    }
    const std::int64_t diff = t_ns - first_step_ns;
    return first_step_ns + (diff / period_ns) * period_ns;
}

/// Number of ECU grid steps `first_step_ns + n * period_ns` (`n >= 0`) falling inside the closed
/// interval `[lo_ns, hi_ns]`. Returns 0 when the interval is empty, invalid, or contains no step.
[[nodiscard]] inline std::uint64_t expected_steps_in_closed_range(
    std::int64_t lo_ns, std::int64_t hi_ns, std::int64_t first_step_ns, std::int64_t period_ns) noexcept
{
    if (first_step_ns < 0 || period_ns <= 0 || lo_ns > hi_ns || hi_ns < first_step_ns)
    {
        return 0;
    }
    constexpr std::int64_t kMax = std::numeric_limits<std::int64_t>::max();
    const std::int64_t clamped_lo = std::max(lo_ns, first_step_ns);
    const auto s_first = parallel_conflict::checked_step_at_or_after(clamped_lo, first_step_ns, period_ns, kMax);
    const auto s_last = step_at_or_before_ns(hi_ns, first_step_ns, period_ns);
    if (!s_first || !s_last || *s_first > *s_last)
    {
        return 0;
    }
    return static_cast<std::uint64_t>((*s_last - *s_first) / period_ns) + 1;
}

/// Number of ECU grid steps `first_step_ns + n * period_ns` (`n >= 0`) falling inside the half-open
/// interval `(lo_exclusive_ns, hi_inclusive_ns]`. Overflow-safe at `INT64_MAX`.
[[nodiscard]] inline std::uint64_t expected_steps_in_half_open_range(
    std::int64_t lo_exclusive_ns, std::int64_t hi_inclusive_ns, std::int64_t first_step_ns,
    std::int64_t period_ns) noexcept
{
    if (lo_exclusive_ns == std::numeric_limits<std::int64_t>::max())
    {
        return 0;
    }
    return expected_steps_in_closed_range(lo_exclusive_ns + 1, hi_inclusive_ns, first_step_ns, period_ns);
}

[[nodiscard]] inline bool applies_before_stop(SimTime at, SimDuration step, SimTime first_step,
                                              const std::optional<SimTime>& stop) noexcept
{
    if (!stop)
    {
        return true;
    }
    const auto applied = parallel_conflict::checked_step_at_or_after(
        to_ns(at), to_ns(first_step), step.count(), std::numeric_limits<std::int64_t>::max());
    return applied.has_value() && *applied < to_ns(*stop);
}

/// Marks in-flight steps Unfinished and clears nominal start/end on NotRun steps when the
/// scenario stops advancing (terminal finish or entry into post-failure tail recording).
/// In parallel scenarios, a step that already issued a write (`issued == true`) cannot be
/// reported as NotRun even if a same-window batched refusal stopped `taken_at_once()` before
/// `started()` ran on it: it finalizes as Unfinished with `start` preserved and `end` cleared.
inline void finalize_open_steps(ScenarioRun& run) noexcept
{
    const bool has_parallel = !run.parallel_groups.empty();
    for (ScenarioStepRun& step : run.steps)
    {
        if (step.status == StepStatus::Running)
        {
            step.status = StepStatus::Unfinished;
            step.end.reset();
        }
        else if (step.status == StepStatus::NotRun)
        {
            if (has_parallel && step.issued)
            {
                step.status = StepStatus::Unfinished;
                step.end.reset();
            }
            else
            {
                step.start.reset();
                step.end.reset();
                step.condition.reset();
            }
        }
    }
}

/// True when a target write failure is independent of participant loss/disconnect (e.g. setter
/// rejection, agent/hub validation error, late arrival, or busy queue) and must not be erased
/// by a subsequent `superseded()` participant failure.
[[nodiscard]] inline bool is_independent_target_status(control::TargetStatus status) noexcept
{
    switch (status)
    {
    case control::TargetStatus::Rejected:
    case control::TargetStatus::Invalid:
    case control::TargetStatus::Late:
    case control::TargetStatus::Busy:
        return true;
    case control::TargetStatus::Sent:
    case control::TargetStatus::Queued:
    case control::TargetStatus::Disconnected:
    case control::TargetStatus::Cancelled:
    case control::TargetStatus::Unknown:
    case control::TargetStatus::Applied:
        return false;
    }
    return false;
}

/// Authoritative ECU step period in nanoseconds for `var_index` (falling back to `fallback_tick`
/// when provided and the participant has no declared step).
[[nodiscard]] inline std::int64_t participant_effective_step_ns(const Scenario& scenario, std::size_t var_index,
                                                                std::optional<SimDuration> fallback_tick = std::nullopt) noexcept
{
    if (var_index >= scenario.variables.size())
    {
        return 0;
    }
    const std::size_t participant = scenario.variables[var_index].participant;
    if (participant < scenario.participants.size() && scenario.participants[participant].step > SimDuration::zero())
    {
        return scenario.participants[participant].step.count();
    }
    if (fallback_tick && *fallback_tick > SimDuration::zero())
    {
        return fallback_tick->count();
    }
    return 0;
}

/// Non-owning view of optional per-participant actual first step times for `noexcept` upper-bound checks.
struct FirstStepLookup
{
    const std::vector<EnginePeer>* peers = nullptr;
    const std::vector<std::optional<SimTime>>* steps = nullptr;

    [[nodiscard]] bool has_source() const noexcept { return peers != nullptr || steps != nullptr; }

    [[nodiscard]] std::optional<std::int64_t> first_step_ns(const Scenario& scenario,
                                                            std::size_t var_index) const noexcept
    {
        if (var_index >= scenario.variables.size())
        {
            return std::nullopt;
        }
        const std::size_t participant = scenario.variables[var_index].participant;
        if (peers != nullptr)
        {
            if (participant >= peers->size() || !(*peers)[participant].first_step.has_value())
            {
                return std::nullopt;
            }
            const std::int64_t ns = to_ns(*(*peers)[participant].first_step);
            return ns >= 0 ? std::optional<std::int64_t>(ns) : std::nullopt;
        }
        if (steps != nullptr)
        {
            if (participant >= steps->size() || !(*steps)[participant].has_value())
            {
                return std::nullopt;
            }
            const std::int64_t ns = to_ns(*(*steps)[participant]);
            return ns >= 0 ? std::optional<std::int64_t>(ns) : std::nullopt;
        }
        return std::int64_t{0};
    }
};

/// True when `step` anchored at `abs_start_ns` keeps its nominal end and every active
/// write/overlay/motion's reflected ECU apply time within `parallel_conflict::kMaxNanos`.
[[nodiscard]] inline bool step_fits_within_max_time(
    const Scenario& scenario, const ScenarioStep& step, std::int64_t abs_start_ns,
    std::optional<SimDuration> fallback_tick = std::nullopt, FirstStepLookup first_steps = {},
    bool require_observed_first_step = true, std::optional<SimTime> stop_at = std::nullopt) noexcept
{
    if (abs_start_ns < 0 || abs_start_ns > parallel_conflict::kMaxNanos)
    {
        return false;
    }
    if (!step.skipped.empty())
    {
        const auto len_ns = parallel_conflict::checked_mul(step.skipped_ms, kNanosPerMilli);
        return len_ns && parallel_conflict::checked_add(abs_start_ns, *len_ns).has_value();
    }
    const auto check_target_at = [&](std::size_t var_index, std::int64_t req_ns) noexcept -> bool {
        const auto first_ns = first_steps.first_step_ns(scenario, var_index);
        if (!first_ns)
        {
            return !require_observed_first_step;
        }
        const std::int64_t period = participant_effective_step_ns(scenario, var_index, fallback_tick);
        if (period <= 0)
        {
            return !first_steps.has_source() || *first_ns <= parallel_conflict::kMaxNanos;
        }
        if (stop_at && !applies_before_stop(SimTime{SimDuration{req_ns}}, SimDuration{period},
                                            SimTime{SimDuration{*first_ns}}, stop_at))
        {
            return true;
        }
        return parallel_conflict::checked_step_at_or_after(req_ns, *first_ns, period).has_value();
    };
    for (const ScenarioWrite& w : step.writes)
    {
        if (!check_target_at(w.variable, abs_start_ns))
        {
            return false;
        }
    }
    for (const ScenarioOverlay& ov : step.overlays)
    {
        if (!check_target_at(ov.variable, abs_start_ns))
        {
            return false;
        }
    }
    for (const ScenarioMotion& m : step.motions)
    {
        const auto len_ns = parallel_conflict::checked_mul(m.length_ms, kNanosPerMilli);
        if (!len_ns)
        {
            return false;
        }
        const auto end_ns = parallel_conflict::checked_add(abs_start_ns, *len_ns);
        if (!end_ns)
        {
            return false;
        }
        if (!check_target_at(m.variable, abs_start_ns) || !check_target_at(m.variable, *end_ns))
        {
            return false;
        }
    }
    if (step.within_ms)
    {
        const auto w_ns = parallel_conflict::checked_mul(*step.within_ms, kNanosPerMilli);
        if (!w_ns || !parallel_conflict::checked_add(abs_start_ns, *w_ns))
        {
            return false;
        }
    }
    if (step.hold_for_ms)
    {
        const auto h_ns = parallel_conflict::checked_mul(*step.hold_for_ms, kNanosPerMilli);
        if (!h_ns || !parallel_conflict::checked_add(abs_start_ns, *h_ns))
        {
            return false;
        }
    }
    return true;
}

/// True when `grp` anchored at `group_start_ns` keeps `G + L`, every leaf start, and every active
/// leaf write/motion's reflected ECU apply time within `parallel_conflict::kMaxNanos`.
[[nodiscard]] inline bool parallel_group_fits_within_max_time(
    const Scenario& scenario, const ScenarioParallelGroup& grp, std::int64_t group_start_ns,
    std::optional<SimDuration> fallback_tick = std::nullopt, FirstStepLookup first_steps = {},
    bool require_observed_first_step = true, std::optional<SimTime> stop_at = std::nullopt) noexcept
{
    if (group_start_ns < 0 || group_start_ns > parallel_conflict::kMaxNanos)
    {
        return false;
    }
    const auto len_ns = parallel_conflict::checked_mul(grp.length_ms, kNanosPerMilli);
    if (!len_ns || !parallel_conflict::checked_add(group_start_ns, *len_ns))
    {
        return false;
    }
    for (const ParallelStartEntry& entry : grp.start_order)
    {
        if (entry.leaf_index >= scenario.steps.size())
        {
            return false;
        }
        const auto off_ns = parallel_conflict::checked_mul(entry.offset_ms, kNanosPerMilli);
        if (!off_ns)
        {
            return false;
        }
        const auto leaf_ns = parallel_conflict::checked_add(group_start_ns, *off_ns);
        if (!leaf_ns || !step_fits_within_max_time(scenario, scenario.steps[entry.leaf_index], *leaf_ns, fallback_tick,
                                                   first_steps, require_observed_first_step, stop_at))
        {
            return false;
        }
    }
    return true;
}

/// Derives each `ScenarioParallelGroupRun::status` once at finalization from its leaves in
/// `[first_step, first_step + step_count)` and whether its planned join `G + L` was reached.
/// `deferred_skipped_steps` lists skipped parallel leaf indices that have not yet been released
/// past earlier unsubmitted writes (so an all-skip group whose leaf is still deferred finalizes
/// as `NotRun` rather than `Skipped`).
inline void finalize_parallel_groups(ScenarioRun& run, const Scenario& scenario, SimTime reached,
                                     const std::vector<std::size_t>& deferred_skipped_steps = {}) noexcept
{
    const std::size_t count = std::min(run.parallel_groups.size(), scenario.parallel_groups.size());
    for (std::size_t g = 0; g < count; ++g)
    {
        ScenarioParallelGroupRun& gr = run.parallel_groups[g];
        const ScenarioParallelGroup& def = scenario.parallel_groups[g];
        const std::size_t first = def.first_step;
        const std::size_t end = std::min(def.first_step + def.step_count, run.steps.size());
        bool any_failed = (gr.status == StepStatus::Failed);
        bool any_issued = false;
        bool all_skipped = (first < end);
        bool all_passed_or_skipped = true;
        bool any_passed = false;
        bool any_running = false;
        bool any_unfinished = false;
        for (std::size_t i = first; i < end; ++i)
        {
            const ScenarioStepRun& st = run.steps[i];
            if (st.issued)
            {
                any_issued = true;
            }
            if (st.status == StepStatus::Failed)
            {
                any_failed = true;
            }
            if (st.status != StepStatus::Skipped)
            {
                all_skipped = false;
            }
            if (st.status == StepStatus::Passed)
            {
                any_passed = true;
            }
            else if (st.status != StepStatus::Skipped)
            {
                all_passed_or_skipped = false;
            }
            if (st.status == StepStatus::Running)
            {
                any_running = true;
            }
            if (st.status == StepStatus::Unfinished)
            {
                any_unfinished = true;
            }
        }
        bool any_leaf_still_deferred = false;
        for (const std::size_t idx : deferred_skipped_steps)
        {
            if (idx >= first && idx < end)
            {
                any_leaf_still_deferred = true;
                break;
            }
        }
        const bool opened = gr.origin.has_value() && gr.join.has_value();
        const bool join_reached = opened && reached >= *gr.join;
        const bool no_leaf_activity = !any_issued && !any_passed && !any_failed && !any_running && !any_unfinished;
        const auto mark_not_run = [&]() noexcept {
            gr.status = StepStatus::NotRun;
            gr.origin.reset();
            gr.join.reset();
            for (std::size_t i = first; i < end; ++i)
            {
                if (run.steps[i].status == StepStatus::NotRun || run.steps[i].status == StepStatus::Skipped)
                {
                    run.steps[i].start.reset();
                    run.steps[i].end.reset();
                }
            }
        };
        if (any_failed)
        {
            gr.status = StepStatus::Failed;
        }
        else if (!opened && no_leaf_activity)
        {
            mark_not_run();
        }
        else if (!all_skipped && no_leaf_activity)
        {
            // Every non-skipped leaf is NotRun and no write was issued (covers all-NotRun and
            // mixed Skipped + NotRun groups whose valid leaves never issued).
            mark_not_run();
        }
        else if (all_skipped)
        {
            if (any_leaf_still_deferred)
            {
                mark_not_run();
            }
            else if (join_reached)
            {
                gr.status = StepStatus::Skipped;
            }
            else
            {
                gr.status = StepStatus::Unfinished;
            }
        }
        else if (all_passed_or_skipped && any_passed && join_reached)
        {
            gr.status = StepStatus::Passed;
        }
        else
        {
            gr.status = StepStatus::Unfinished;
        }
    }
}

/// Records all scenario and extra timeline variables belonging to scenario participant `participant`
/// from `sample` at virtual time `t` without updating condition-evaluation variable state.
template <class Variables, class ExtraVariables>
void record_scenario_participant_sample(const Scenario& scenario, const Variables& variables,
                                        const ExtraVariables& extra_variables, TimelineRecord& record,
                                        std::size_t participant, SimTime t, const control::Snapshot& sample)
{
    for (std::size_t v = 0; v < variables.size(); ++v)
    {
        if (scenario.variables[v].participant == participant && variables[v].index &&
            *variables[v].index < sample.values.size())
        {
            record.sampled(v, t, sample.values[*variables[v].index]);
        }
    }
    for (const auto& ev : extra_variables)
    {
        if (ev.scenario_participant == participant && ev.index && *ev.index < sample.values.size())
        {
            record.sampled(ev.timeline_index, t, sample.values[*ev.index]);
        }
    }
}

/// Records all extra-only timeline variables belonging to `extra_participant` from `sample` at
/// virtual time `t`.
template <class ExtraVariables>
void record_extra_participant_sample(const ExtraVariables& extra_variables, TimelineRecord& record,
                                     std::size_t extra_participant, SimTime t, const control::Snapshot& sample)
{
    for (const auto& ev : extra_variables)
    {
        if (ev.extra_participant == extra_participant && ev.index && *ev.index < sample.values.size())
        {
            record.sampled(ev.timeline_index, t, sample.values[*ev.index]);
        }
    }
}

} // namespace detail

} // namespace vehicle_sil::scenario
