// SPDX-License-Identifier: MIT
#include "vehicle_sil/scenario/detail/scenario_shapes.hpp"
#include "vehicle_sil/scenario/detail/scenario_line.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <utility>

namespace vehicle_sil::scenario::detail {

namespace {

inline constexpr std::int64_t kSafeIntDouble = std::int64_t{1} << 51;
inline constexpr double kTwoPow64 = 18446744073709551616.0; // 2^64

[[nodiscard]] bool exact_pair_safe_in_double(std::int64_t a, std::int64_t b) noexcept
{
    return a > -kSafeIntDouble && a < kSafeIntDouble && b > -kSafeIntDouble && b < kSafeIntDouble;
}

/// Overflow-free integer linear interpolation strictly within `[min(a, b), max(a, b)]`
/// matching `value_of_type()` halves-away-from-zero rounding.
[[nodiscard]] std::int64_t lerp_exact_int64(std::int64_t a, std::int64_t b, double share) noexcept
{
    if (a == b || !(share > 0.0))
    {
        return a;
    }
    if (share >= 1.0)
    {
        return b;
    }
    const bool up = b > a;
    const auto ua = static_cast<std::uint64_t>(a);
    const auto ub = static_cast<std::uint64_t>(b);
    const std::uint64_t dist = up ? (ub - ua) : (ua - ub);
    double d_step = static_cast<double>(dist) * share;
    if (d_step < 0x1p22)
    {
        d_step = std::round(d_step * 0x1p30) * 0x1p-30;
    }
    std::uint64_t step = 0;
    if (d_step < 0x1p52)
    {
        const double fl = std::floor(d_step);
        const auto fl_u = static_cast<std::uint64_t>(fl);
        if (d_step - fl == 0.5)
        {
            if (up)
            {
                const auto at = static_cast<std::int64_t>(ua + std::min(dist, fl_u));
                step = at >= 0 ? fl_u + 1 : fl_u;
            }
            else
            {
                const auto at = static_cast<std::int64_t>(ua - std::min(dist, fl_u));
                step = at <= 0 ? fl_u + 1 : fl_u;
            }
        }
        else
        {
            step = static_cast<std::uint64_t>(std::round(d_step));
        }
    }
    else
    {
        const double rounded = std::round(d_step);
        step = (!std::isfinite(rounded) || rounded >= kTwoPow64) ? dist : static_cast<std::uint64_t>(rounded);
    }
    step = std::min(step, dist);
    return static_cast<std::int64_t>(up ? (ua + step) : (ua - step));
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
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base) const override
    {
        if (t <= SimDuration::zero())
        {
            return base ? std::optional<control::Value>{control::Value{*base}} : std::nullopt;
        }
        if (t >= length_)
        {
            return exact_to_ ? std::optional<control::Value>{control::Value{*exact_to_}} : std::nullopt;
        }
        if (!base || !exact_to_)
        {
            return std::nullopt;
        }
        if (*base == *exact_to_)
        {
            return control::Value{*base};
        }
        if (exact_pair_safe_in_double(*base, *exact_to_))
        {
            return std::nullopt;
        }
        const double share = static_cast<double>(t.count()) / static_cast<double>(length_.count());
        return control::Value{lerp_exact_int64(*base, *exact_to_, share)};
    }
    std::optional<std::int64_t> exact_end(std::optional<std::int64_t>) const override { return exact_to_; }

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
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base) const override
    {
        if (!base)
        {
            return std::nullopt;
        }
        const double delta = amplitude_ * factor_(t);
        if (delta == 0.0)
        {
            return control::Value{*base};
        }
        if (*base > -kSafeIntDouble && *base < kSafeIntDouble &&
            std::fabs(delta) < static_cast<double>(kSafeIntDouble))
        {
            return std::nullopt;
        }
        return add_exact_int64_or_overflow(*base, delta);
    }
    std::optional<std::int64_t> exact_end(std::optional<std::int64_t> base) const override { return base; }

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
    std::optional<control::Value> exact_value(SimDuration, std::optional<std::int64_t>) const override
    {
        return exact_value_ ? std::optional<control::Value>{control::Value{*exact_value_}} : std::nullopt;
    }
    std::optional<std::int64_t> exact_end(std::optional<std::int64_t> base) const override { return base; }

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
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t>) const override
    {
        const auto chosen = signal::square(t, periodic_.period, duty_, periodic_.phase_deg) ? exact_high_ : exact_low_;
        return chosen ? std::optional<control::Value>{control::Value{*chosen}} : std::nullopt;
    }
    std::optional<std::int64_t> exact_end(std::optional<std::int64_t>) const override { return exact_low_; }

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
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base) const override
    {
        const auto exact = eval_exact(t, base);
        return exact ? std::optional<control::Value>{control::Value{*exact}} : std::nullopt;
    }
    std::optional<std::int64_t> exact_end(std::optional<std::int64_t> base) const override
    {
        return settle_ ? exact_to_ : eval_exact(length_, base);
    }

private:
    std::optional<std::int64_t> eval_exact(SimDuration t, std::optional<std::int64_t> base) const
    {
        if (tau_ <= SimDuration::zero())
        {
            return exact_to_;
        }
        if (t == SimDuration::zero())
        {
            return base;
        }
        if (!base || !exact_to_)
        {
            return std::nullopt;
        }
        if (*base == *exact_to_)
        {
            return *base;
        }
        if (exact_pair_safe_in_double(*base, *exact_to_))
        {
            return std::nullopt;
        }
        return lerp_exact_int64(*base, *exact_to_, signal::lag(t, tau_));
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
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base) const override
    {
        const auto chosen = signal::chatter(t, interval_, seed_) ? exact_to_ : base;
        return chosen ? std::optional<control::Value>{control::Value{*chosen}} : std::nullopt;
    }
    std::optional<std::int64_t> exact_end(std::optional<std::int64_t>) const override { return exact_to_; }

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
    std::optional<control::Value> exact_value(SimDuration t, std::optional<std::int64_t> base) const override
    {
        if (points_.empty())
        {
            return base ? std::optional<control::Value>{control::Value{*base}} : std::nullopt;
        }
        const auto wrap = [](std::optional<std::int64_t> v) -> std::optional<control::Value> {
            return v ? std::optional<control::Value>{control::Value{*v}} : std::nullopt;
        };
        if (hold_)
        {
            const auto next = std::upper_bound(points_.begin(), points_.end(), t,
                                               [](SimDuration time, const signal::Point& p) { return time < p.time; });
            if (next == points_.begin())
            {
                return wrap(base);
            }
            return wrap(exact_at(static_cast<std::size_t>((next - 1) - points_.begin())));
        }
        if (t >= points_.back().time)
        {
            return wrap(exact_at(points_.size() - 1));
        }
        const auto next = std::upper_bound(points_.begin(), points_.end(), t,
                                           [](SimDuration time, const signal::Point& p) { return time < p.time; });
        const auto next_idx = static_cast<std::size_t>(next - points_.begin());
        const SimDuration a_time = next == points_.begin() ? SimDuration::zero() : points_[next_idx - 1].time;
        const std::optional<std::int64_t> a_exact = next == points_.begin() ? base : exact_at(next_idx - 1);
        const SimDuration b_time = points_[next_idx].time;
        const std::optional<std::int64_t> b_exact = exact_at(next_idx);
        if (b_time <= a_time)
        {
            return wrap(b_exact);
        }
        if (t == a_time)
        {
            return wrap(a_exact);
        }
        if (t < a_time || !a_exact || !b_exact)
        {
            return std::nullopt;
        }
        if (*a_exact == *b_exact)
        {
            return control::Value{*a_exact};
        }
        if (exact_pair_safe_in_double(*a_exact, *b_exact))
        {
            return std::nullopt;
        }
        const double share = static_cast<double>((t - a_time).count()) / static_cast<double>((b_time - a_time).count());
        return control::Value{lerp_exact_int64(*a_exact, *b_exact, share)};
    }
    std::optional<std::int64_t> exact_end(std::optional<std::int64_t> base) const override
    {
        return points_.empty() ? base : exact_at(points_.size() - 1);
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
