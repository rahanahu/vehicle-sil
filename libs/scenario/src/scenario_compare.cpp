// SPDX-License-Identifier: MIT
//
// Pure value comparison (holds(), exact int64/double and Uint128 comparisons, enum_items_match())
// and value/range formatting helpers. No YAML or Reader state.
#include "scenario_compare.hpp"

#include "vehicle_sil/control/range.hpp"

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace vehicle_sil::scenario::reader {

std::string number_text(double value)
{
    std::array<char, 32> buffer{};
    const auto result = std::to_chars(buffer.data(), buffer.data() + buffer.size(), value);
    return std::string(buffer.data(), result.ptr);
}

const char* type_name(control::ValueType type)
{
    switch (type)
    {
    case control::ValueType::Bool: return "bool";
    case control::ValueType::Integer: return "integer";
    case control::ValueType::Real: return "real";
    case control::ValueType::Enum: return "enum";
    }
    return "real";
}

double as_number(const control::Value& value)
{
    if (const auto* b = std::get_if<bool>(&value))
    {
        return *b ? 1.0 : 0.0;
    }
    if (const auto* i = std::get_if<std::int64_t>(&value))
    {
        return static_cast<double>(*i);
    }
    return std::get<double>(value);
}

std::string items_text(const std::vector<control::EnumItem>& items)
{
    std::string out;
    for (const auto& item : items)
    {
        out += (out.empty() ? "" : ", ") + item.name + " (" + std::to_string(item.value) + ")";
    }
    return out;
}

std::string range_text(const control::VariableInfo& info)
{
    const bool as_integer = info.type == control::ValueType::Integer || info.type == control::ValueType::Enum;
    if (!info.min && !info.max && as_integer)
    {
        return "from " + std::to_string(std::numeric_limits<std::int64_t>::lowest()) + " to " +
               std::to_string(std::numeric_limits<std::int64_t>::max()) + (info.unit.empty() ? "" : " " + info.unit);
    }
    const bool empty_integer = as_integer && control::integer_range_is_empty(info.min, info.max);
    const auto bound = [&](double value, bool is_min) {
        if (as_integer && !empty_integer)
        {
            if (const auto exact = is_min ? control::integer_at_least(value) : control::integer_at_most(value))
            {
                return std::to_string(*exact);
            }
        }
        return number_text(value);
    };
    return (info.min ? "from " + bound(*info.min, true) : std::string("up")) +
           (info.max ? " to " + bound(*info.max, false) : "") + (info.unit.empty() ? "" : " " + info.unit);
}

std::optional<Compare> compare_of(std::string_view key)
{
    for (const Compare op : {Compare::Eq, Compare::Ne, Compare::Ge, Compare::Le, Compare::Gt, Compare::Lt, Compare::Near})
    {
        if (key == compare_name(op))
        {
            return op;
        }
    }
    return std::nullopt;
}

} // namespace vehicle_sil::scenario::reader

namespace vehicle_sil::scenario {

const char* compare_name(Compare op)
{
    switch (op)
    {
    case Compare::Eq: return "eq";
    case Compare::Ne: return "ne";
    case Compare::Ge: return "ge";
    case Compare::Le: return "le";
    case Compare::Gt: return "gt";
    case Compare::Lt: return "lt";
    case Compare::Near: return "near";
    }
    return "eq";
}

const char* availability_name(control::Availability availability)
{
    switch (availability)
    {
    case control::Availability::Active: return "active";
    case control::Availability::Inactive: return "inactive";
    case control::Availability::Unknown: return "unknown";
    }
    return "unknown";
}

const char* transition_name(Transition transition)
{
    switch (transition)
    {
    case Transition::Changed: return "changed";
    case Transition::Rising: return "rising";
    case Transition::Falling: return "falling";
    }
    return "changed";
}

const char* transition_reason_name(TransitionReason reason)
{
    switch (reason)
    {
    case TransitionReason::Mismatch: return "mismatch";
    case TransitionReason::NoPriorSample: return "no_prior_sample";
    case TransitionReason::NoNewSampleAtTime: return "no_new_sample_at_time";
    case TransitionReason::GenerationReset: return "generation_reset";
    case TransitionReason::SequenceGap: return "sequence_gap";
    case TransitionReason::Disconnected: return "disconnected";
    case TransitionReason::NonFinite: return "non_finite";
    }
    return "mismatch";
}

std::string value_text(const control::Value& value, const ScenarioVariable* variable)
{
    if (const auto* b = std::get_if<bool>(&value))
    {
        return *b ? "true" : "false";
    }
    if (const auto* i = std::get_if<std::int64_t>(&value))
    {
        if (variable != nullptr && variable->type == control::ValueType::Enum)
        {
            for (const auto& item : variable->items)
            {
                if (item.value == *i)
                {
                    return item.name + " (" + std::to_string(*i) + ")";
                }
            }
        }
        return std::to_string(*i);
    }
    return reader::number_text(std::get<double>(value));
}

bool enum_items_match(const std::vector<control::EnumItem>& a, const std::vector<control::EnumItem>& b)
{
    if (a.size() != b.size())
    {
        return false;
    }
    const auto by_key = [](const control::EnumItem& x, const control::EnumItem& y) {
        return x.value != y.value ? x.value < y.value : x.name < y.name;
    };
    std::vector<control::EnumItem> sa = a;
    std::vector<control::EnumItem> sb = b;
    std::sort(sa.begin(), sa.end(), by_key);
    std::sort(sb.begin(), sb.end(), by_key);
    for (std::size_t i = 0; i < sa.size(); ++i)
    {
        if (sa[i].value != sb[i].value || sa[i].name != sb[i].name)
        {
            return false;
        }
    }
    return true;
}

namespace {

constexpr double kTwoPow63 = 9223372036854775808.0;
constexpr double kTwoPow64 = 18446744073709551616.0;

struct Uint128
{
    std::uint64_t hi = 0;
    std::uint64_t lo = 0;

    [[nodiscard]] bool operator<=(const Uint128& o) const noexcept { return hi != o.hi ? hi < o.hi : lo <= o.lo; }
};

/// Exact integer value of `x` where 2^63 <= x < 2^128 (already an integer in IEEE-754 double).
Uint128 uint128_from_large_double(double x) noexcept
{
    int exp = 0;
    const double mant = std::frexp(x, &exp); // 0.5 <= mant < 1.0, 64 <= exp <= 128
    const auto sig = static_cast<std::uint64_t>(std::ldexp(mant, 53));
    const int shift = exp - 53; // 11 <= shift <= 75
    if (shift < 64)
    {
        return Uint128{sig >> (64 - shift), sig << shift};
    }
    return Uint128{sig << (shift - 64), 0};
}

Uint128 uint128_add64(Uint128 a, std::uint64_t b) noexcept
{
    const std::uint64_t lo = a.lo + b;
    return Uint128{a.hi + (lo < a.lo ? 1u : 0u), lo};
}

Uint128 uint128_sub64(Uint128 a, std::uint64_t b) noexcept
{
    return Uint128{a.hi - (a.lo < b ? 1u : 0u), a.lo - b};
}

/// Exact comparison of `i` and finite `d`: -1 if i < d, 0 if i == d, +1 if i > d.
int compare_int_double(std::int64_t i, double d) noexcept
{
    if (d < -kTwoPow63)
    {
        return 1;
    }
    if (d >= kTwoPow63)
    {
        return -1;
    }
    double ipart = 0.0;
    const double fpart = std::modf(d, &ipart);
    const auto di = static_cast<std::int64_t>(ipart);
    if (i < di)
    {
        return -1;
    }
    if (i > di)
    {
        return 1;
    }
    return fpart > 0.0 ? -1 : fpart < 0.0 ? 1 : 0;
}

/// Exact check of a + b >= 1.0 for 0 <= a < 1 and 0 <= b < 1 without rounding error (Sterbenz).
bool sum_at_least_one(double a, double b) noexcept
{
    const double hi = std::max(a, b);
    const double lo = std::min(a, b);
    if (hi < 0.5)
    {
        return false;
    }
    return lo >= (1.0 - hi);
}

bool uint64_within_tolerance(std::uint64_t diff, double tolerance) noexcept
{
    if (tolerance >= kTwoPow64)
    {
        return true;
    }
    return diff <= static_cast<std::uint64_t>(std::floor(tolerance));
}

/// Exact check of |i - d| <= tolerance for finite `d` and finite `tolerance` >= 0, without long double.
bool int_double_near(std::int64_t i, double d, double tolerance) noexcept
{
    if (d >= -kTwoPow63 && d < kTwoPow63)
    {
        if (tolerance >= kTwoPow64)
        {
            return true;
        }
        double t_ipart_d = 0.0;
        const double t_fpart = std::modf(tolerance, &t_ipart_d);
        const auto t_ipart = static_cast<std::uint64_t>(t_ipart_d);

        double d_ipart_d = 0.0;
        const double d_fpart = std::modf(d, &d_ipart_d);
        const auto di = static_cast<std::int64_t>(d_ipart_d);

        if (i == di)
        {
            return t_ipart >= 1 || std::fabs(d_fpart) <= t_fpart;
        }
        if (i > di)
        {
            const std::uint64_t u = static_cast<std::uint64_t>(i) - static_cast<std::uint64_t>(di);
            if (d_fpart <= 0.0)
            {
                const double af = -d_fpart;
                return u != t_ipart ? u < t_ipart : af <= t_fpart;
            }
            if (u <= t_ipart)
            {
                return true;
            }
            return u - t_ipart == 1 && sum_at_least_one(d_fpart, t_fpart);
        }
        const std::uint64_t u = static_cast<std::uint64_t>(di) - static_cast<std::uint64_t>(i);
        if (d_fpart >= 0.0)
        {
            return u != t_ipart ? u < t_ipart : d_fpart <= t_fpart;
        }
        if (u <= t_ipart)
        {
            return true;
        }
        return u - t_ipart == 1 && sum_at_least_one(-d_fpart, t_fpart);
    }

    const double kTwoPow128 = std::ldexp(1.0, 128);
    const double abs_d = std::fabs(d);
    if (abs_d >= kTwoPow128)
    {
        if (tolerance != abs_d)
        {
            return tolerance > abs_d;
        }
        return d > 0.0 ? i >= 0 : i <= 0;
    }
    if (tolerance >= kTwoPow128)
    {
        return true;
    }
    Uint128 diff = uint128_from_large_double(abs_d);
    if (d > 0.0)
    {
        diff = i >= 0 ? uint128_sub64(diff, static_cast<std::uint64_t>(i))
                      : uint128_add64(diff, std::uint64_t{0} - static_cast<std::uint64_t>(i));
    }
    else
    {
        diff = i <= 0 ? uint128_sub64(diff, std::uint64_t{0} - static_cast<std::uint64_t>(i))
                      : uint128_add64(diff, static_cast<std::uint64_t>(i));
    }
    const double fl_t = std::floor(tolerance);
    const Uint128 tol_u =
        fl_t < kTwoPow64 ? Uint128{0, static_cast<std::uint64_t>(fl_t)} : uint128_from_large_double(fl_t);
    return diff <= tol_u;
}

} // namespace

bool holds(Compare op, const control::Value& lhs, const control::Value& rhs, double tolerance)
{
    if (const auto* lb = std::get_if<bool>(&lhs))
    {
        const auto* rb = std::get_if<bool>(&rhs);
        if (rb == nullptr)
        {
            return false;
        }
        return op == Compare::Eq ? *lb == *rb : op == Compare::Ne ? *lb != *rb : false;
    }
    if (std::holds_alternative<bool>(rhs))
    {
        return false;
    }
    if (const auto* ld = std::get_if<double>(&lhs); ld != nullptr && !std::isfinite(*ld))
    {
        return false;
    }
    if (const auto* rd = std::get_if<double>(&rhs); rd != nullptr && !std::isfinite(*rd))
    {
        return false;
    }
    if (op == Compare::Near && (!std::isfinite(tolerance) || tolerance < 0.0))
    {
        return false;
    }

    const auto* li = std::get_if<std::int64_t>(&lhs);
    const auto* ri = std::get_if<std::int64_t>(&rhs);
    if (li != nullptr && ri != nullptr)
    {
        switch (op)
        {
        case Compare::Eq: return *li == *ri;
        case Compare::Ne: return *li != *ri;
        case Compare::Ge: return *li >= *ri;
        case Compare::Le: return *li <= *ri;
        case Compare::Gt: return *li > *ri;
        case Compare::Lt: return *li < *ri;
        case Compare::Near:
        {
            const std::uint64_t diff = *li >= *ri
                                           ? static_cast<std::uint64_t>(*li) - static_cast<std::uint64_t>(*ri)
                                           : static_cast<std::uint64_t>(*ri) - static_cast<std::uint64_t>(*li);
            return uint64_within_tolerance(diff, tolerance);
        }
        }
        return false;
    }

    if (li != nullptr || ri != nullptr)
    {
        if (op == Compare::Near)
        {
            return li != nullptr ? int_double_near(*li, std::get<double>(rhs), tolerance)
                                 : int_double_near(*ri, std::get<double>(lhs), tolerance);
        }
        const int cmp =
            li != nullptr ? compare_int_double(*li, std::get<double>(rhs)) : -compare_int_double(*ri, std::get<double>(lhs));
        switch (op)
        {
        case Compare::Eq: return cmp == 0;
        case Compare::Ne: return cmp != 0;
        case Compare::Ge: return cmp >= 0;
        case Compare::Le: return cmp <= 0;
        case Compare::Gt: return cmp > 0;
        case Compare::Lt: return cmp < 0;
        case Compare::Near: break;
        }
        return false;
    }

    const double x = std::get<double>(lhs);
    const double y = std::get<double>(rhs);
    switch (op)
    {
    case Compare::Eq: return x == y;
    case Compare::Ne: return x != y;
    case Compare::Ge: return x >= y;
    case Compare::Le: return x <= y;
    case Compare::Gt: return x > y;
    case Compare::Lt: return x < y;
    case Compare::Near: return std::fabs(x - y) <= tolerance;
    }
    return false;
}

bool holds(const ScenarioComparison& comparison, const control::Value& value)
{
    return holds(comparison.op, value, comparison.value, comparison.tolerance);
}

} // namespace vehicle_sil::scenario
