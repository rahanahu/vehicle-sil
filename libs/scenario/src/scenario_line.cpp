// SPDX-License-Identifier: MIT
#include "vehicle_sil/scenario/detail/scenario_line.hpp"

#include "vehicle_sil/control/range.hpp"

#include <cmath>
#include <cstdint>
#include <limits>
#include <utility>

namespace vehicle_sil::scenario::detail {

double number_of(const control::Value& value)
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

namespace {

inline constexpr std::int64_t kSafeIntDouble = std::int64_t{1} << 51;
inline constexpr double kTwoPow64 = 18446744073709551616.0; // 2^64

} // namespace

control::Value value_of_type(double value, control::ValueType type)
{
    switch (type)
    {
    case control::ValueType::Integer:
    case control::ValueType::Enum:
    {
        if (!std::isfinite(value))
        {
            return control::Value{value};
        }
        if (std::fabs(value) < 0x1p22) // (times 2^30 it still has bits below one)
        {
            value = std::round(value * 0x1p30) * 0x1p-30;
        }
        const double rounded = std::round(value);
        if (rounded < -control::kTwoPow63 || rounded >= control::kTwoPow63)
        {
            return control::Value{rounded};
        }
        return control::Value{static_cast<std::int64_t>(rounded)};
    }
    case control::ValueType::Bool: return control::Value{value >= 0.5};
    case control::ValueType::Real: break;
    }
    return control::Value{value};
}

std::optional<std::int64_t> add_exact_int64(std::int64_t base, double delta) noexcept
{
    if (!std::isfinite(delta))
    {
        return std::nullopt;
    }
    if (delta == 0.0)
    {
        return base;
    }
    double d = delta;
    if (std::fabs(d) < 0x1p22)
    {
        d = std::round(d * 0x1p30) * 0x1p-30;
    }
    double rounded = std::round(d);
    if (std::fabs(d) < 0x1p52)
    {
        const double fl = std::floor(d);
        if (d - fl == 0.5)
        {
            const auto fl_i = static_cast<std::int64_t>(fl);
            const bool non_negative = base >= -fl_i;
            rounded = non_negative ? fl + 1.0 : fl;
        }
    }
    if (rounded >= 0.0)
    {
        if (rounded >= kTwoPow64)
        {
            return std::nullopt;
        }
        const auto add = static_cast<std::uint64_t>(rounded);
        const std::uint64_t max_add =
            static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max()) -
            static_cast<std::uint64_t>(base);
        if (add > max_add)
        {
            return std::nullopt;
        }
        return static_cast<std::int64_t>(static_cast<std::uint64_t>(base) + add);
    }
    const double mag = -rounded;
    if (mag >= kTwoPow64)
    {
        return std::nullopt;
    }
    const auto sub = static_cast<std::uint64_t>(mag);
    const std::uint64_t max_sub =
        static_cast<std::uint64_t>(base) -
        static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::lowest());
    if (sub > max_sub)
    {
        return std::nullopt;
    }
    return static_cast<std::int64_t>(static_cast<std::uint64_t>(base) - sub);
}

control::Value add_exact_int64_or_overflow(std::int64_t base, double delta) noexcept
{
    if (const auto exact = add_exact_int64(base, delta))
    {
        return control::Value{*exact};
    }
    if (!std::isfinite(delta))
    {
        return control::Value{delta};
    }
    if (delta > 0.0)
    {
        return control::Value{control::kTwoPow63};
    }
    return control::Value{std::nextafter(-control::kTwoPow63, -std::numeric_limits<double>::infinity())};
}

const char* base_source_name(BaseSource source)
{
    switch (source)
    {
    case BaseSource::None: break;
    case BaseSource::Written: return "written";
    case BaseSource::Line: return "line";
    case BaseSource::Sample: return "sample";
    }
    return nullptr;
}

double motion_number(const LineMotion& motion, SimTime t)
{
    const double base = motion.base.value_or(0.0);
    const SimDuration since = t - motion.from;
    return since >= motion.length ? motion.shape->end(base) : motion.shape->value(since, base);
}

control::Value motion_value(const LineMotion& motion, SimTime t)
{
    if (motion.type == control::ValueType::Integer || motion.type == control::ValueType::Enum)
    {
        const SimDuration since = t - motion.from;
        if (since >= motion.length)
        {
            if (const auto exact = motion.shape->exact_end(motion.exact_base))
            {
                return control::Value{*exact};
            }
        }
        else if (const auto exact = motion.shape->exact_value(since, motion.exact_base))
        {
            return *exact;
        }
    }
    return value_of_type(motion_number(motion, t), motion.type);
}

void Line::set(SimTime t, control::Value value)
{
    base_ = std::move(value);
    placed_ = t;
    motion_.reset();
}

const LineMotion& Line::move(SimTime t, std::shared_ptr<const Waveform> shape, SimDuration length, std::optional<double> named,
                             const std::optional<control::Value>& sample, std::optional<std::int64_t> exact_named)
{
    // Where the line stands at `t`, before this motion: what the next one reads if it comes at
    // the same time.
    const std::optional<control::Value> before = value(t);
    LineMotion motion;
    motion.shape = std::move(shape);
    motion.from = t;
    motion.length = length;
    motion.type = type_;
    if (named)
    {
        motion.base = named;
        motion.exact_base = exact_named;
        motion.source = BaseSource::Written;
    }
    else if (!motion.shape->uses_base())
    {
        motion.source = BaseSource::None;
    }
    else if (before)
    {
        // Where the scenario left the variable, whatever the samples since say (another writer
        // does not move the start).
        motion.base = number_of(*before);
        if (const auto* iv = std::get_if<std::int64_t>(&*before))
        {
            motion.exact_base = *iv;
        }
        motion.source = BaseSource::Line;
    }
    else if (sample)
    {
        motion.base = number_of(*sample);
        if (const auto* iv = std::get_if<std::int64_t>(&*sample))
        {
            motion.exact_base = *iv;
        }
        motion.source = BaseSource::Sample;
    }
    base_ = before;
    placed_ = t;
    motion_ = std::move(motion);
    return *motion_;
}

std::optional<control::Value> Line::value(SimTime t) const
{
    if (!motion_)
    {
        return base_;
    }
    if (!motion_->has_value())
    {
        return std::nullopt;
    }
    return motion_value(*motion_, t);
}

std::optional<double> Line::number(SimTime t) const
{
    if (!motion_)
    {
        return base_ ? std::optional<double>(number_of(*base_)) : std::nullopt;
    }
    if (!motion_->has_value())
    {
        return std::nullopt;
    }
    return motion_number(*motion_, t);
}

control::Value Line::written(double number, SimTime t) const
{
    // (Nothing is added without an overlay: not even a zero, which would turn -0 into 0.)
    const SimDuration rel = t > origin_ ? (t - origin_) : SimDuration::zero();
    return value_of_type(overlay_ ? number + overlay_->value(rel, 0.0) : number, type_);
}

control::Value Line::written(const control::Value& value, SimTime t) const
{
    if (!overlay_)
    {
        return value;
    }
    if (type_ == control::ValueType::Integer || type_ == control::ValueType::Enum)
    {
        if (const auto* iv = std::get_if<std::int64_t>(&value))
        {
            const SimDuration rel = t > origin_ ? (t - origin_) : SimDuration::zero();
            const double delta = overlay_->value(rel, 0.0);
            if (*iv > -kSafeIntDouble && *iv < kSafeIntDouble &&
                std::fabs(delta) < static_cast<double>(kSafeIntDouble))
            {
                return value_of_type(static_cast<double>(*iv) + delta, type_);
            }
            return add_exact_int64_or_overflow(*iv, delta);
        }
    }
    return written(number_of(value), t);
}

control::Value Line::written(const LineMotion& motion, SimTime t) const
{
    if (!overlay_)
    {
        return motion_value(motion, t);
    }
    if (motion.type == control::ValueType::Integer || motion.type == control::ValueType::Enum)
    {
        const SimDuration since = t - motion.from;
        std::optional<control::Value> exact;
        if (since >= motion.length)
        {
            if (const auto e = motion.shape->exact_end(motion.exact_base))
            {
                exact = control::Value{*e};
            }
        }
        else
        {
            exact = motion.shape->exact_value(since, motion.exact_base);
        }
        if (exact)
        {
            return written(*exact, t);
        }
    }
    return written(motion_number(motion, t), t);
}

std::optional<control::Value> Line::written_value(SimTime t) const
{
    if (!motion_)
    {
        return base_ ? std::optional<control::Value>(written(*base_, t)) : std::nullopt;
    }
    if (!motion_->has_value())
    {
        return std::nullopt;
    }
    return written(*motion_, t);
}

} // namespace vehicle_sil::scenario::detail
