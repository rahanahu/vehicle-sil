// SPDX-License-Identifier: MIT
//
// What the scenario's engine (scenario_run.cpp) and the explanation of why a step failed
// (scenario_failure.cpp) share. Internal.
#pragma once

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <cstddef>
#include <string>
#include <vector>

namespace vehicle_sil::scenario::detail {

/// A virtual time in milliseconds, in the shortest form ("300", "2.5"): as the messages say it.
[[nodiscard]] std::string ms_text(SimTime t);

/// Human-readable description of a control::TargetStatus for scenario write diagnostics.
[[nodiscard]] const char* target_status_text(control::TargetStatus status);

/// Materializes a self-contained StepFailure from an index-based TimelineFailure.
[[nodiscard]] StepFailure describe_failure(const Scenario& scenario, const ScenarioStep& step,
                                           const TimelineFailure& failure);

/// True when `items` has at least two entries with distinct non-zero source lines.
template <class Item>
[[nodiscard]] bool has_distinct_lines(const std::vector<Item>& items) noexcept
{
    if (items.size() < 2)
    {
        return false;
    }
    std::size_t first = 0;
    for (const auto& item : items)
    {
        if (item.line == 0)
        {
            continue;
        }
        if (first == 0)
        {
            first = item.line;
        }
        else if (item.line != first)
        {
            return true;
        }
    }
    return false;
}

} // namespace vehicle_sil::scenario::detail
