// SPDX-License-Identifier: MIT
//
// Placeholder implementation replaced by the conflict-checker worker.
#include "scenario_parallel_conflict.hpp"

namespace vehicle_sil::scenario::parallel_conflict {

std::optional<std::int64_t> checked_add(std::int64_t a, std::int64_t b, std::int64_t cap) noexcept
{
    if (a < 0 || b < 0 || cap < 0 || a > cap - b)
    {
        return std::nullopt;
    }
    return a + b;
}

std::optional<std::int64_t> checked_mul(std::int64_t a, std::int64_t b, std::int64_t cap) noexcept
{
    if (a < 0 || b < 0 || cap < 0)
    {
        return std::nullopt;
    }
    if (b != 0 && a > cap / b)
    {
        return std::nullopt;
    }
    return a * b;
}

std::optional<std::int64_t> checked_reflect(std::int64_t t, std::int64_t period, std::int64_t cap) noexcept
{
    if (t < 0 || period <= 0 || cap < 0)
    {
        return std::nullopt;
    }
    const std::int64_t rem = t % period;
    return checked_add(t, rem == 0 ? 0 : period - rem, cap);
}

std::int64_t phase_slack(std::int64_t g, std::int64_t o, std::int64_t b) noexcept
{
    if (g <= 0)
    {
        return 0;
    }
    const std::int64_t d = -(o % g) - (b % g - g);
    return d < 0 ? d + g : (d == g ? 0 : d);
}

std::optional<Verdict> classify_pair(std::int64_t, std::int64_t, std::int64_t, std::int64_t, std::int64_t) noexcept
{
    return Verdict::Safe;
}

ScanResult scan_parent_conflicts(std::vector<Span>, std::int64_t, std::int64_t, std::int64_t) noexcept
{
    return {};
}

} // namespace vehicle_sil::scenario::parallel_conflict
