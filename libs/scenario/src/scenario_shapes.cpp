// SPDX-License-Identifier: MIT
#include "vehicle_sil/scenario/detail/scenario_shapes.hpp"
#include "vehicle_sil/control/range.hpp"
#include "vehicle_sil/scenario/detail/scenario_line.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <utility>

namespace vehicle_sil::scenario::detail {

namespace {

[[nodiscard]] bool exact_pair_safe_in_double(std::int64_t a, std::int64_t b, double overlay_delta) noexcept
{
    return a > -kExactDoubleFastPath && a < kExactDoubleFastPath &&
           b > -kExactDoubleFastPath && b < kExactDoubleFastPath &&
           std::fabs(overlay_delta) < static_cast<double>(kExactDoubleFastPath);
}

[[nodiscard]] std::optional<control::Value> exact_with_overlay(std::optional<std::int64_t> value,
                                                               double overlay_delta) noexcept
{
    if (!value)
    {
        return std::nullopt;
    }
    if (overlay_delta == 0.0)
    {
        return control::Value{*value};
    }
    return add_exact_int64_or_overflow(*value, overlay_delta);
}

/// Overflow-free integer linear interpolation with `extra` (fractional endpoint contribution plus
/// overlay delta) folded into a single rounding step matching `value_of_type()`.
[[nodiscard]] control::Value lerp_exact_int64_with_delta(std::int64_t a, std::int64_t b, double share,
                                                         double extra) noexcept
{
    if (!std::isfinite(extra))
    {
        return control::Value{extra};
    }
    if (!std::isfinite(share))
    {
        return control::Value{share};
    }
    if (a == b || share <= 0.0)
    {
        return add_exact_int64_or_overflow(a, extra);
    }
    if (share >= 1.0)
    {
        return add_exact_int64_or_overflow(b, extra);
    }
    const bool up = b > a;
    const auto ua = static_cast<std::uint64_t>(a);
    const auto ub = static_cast<std::uint64_t>(b);
    const std::uint64_t dist = up ? (ub - ua) : (ua - ub);
    const double d_step = static_cast<double>(dist) * share;
    if (!std::isfinite(d_step) || d_step >= kTwoPow64)
    {
        return add_exact_int64_or_overflow(b, extra);
    }
    const double fl = std::floor(d_step);
    const auto fl_u = static_cast<std::uint64_t>(fl);
    if (fl_u >= dist)
    {
        return add_exact_int64_or_overflow(b, extra);
    }
    const auto base_i = static_cast<std::int64_t>(up ? (ua + fl_u) : (ua - fl_u));
    const double frac = d_step - fl;
    const double signed_frac = up ? frac : -frac;
    return add_exact_int64_or_overflow(base_i, signed_frac + extra);
}

/// Exact or mixed (one exact `int64_t` + one finite `double` in `[-2^63, 2^63)`) linear
/// interpolation with `overlay_delta` folded in before rounding. Returns std::nullopt when neither
/// endpoint is exact or when both integer parts and `overlay_delta` lie inside the double fast path.
[[nodiscard]] std::optional<control::Value> lerp_mixed_exact_int64(
    std::optional<double> a_num, std::optional<std::int64_t> a_exact,
    double b_num, std::optional<std::int64_t> b_exact,
    double share, double overlay_delta) noexcept
{
    if (!a_exact && !b_exact)
    {
        return std::nullopt;
    }
    if (a_exact && b_exact)
    {
        if (exact_pair_safe_in_double(*a_exact, *b_exact, overlay_delta))
        {
            return std::nullopt;
        }
        return lerp_exact_int64_with_delta(*a_exact, *b_exact, share, overlay_delta);
    }
    if (!std::isfinite(share))
    {
        return control::Value{share};
    }
    if (share <= 0.0 && a_exact)
    {
        return exact_with_overlay(a_exact, overlay_delta);
    }
    if (share >= 1.0 && b_exact)
    {
        return exact_with_overlay(b_exact, overlay_delta);
    }
    const auto split_double = [](double v, std::int64_t& i_out, double& frac_out) noexcept -> bool {
        if (!std::isfinite(v) || v < -control::kTwoPow63 || v >= control::kTwoPow63)
        {
            return false;
        }
        const double t = std::trunc(v);
        i_out = static_cast<std::int64_t>(t);
        frac_out = v - t;
        return true;
    };
    std::int64_t a_i = 0;
    double a_frac = 0.0;
    if (a_exact)
    {
        a_i = *a_exact;
    }
    else if (!a_num || !split_double(*a_num, a_i, a_frac))
    {
        return std::nullopt;
    }
    std::int64_t b_i = 0;
    double b_frac = 0.0;
    if (b_exact)
    {
        b_i = *b_exact;
    }
    else if (!split_double(b_num, b_i, b_frac))
    {
        return std::nullopt;
    }
    if (exact_pair_safe_in_double(a_i, b_i, overlay_delta))
    {
        return std::nullopt;
    }
    const double clamped = share <= 0.0 ? 0.0 : (share >= 1.0 ? 1.0 : share);
    const double extra = a_frac * (1.0 - clamped) + b_frac * clamped + overlay_delta;
    return lerp_exact_int64_with_delta(a_i, b_i, clamped, extra);
}

class Ramp final : public Waveform
{
public:
    Ramp(double to, SimDuration length, std::optional<std::int64_t> exact_to)
      : to_(to), length_(length), exact_to_(exact_to) {}

    double value(SimDuration t, double base) const override
    {
        const double share = static_cast<double>(t.count()) / static_cast<double>(length_.count());
        return base + (to_ - base) * share;
    }
    double end(double) const override { return to_; }
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base,
                                              double overlay_delta, std::optional<double> base_num) const override
    {
        if (t <= SimDuration::zero())
        {
            return exact_with_overlay(base, overlay_delta);
        }
        if (t >= length_)
        {
            return exact_with_overlay(exact_to_, overlay_delta);
        }
        const double share = static_cast<double>(t.count()) / static_cast<double>(length_.count());
        return lerp_mixed_exact_int64(base_num, base, to_, exact_to_, share, overlay_delta);
    }
    std::optional<control::Value> exact_end(std::optional<std::int64_t>, double overlay_delta,
                                            std::optional<double>) const override
    {
        return exact_with_overlay(exact_to_, overlay_delta);
    }

private:
    double to_;
    SimDuration length_;
    std::optional<std::int64_t> exact_to_;
};

/// base + amplitude * factor(t), and the base at the end.
template <class Factor>
class Around final : public Waveform
{
public:
    Around(double amplitude, Factor factor) : amplitude_(amplitude), factor_(std::move(factor)) {}

    double value(SimDuration t, double base) const override { return base + amplitude_ * factor_(t); }
    double end(double base) const override { return base; }
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base,
                                              double overlay_delta, std::optional<double>) const override
    {
        if (!base)
        {
            return std::nullopt;
        }
        const double total_delta = amplitude_ * factor_(t) + overlay_delta;
        return add_exact_int64_or_overflow(*base, total_delta);
    }
    std::optional<control::Value> exact_end(std::optional<std::int64_t> base, double overlay_delta,
                                            std::optional<double>) const override
    {
        return exact_with_overlay(base, overlay_delta);
    }

private:
    double amplitude_;
    Factor factor_;
};

template <class Factor>
std::shared_ptr<const Waveform> around(double amplitude, Factor factor)
{
    return std::make_shared<Around<Factor>>(amplitude, std::move(factor));
}

class Pulse final : public Waveform
{
public:
    Pulse(double value, std::optional<std::int64_t> exact_value) : value_(value), exact_value_(exact_value) {}

    double value(SimDuration, double) const override { return value_; }
    double end(double base) const override { return base; }
    std::optional<control::Value> exact_value(SimDuration, std::optional<std::int64_t>, double overlay_delta,
                                              std::optional<double>) const override
    {
        return exact_with_overlay(exact_value_, overlay_delta);
    }
    std::optional<control::Value> exact_end(std::optional<std::int64_t> base, double overlay_delta,
                                            std::optional<double>) const override
    {
        return exact_with_overlay(base, overlay_delta);
    }

private:
    double value_;
    std::optional<std::int64_t> exact_value_;
};

class SquareLevels final : public Waveform
{
public:
    SquareLevels(double low, double high, Periodic periodic, double duty,
                 std::optional<std::int64_t> exact_low, std::optional<std::int64_t> exact_high)
      : low_(low), high_(high), periodic_(periodic), duty_(duty), exact_low_(exact_low), exact_high_(exact_high) {}

    double value(SimDuration t, double) const override
    {
        return signal::square(t, periodic_.period, duty_, periodic_.phase_deg) ? high_ : low_;
    }
    double end(double) const override { return low_; }
    bool uses_base() const override { return false; }
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t>, double overlay_delta,
                                              std::optional<double>) const override
    {
        const auto chosen = signal::square(t, periodic_.period, duty_, periodic_.phase_deg) ? exact_high_ : exact_low_;
        return exact_with_overlay(chosen, overlay_delta);
    }
    std::optional<control::Value> exact_end(std::optional<std::int64_t>, double overlay_delta,
                                            std::optional<double>) const override
    {
        return exact_with_overlay(exact_low_, overlay_delta);
    }

private:
    double low_;
    double high_;
    Periodic periodic_;
    double duty_;
    std::optional<std::int64_t> exact_low_;
    std::optional<std::int64_t> exact_high_;
};

class Lag final : public Waveform
{
public:
    Lag(double to, SimDuration tau, SimDuration length, bool settle, std::optional<std::int64_t> exact_to)
      : to_(to), tau_(tau), length_(length), settle_(settle), exact_to_(exact_to) {}

    double value(SimDuration t, double base) const override { return base + (to_ - base) * signal::lag(t, tau_); }
    double end(double base) const override { return settle_ ? to_ : value(length_, base); }
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base,
                                              double overlay_delta, std::optional<double> base_num) const override
    {
        return eval_exact(t, base, overlay_delta, base_num);
    }
    std::optional<control::Value> exact_end(std::optional<std::int64_t> base, double overlay_delta,
                                            std::optional<double> base_num) const override
    {
        return settle_ ? exact_with_overlay(exact_to_, overlay_delta)
                       : eval_exact(length_, base, overlay_delta, base_num);
    }

private:
    std::optional<control::Value> eval_exact(SimDuration t, std::optional<std::int64_t> base,
                                             double overlay_delta, std::optional<double> base_num) const
    {
        if (tau_ <= SimDuration::zero())
        {
            return exact_with_overlay(exact_to_, overlay_delta);
        }
        if (t <= SimDuration::zero())
        {
            return exact_with_overlay(base, overlay_delta);
        }
        const double share = signal::lag(t, tau_);
        if (share >= 1.0 && exact_to_)
        {
            return exact_with_overlay(exact_to_, overlay_delta);
        }
        return lerp_mixed_exact_int64(base_num, base, to_, exact_to_, share, overlay_delta);
    }

    double to_;
    SimDuration tau_;
    SimDuration length_;
    bool settle_;
    std::optional<std::int64_t> exact_to_;
};

class Chatter final : public Waveform
{
public:
    Chatter(double to, SimDuration interval, std::optional<std::uint64_t> seed, std::optional<std::int64_t> exact_to)
      : to_(to), interval_(interval), seed_(seed), exact_to_(exact_to) {}

    double value(SimDuration t, double base) const override { return signal::chatter(t, interval_, seed_) ? to_ : base; }
    double end(double) const override { return to_; }
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base,
                                              double overlay_delta, std::optional<double>) const override
    {
        const auto chosen = signal::chatter(t, interval_, seed_) ? exact_to_ : base;
        return exact_with_overlay(chosen, overlay_delta);
    }
    std::optional<control::Value> exact_end(std::optional<std::int64_t>, double overlay_delta,
                                            std::optional<double>) const override
    {
        return exact_with_overlay(exact_to_, overlay_delta);
    }

private:
    double to_;
    SimDuration interval_;
    std::optional<std::uint64_t> seed_;
    std::optional<std::int64_t> exact_to_;
};

class Points final : public Waveform
{
public:
    Points(std::vector<signal::Point> points, bool hold, std::vector<std::optional<std::int64_t>> exact_values)
      : points_(std::move(points)), exact_values_(std::move(exact_values)), hold_(hold) {}

    double value(SimDuration t, double base) const override
    {
        return hold_ ? signal::points_hold(points_, t, base) : signal::points_linear(points_, t, base);
    }
    double end(double base) const override { return points_.empty() ? base : points_.back().value; }
    bool uses_base() const override { return points_.empty() || points_.front().time > SimDuration::zero(); }
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base,
                                              double overlay_delta, std::optional<double> base_num) const override
    {
        if (points_.empty())
        {
            return exact_with_overlay(base, overlay_delta);
        }
        if (hold_)
        {
            const auto next = std::upper_bound(points_.begin(), points_.end(), t,
                                               [](SimDuration time, const signal::Point& p) { return time < p.time; });
            if (next == points_.begin())
            {
                return exact_with_overlay(base, overlay_delta);
            }
            return exact_with_overlay(exact_at(static_cast<std::size_t>((next - 1) - points_.begin())), overlay_delta);
        }
        if (t >= points_.back().time)
        {
            return exact_with_overlay(exact_at(points_.size() - 1), overlay_delta);
        }
        const auto next = std::upper_bound(points_.begin(), points_.end(), t,
                                           [](SimDuration time, const signal::Point& p) { return time < p.time; });
        const auto next_idx = static_cast<std::size_t>(next - points_.begin());
        const SimDuration a_time = next == points_.begin() ? SimDuration::zero() : points_[next_idx - 1].time;
        const std::optional<double> a_num =
            next == points_.begin() ? base_num : std::optional<double>{points_[next_idx - 1].value};
        const std::optional<std::int64_t> a_exact = next == points_.begin() ? base : exact_at(next_idx - 1);
        const SimDuration b_time = points_[next_idx].time;
        const double b_num = points_[next_idx].value;
        const std::optional<std::int64_t> b_exact = exact_at(next_idx);
        if (b_time <= a_time)
        {
            return exact_with_overlay(b_exact, overlay_delta);
        }
        if (t == a_time)
        {
            return exact_with_overlay(a_exact, overlay_delta);
        }
        if (t < a_time)
        {
            return std::nullopt;
        }
        const double share = static_cast<double>((t - a_time).count()) / static_cast<double>((b_time - a_time).count());
        return lerp_mixed_exact_int64(a_num, a_exact, b_num, b_exact, share, overlay_delta);
    }
    std::optional<control::Value> exact_end(std::optional<std::int64_t> base, double overlay_delta,
                                            std::optional<double>) const override
    {
        return exact_with_overlay(points_.empty() ? base : exact_at(points_.size() - 1), overlay_delta);
    }

private:
    std::optional<std::int64_t> exact_at(std::size_t idx) const noexcept
    {
        return idx < exact_values_.size() ? exact_values_[idx] : std::nullopt;
    }

    std::vector<signal::Point> points_;
    std::vector<std::optional<std::int64_t>> exact_values_;
    bool hold_;
};

} // namespace

std::uint64_t seed_of_variable(std::uint64_t seed, std::string_view variable) noexcept
{
    // FNV-1a over the seed's eight bytes (the lowest first) and the name's: whole numbers of 64
    // bits alone, so the same everywhere. vehicle_sil::signal mixes the result further.
    std::uint64_t hash = 0xCBF29CE484222325ULL;
    const auto take = [&hash](std::uint64_t byte) {
        hash ^= byte;
        hash *= 0x100000001B3ULL;
    };
    for (int shift = 0; shift < 64; shift += 8)
    {
        take((seed >> shift) & 0xFFU);
    }
    for (const char c : variable)
    {
        take(static_cast<unsigned char>(c));
    }
    return hash;
}

std::shared_ptr<const Waveform> ramp_shape(double to, SimDuration length, std::optional<std::int64_t> exact_to)
{
    return std::make_shared<Ramp>(to, length, exact_to);
}

std::shared_ptr<const Waveform> sine_shape(double amplitude, Periodic p)
{
    return around(amplitude, [p](SimDuration t) { return signal::sine(t, p.period, p.phase_deg); });
}

std::shared_ptr<const Waveform> triangle_shape(double amplitude, Periodic p)
{
    return around(amplitude, [p](SimDuration t) { return signal::triangle(t, p.period, p.phase_deg); });
}

std::shared_ptr<const Waveform> sawtooth_shape(double amplitude, Periodic p, bool falling)
{
    return around(amplitude, [p, falling](SimDuration t) { return signal::sawtooth(t, p.period, falling, p.phase_deg); });
}

std::shared_ptr<const Waveform> square_shape(double amplitude, Periodic p, double duty)
{
    return around(amplitude, [p, duty](SimDuration t) { return signal::square(t, p.period, duty, p.phase_deg) ? 1.0 : -1.0; });
}

std::shared_ptr<const Waveform> noise_shape(double amplitude, SimDuration hold, std::uint64_t seed, bool gaussian)
{
    return around(amplitude, [hold, seed, gaussian](SimDuration t) {
        return gaussian ? signal::noise_gaussian(t, hold, seed) : signal::noise_uniform(t, hold, seed);
    });
}

std::shared_ptr<const Waveform> chirp_shape(double amplitude, double from_hz, double to_hz, SimDuration length, signal::Sweep sweep)
{
    return around(amplitude, [=](SimDuration t) { return signal::chirp(t, from_hz, to_hz, length, sweep); });
}

std::shared_ptr<const Waveform> pulse_shape(double value, std::optional<std::int64_t> exact_value)
{
    return std::make_shared<Pulse>(value, exact_value);
}

std::shared_ptr<const Waveform> square_levels_shape(double low, double high, Periodic periodic, double duty,
                                                    std::optional<std::int64_t> exact_low,
                                                    std::optional<std::int64_t> exact_high)
{
    return std::make_shared<SquareLevels>(low, high, periodic, duty, exact_low, exact_high);
}

std::shared_ptr<const Waveform> lag_shape(double to, SimDuration tau, SimDuration length, bool settle,
                                          std::optional<std::int64_t> exact_to)
{
    return std::make_shared<Lag>(to, tau, length, settle, exact_to);
}

std::shared_ptr<const Waveform> chatter_shape(double to, SimDuration interval, std::optional<std::uint64_t> seed,
                                              std::optional<std::int64_t> exact_to)
{
    return std::make_shared<Chatter>(to, interval, seed, exact_to);
}

std::shared_ptr<const Waveform> points_shape(std::vector<signal::Point> points, bool hold,
                                             std::vector<std::optional<std::int64_t>> exact_values)
{
    return std::make_shared<Points>(std::move(points), hold, std::move(exact_values));
}

} // namespace vehicle_sil::scenario::detail
