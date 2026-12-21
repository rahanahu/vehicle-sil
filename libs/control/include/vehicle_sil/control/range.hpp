// SPDX-License-Identifier: MIT
//
// Exact integer/enum range validation against VariableInfo's double min/max bounds.
// Shared by Agent::check(), MappedSchema (variable_map), and scenario validation so all layers
// agree on every int64_t boundary (including values above 2^53 where double loses precision).
#pragma once

#include "vehicle_sil/control/agent.hpp"

#include <cmath>
#include <cstdint>
#include <limits>
#include <optional>

namespace vehicle_sil::control {

inline constexpr double kTwoPow63 = 9223372036854775808.0; // 2^63 = INT64_MAX + 1

/// Smallest int64_t >= `bound`, or std::nullopt if no int64_t satisfies v >= `bound` (`bound` >= 2^63 or NaN).
[[nodiscard]] inline std::optional<std::int64_t> integer_at_least(double bound) noexcept
{
    if (std::isnan(bound))
    {
        return std::nullopt;
    }
    const double c = std::ceil(bound);
    if (c <= -kTwoPow63)
    {
        return std::numeric_limits<std::int64_t>::lowest();
    }
    if (c >= kTwoPow63)
    {
        return std::nullopt;
    }
    return static_cast<std::int64_t>(c);
}

/// Largest int64_t <= `bound`, or std::nullopt if no int64_t satisfies v <= `bound` (`bound` < -2^63 or NaN).
[[nodiscard]] inline std::optional<std::int64_t> integer_at_most(double bound) noexcept
{
    if (std::isnan(bound))
    {
        return std::nullopt;
    }
    const double f = std::floor(bound);
    if (f >= kTwoPow63)
    {
        return std::numeric_limits<std::int64_t>::max();
    }
    if (f < -kTwoPow63)
    {
        return std::nullopt;
    }
    return static_cast<std::int64_t>(f);
}

/// Whether `value` is within `[min, max]` (inclusive), comparing exact integer bounds without
/// converting `value` to double.
[[nodiscard]] inline bool integer_in_range(std::int64_t value, const std::optional<double>& min,
                                           const std::optional<double>& max) noexcept
{
    if (min)
    {
        const auto lo = integer_at_least(*min);
        if (!lo || value < *lo)
        {
            return false;
        }
    }
    if (max)
    {
        const auto hi = integer_at_most(*max);
        if (!hi || value > *hi)
        {
            return false;
        }
    }
    return true;
}

/// Whether `value` is within `info.min` .. `info.max` (inclusive).
[[nodiscard]] inline bool integer_in_range(std::int64_t value, const VariableInfo& info) noexcept
{
    return integer_in_range(value, info.min, info.max);
}

/// True when `min` and `max` are both set and no int64_t lies in `[min, max]` (e.g. `[0.2, 0.8]`).
[[nodiscard]] inline bool integer_range_is_empty(const std::optional<double>& min,
                                                 const std::optional<double>& max) noexcept
{
    if (!min || !max)
    {
        return false;
    }
    const auto lo = integer_at_least(*min);
    const auto hi = integer_at_most(*max);
    return !lo || !hi || *lo > *hi;
}

/// Exact check of whether each declared bound of an integer variable's range `[min, max]` is
/// compatible with `[type_min, type_max]` (returns false if `min > type_max`, `max < type_min`,
/// or either bound is NaN). Does not check whether `[min, max]` itself contains an integer (see
/// `integer_range_is_empty()`).
[[nodiscard]] inline bool integer_limits_fit_type(const std::optional<double>& min, const std::optional<double>& max,
                                                  std::int64_t type_min, std::int64_t type_max) noexcept
{
    if (min)
    {
        const auto lo = integer_at_least(*min);
        if (!lo || *lo > type_max)
        {
            return false;
        }
    }
    if (max)
    {
        const auto hi = integer_at_most(*max);
        if (!hi || *hi < type_min)
        {
            return false;
        }
    }
    return true;
}

} // namespace vehicle_sil::control
