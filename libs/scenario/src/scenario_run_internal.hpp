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
#include "vehicle_sil/scenario/detail/scenario_line.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <map>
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
    /// Exact inherited int64_t base for Integer motions whose base fell outside [kMinWaveformInt, kMaxWaveformInt].
    std::map<std::size_t, std::int64_t> motion_base_overflow;
};

namespace detail {

constexpr std::int64_t kNanosPerMilli = 1'000'000;

[[nodiscard]] inline SimTime at_ms(std::int64_t ms) noexcept
{
    return SimTime{} + std::chrono::milliseconds(ms);
}

[[nodiscard]] inline bool applies_before_stop(SimTime at, SimDuration step, const std::optional<SimTime>& stop) noexcept
{
    if (!stop)
    {
        return true;
    }
    const auto remainder = to_ns(at) % step.count();
    return at + SimDuration(remainder == 0 ? 0 : step.count() - remainder) < *stop;
}

/// Marks in-flight steps Unfinished and clears nominal start/end on NotRun steps when the
/// scenario stops advancing (terminal finish or entry into post-failure tail recording).
inline void finalize_open_steps(ScenarioRun& run) noexcept
{
    for (ScenarioStepRun& step : run.steps)
    {
        if (step.status == StepStatus::Running)
        {
            step.status = StepStatus::Unfinished;
            step.end.reset();
        }
        else if (step.status == StepStatus::NotRun)
        {
            step.start.reset();
            step.end.reset();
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
