// SPDX-License-Identifier: MIT
//
// The waveforms of vehicle_sil::signal (signal/waveform.hpp): their values at given times, and
// that each depends on the time alone.
#include "test_harness.hpp"

#include "vehicle_sil/signal/waveform.hpp"

#include <array>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil::signal;

/// Equal but for the rounding of a few operations (the sine and the exponential are not exact).
bool near(double actual, double expected, double tolerance = 1e-9)
{
    return std::fabs(actual - expected) <= tolerance;
}

} // namespace

TEST_CASE(signal_sine_triangle_and_sawtooth_have_their_corners_at_the_quarters_of_a_period)
{
    // At 0, a quarter, a half, three quarters, and the same one period later.
    const std::array<Nanos, 5> times = {0ms, 50ms, 100ms, 150ms, 200ms};
    const std::array<double, 5> sines = {0.0, 1.0, 0.0, -1.0, 0.0};
    const std::array<double, 5> saws = {-1.0, -0.5, 0.0, 0.5, -1.0};
    for (std::size_t i = 0; i < times.size(); ++i)
    {
        CHECK(near(sine(times[i], 200ms), sines[i]));
        CHECK(near(sine(times[i] + 200ms, 200ms), sines[i]));
        // The triangle and the sawtooth are exact: no function of the C library is in them.
        CHECK_EQ(triangle(times[i], 200ms), sines[i]);
        CHECK_EQ(triangle(times[i] + 600ms, 200ms), sines[i]);
        CHECK_EQ(sawtooth(times[i], 200ms), saws[i]);
        CHECK_EQ(sawtooth(times[i], 200ms, true), -saws[i]);
    }
    CHECK_EQ(triangle(25ms, 200ms), 0.5);
    CHECK_EQ(triangle(125ms, 200ms), -0.5);
    // The last nanosecond of a period is not the next period's first.
    CHECK(sawtooth(Nanos{200ms} - Nanos{1}, 200ms) > 0.99999);
    CHECK_EQ(sawtooth(200ms, 200ms), -1.0);
}

TEST_CASE(signal_phase_moves_the_start_within_the_period)
{
    // 90 degrees: a quarter of a period in.
    CHECK(near(sine(0ms, 200ms, 90.0), 1.0));
    CHECK_EQ(triangle(0ms, 200ms, 90.0), 1.0);
    CHECK_EQ(triangle(50ms, 200ms, 90.0), 0.0);
    CHECK_EQ(sawtooth(0ms, 200ms, false, 180.0), 0.0);
    // A phase is a place in the period: 360 more or less is the same, and so is a negative one.
    CHECK_EQ(triangle(30ms, 200ms, 450.0), triangle(30ms, 200ms, 90.0));
    CHECK_EQ(triangle(30ms, 200ms, -270.0), triangle(30ms, 200ms, 90.0));
    CHECK_EQ(triangle(0ms, 200ms, -90.0), -1.0);
    CHECK(square(0ms, 100ms, 25.0, 0.0));
    CHECK(!square(0ms, 100ms, 25.0, 90.0)); // begins where the high quarter is over
    CHECK(square(0ms, 100ms, 25.0, -90.0) == square(75ms, 100ms, 25.0));
}

TEST_CASE(signal_square_is_high_for_its_duty_from_the_start_of_each_period)
{
    CHECK(square(0ms, 100ms));
    CHECK(square(49ms, 100ms));
    CHECK(!square(50ms, 100ms));
    CHECK(!square(99ms, 100ms));
    CHECK(square(100ms, 100ms));
    CHECK(square(24ms, 100ms, 25.0));
    CHECK(!square(25ms, 100ms, 25.0));
    // 0 is never high, 100 always; what is outside counts as the nearest of them.
    for (const Nanos t : {Nanos{0ms}, Nanos{1ms}, Nanos{50ms}, Nanos{99ms}, Nanos{100ms}})
    {
        CHECK(!square(t, 100ms, 0.0));
        CHECK(square(t, 100ms, 100.0));
        CHECK(!square(t, 100ms, -5.0));
        CHECK(square(t, 100ms, 130.0));
    }
    CHECK_EQ(square_high_time(30ms, 25.0).count(), 7'500'000);
}

TEST_CASE(signal_random_numbers_are_the_same_on_every_platform)
{
    // The numbers themselves: integer arithmetic and one exact conversion, so every compiler and
    // C library must give these bits.
    CHECK_EQ(unit_random(7, 0), 0.30634753597431719);
    CHECK_EQ(unit_random(7, 1), 0.10319287176746084);
    CHECK_EQ(unit_random(7, 2), 0.90165521735338938);
    CHECK_EQ(unit_random(0, 0), 0.13870941014555427);
    CHECK_EQ(unit_random(7, 0, 1), 0.94610741263166598);
    CHECK_EQ(noise_uniform(20ms, 10ms, 7), 0.80331043470677876);
    CHECK_EQ(noise_gaussian(30ms, 10ms, 7), -1.6354912973943989);
    CHECK_EQ(chatter_edge(1, 10ms, 5).count(), 11'194'388);
}

TEST_CASE(signal_noise_depends_on_the_stretch_of_time_and_the_seed_alone)
{
    // Every time within one stretch of `hold` has the stretch's value, in whatever order asked.
    const double third = noise_uniform(30ms, 10ms, 42);
    CHECK_EQ(noise_uniform(39'999'999ns, 10ms, 42), third);
    CHECK_EQ(noise_uniform(35ms, 10ms, 42), third);
    CHECK(noise_uniform(40ms, 10ms, 42) != third);
    CHECK(noise_uniform(30ms, 10ms, 43) != third);
    CHECK_EQ(noise_uniform(30ms, 10ms, 42), third);
    CHECK_EQ(noise_gaussian(31ms, 10ms, 42), noise_gaussian(38ms, 10ms, 42));

    // Evenly from -1 to 1; and a bell of standard deviation 1 that stays within 6.
    double sum = 0.0, squares = 0.0, bellSum = 0.0, bellSquares = 0.0;
    const int count = 20000;
    for (int i = 0; i < count; ++i)
    {
        const double u = noise_uniform(Nanos{1ms} * i, 1ms, 3);
        const double g = noise_gaussian(Nanos{1ms} * i, 1ms, 3);
        CHECK(u >= -1.0 && u < 1.0);
        CHECK(g >= -6.0 && g <= 6.0);
        sum += u;
        squares += u * u;
        bellSum += g;
        bellSquares += g * g;
    }
    CHECK(near(sum / count, 0.0, 0.02));
    CHECK(near(squares / count, 1.0 / 3.0, 0.02));
    CHECK(near(bellSum / count, 0.0, 0.03));
    CHECK(near(bellSquares / count, 1.0, 0.05));
}

TEST_CASE(signal_chirp_sweeps_its_frequency_without_a_jump_of_the_phase)
{
    // 1 Hz to 3 Hz in one second: 2 periods in all, 0.3125 of them after a quarter of the time.
    CHECK(near(chirp(0ms, 1.0, 3.0, 1s), 0.0));
    CHECK(near(chirp(250ms, 1.0, 3.0, 1s), std::sin(2.0 * 3.14159265358979323846 * 0.3125)));
    CHECK(near(chirp(500ms, 1.0, 3.0, 1s), -1.0));
    CHECK(near(chirp(1s, 1.0, 3.0, 1s), 0.0, 1e-6));
    // The same frequency at both ends is a sine, for either sweep.
    for (const Sweep sweep : {Sweep::Linear, Sweep::Log})
    {
        CHECK(near(chirp(125ms, 2.0, 2.0, 1s, sweep), 1.0));
        CHECK(near(chirp(70ms, 2.0, 2.0, 1s, sweep), sine(70ms, 500ms)));
    }
    // Log, 1 Hz to 4 Hz: 3 / ln 4 periods in all.
    CHECK(near(chirp(1s, 1.0, 4.0, 1s, Sweep::Log), std::sin(2.0 * 3.14159265358979323846 * 3.0 / std::log(4.0)), 1e-6));
    CHECK(near(chirp_frequency(500ms, 1.0, 3.0, 1s), 2.0));
    CHECK(near(chirp_frequency(500ms, 1.0, 4.0, 1s, Sweep::Log), 2.0));
    // No jump: neighbouring times give neighbouring values, also where the frequency is highest.
    for (Nanos t{0}; t < 1s; t += 100us)
    {
        CHECK(std::fabs(chirp(t + 100us, 1.0, 40.0, 1s, Sweep::Log) - chirp(t, 1.0, 40.0, 1s, Sweep::Log)) < 0.03);
    }
}

TEST_CASE(signal_lag_goes_most_of_the_way_in_a_few_time_constants)
{
    CHECK_EQ(lag(0ms, 200ms), 0.0);
    CHECK(near(lag(200ms, 200ms), 1.0 - std::exp(-1.0)));
    CHECK(near(lag(1s, 200ms), 0.9932620530009145));
    CHECK(lag(100ms, 200ms) < lag(101ms, 200ms));
}

TEST_CASE(signal_chatter_is_closed_first_and_changes_at_its_edges)
{
    // Without a seed: every interval.
    CHECK(chatter(0ms, 10ms));
    CHECK(chatter(9ms, 10ms));
    CHECK(!chatter(10ms, 10ms));
    CHECK(!chatter(19ms, 10ms));
    CHECK(chatter(20ms, 10ms));
    // With one: each change up to a quarter of the interval early or late, so in the order of
    // their numbers, and the value changes exactly there.
    for (const std::uint64_t seed : {1u, 5u, 99u})
    {
        Nanos before{0};
        for (std::uint64_t k = 1; k <= 200; ++k)
        {
            const Nanos edge = chatter_edge(k, 10ms, seed);
            const Nanos regular = Nanos{10ms} * static_cast<std::int64_t>(k);
            CHECK(edge >= regular - 2500us && edge < regular + 2500us);
            CHECK(edge - before >= 5ms && edge - before <= 15ms);
            CHECK_EQ(chatter(edge - 1ns, 10ms, seed), k % 2 == 1);
            CHECK_EQ(chatter(edge, 10ms, seed), k % 2 == 0);
            before = edge;
        }
    }
    CHECK(chatter_edge(3, 10ms, 1) != chatter_edge(3, 10ms, 2));
}

TEST_CASE(signal_points_are_joined_by_lines_or_kept)
{
    const std::vector<Point> table = {{100ms, 50.0}, {400ms, 20.0}, {500ms, 20.0}};
    // Before the first point: the line from `before` at 0, or `before` itself.
    CHECK_EQ(points_linear(table, 0ms, 10.0), 10.0);
    CHECK_EQ(points_linear(table, 50ms, 10.0), 30.0);
    CHECK_EQ(points_hold(table, 99ms, 10.0), 10.0);
    CHECK_EQ(points_linear(table, 100ms, 10.0), 50.0);
    CHECK_EQ(points_hold(table, 100ms, 10.0), 50.0);
    CHECK_EQ(points_linear(table, 250ms, 10.0), 35.0);
    CHECK_EQ(points_hold(table, 399ms, 10.0), 50.0);
    CHECK_EQ(points_hold(table, 400ms, 10.0), 20.0);
    // From the last point on: its value.
    CHECK_EQ(points_linear(table, 500ms), 20.0);
    CHECK_EQ(points_linear(table, 9s), 20.0);
    CHECK_EQ(points_hold(table, 9s), 20.0);
    // A table that begins at 0 does not look at `before`.
    const std::vector<Point> fromZero = {{0ms, 1.0}, {10ms, 3.0}};
    CHECK_EQ(points_linear(fromZero, 0ms, 77.0), 1.0);
    CHECK_EQ(points_linear(fromZero, 5ms, 77.0), 2.0);
    CHECK_EQ(points_hold(fromZero, 0ms, 77.0), 1.0);
    CHECK_EQ(points_linear({}, 5ms, 77.0), 77.0);
    CHECK_EQ(points_hold({}, 5ms, 77.0), 77.0);
}

TEST_CASE(signal_time_in_period_is_where_the_shapes_read_their_value)
{
    CHECK(time_in_period(0ms, 40ms) == Nanos{0ms});
    CHECK(time_in_period(130ms, 40ms) == Nanos{10ms});
    CHECK(time_in_period(-10ms, 40ms) == Nanos{30ms});
    // 45 degrees: the time 0 is an eighth of a period in.
    CHECK(time_in_period(0ms, 40ms, 45.0) == Nanos{5ms});
    CHECK(time_in_period(38ms, 40ms, 45.0) == Nanos{3ms});
    // A square is high while that time is under its high time.
    CHECK(square_high_time(40ms, 37.5) == Nanos{15ms});
    CHECK(square(10ms, 40ms, 37.5, 45.0) == (time_in_period(10ms, 40ms, 45.0) < square_high_time(40ms, 37.5)));
}

TEST_CASE(signal_chirp_may_begin_or_end_at_0_hz_on_a_linear_sweep)
{
    // 0 Hz to 4 Hz in one second: 2 x^2 periods after x seconds.
    CHECK(near(chirp(0ms, 0.0, 4.0, 1s), 0.0));
    CHECK(near(chirp(250ms, 0.0, 4.0, 1s), std::sin(2.0 * 3.14159265358979323846 * 0.125)));
    CHECK(near(chirp(500ms, 0.0, 4.0, 1s), 0.0, 1e-6));
    // 4 Hz to 0 Hz: 4 x - 2 x^2.
    CHECK(near(chirp(250ms, 4.0, 0.0, 1s), std::sin(2.0 * 3.14159265358979323846 * 0.875)));
    CHECK(near(chirp_frequency(500ms, 0.0, 4.0, 1s), 2.0));
}

TEST_CASE(signal_arguments_a_function_is_not_for_give_a_value_and_do_not_trap)
{
    // A period, hold, interval or time constant of 0 or less: the middle (0), low, closed, there.
    for (const Nanos none : {Nanos{0}, Nanos{-5ms}})
    {
        CHECK(time_in_period(7ms, none, 90.0) == Nanos{0});
        CHECK_EQ(sine(7ms, none), 0.0);
        CHECK_EQ(triangle(7ms, none, 90.0), 0.0);
        CHECK_EQ(sawtooth(7ms, none), 0.0);
        CHECK_EQ(sawtooth(7ms, none, true), 0.0);
        CHECK(!square(7ms, none));
        CHECK(!square(7ms, none, 100.0));
        CHECK(square_high_time(none, 50.0) == Nanos{0});
        CHECK_EQ(noise_uniform(7ms, none, 1), 0.0);
        CHECK_EQ(noise_gaussian(7ms, none, 1), 0.0);
        CHECK_EQ(chirp(7ms, 1.0, 2.0, none), 0.0);
        CHECK_EQ(chirp_frequency(7ms, 1.0, 2.0, none), 1.0);
        CHECK_EQ(lag(7ms, none), 1.0);
        CHECK(chatter(7ms, none));
        CHECK(chatter(7ms, none, 3));
    }
    // A log sweep from or to 0 Hz, a negative frequency, one that is not a number.
    CHECK_EQ(chirp(7ms, 0.0, 2.0, 1s, Sweep::Log), 0.0);
    CHECK_EQ(chirp(7ms, 2.0, 0.0, 1s, Sweep::Log), 0.0);
    CHECK_EQ(chirp(7ms, -1.0, 2.0, 1s), 0.0);
    CHECK_EQ(chirp(7ms, 1.0, std::nan(""), 1s), 0.0);
    CHECK_EQ(chirp_frequency(7ms, 0.0, 2.0, 1s, Sweep::Log), 0.0);
    // A phase that is not a number is no phase; a duty that is not one is 0.
    CHECK_EQ(triangle(10ms, 40ms, std::nan("")), triangle(10ms, 40ms));
    CHECK_EQ(triangle(10ms, 40ms, HUGE_VAL), triangle(10ms, 40ms));
    CHECK(!square(0ms, 40ms, std::nan("")));
    // Points with one time twice, and a time before a first point at 0: the later point's value.
    const std::array<Point, 3> twice{Point{0ms, 1.0}, Point{10ms, 2.0}, Point{10ms, 5.0}};
    CHECK_EQ(points_linear(twice, 10ms), 5.0);
    CHECK_EQ(points_linear(twice, 5ms), 1.5);
    CHECK_EQ(points_linear(twice, -5ms, 77.0), 1.0);
}

TEST_CASE(signal_points_linear_exact_int32_and_overflow_safe)
{
    // Independent exact rational oracle for round-half-away-from-zero of a + (b - a) * dt / span.
    const auto exact_round_half_away = [](std::int64_t a, std::int64_t b, std::int64_t dt, std::int64_t span) -> std::int64_t {
        if (span <= 0 || dt >= span)
        {
            return b;
        }
        if (dt <= 0 || a == b)
        {
            return a;
        }
        const bool up = b > a;
        const std::uint64_t diff = up ? static_cast<std::uint64_t>(b - a) : static_cast<std::uint64_t>(a - b);
        const std::int64_t g = std::gcd(dt, span);
        const auto num = static_cast<std::uint64_t>(dt / g);
        const auto den = static_cast<std::uint64_t>(span / g);
        // Verify portable uint64_t fallback matches mul_div_rem identically.
        const auto qr_u64 = detail::mul_div_rem_u64(diff, num, den);
        const auto qr = detail::mul_div_rem(diff, num, den);
        CHECK_EQ(qr_u64.quot, qr.quot);
        CHECK_EQ(qr_u64.rem, qr.rem);
#ifdef __SIZEOF_INT128__
        __extension__ using Uint128 = unsigned __int128;
        const Uint128 prod = static_cast<Uint128>(diff) * static_cast<Uint128>(num);
        CHECK_EQ(qr_u64.quot, static_cast<std::uint64_t>(prod / den));
        CHECK_EQ(qr_u64.rem, static_cast<std::uint64_t>(prod % den));
#endif
        const std::int64_t whole = up ? (a + static_cast<std::int64_t>(qr.quot)) : (a - static_cast<std::int64_t>(qr.quot));
        if (qr.rem == 0)
        {
            return whole;
        }
        const std::uint64_t comp = den - qr.rem;
        if (qr.rem < comp)
        {
            return whole;
        }
        if (qr.rem > comp)
        {
            return up ? (whole + 1) : (whole - 1);
        }
        // Exact .5 midpoint: round half away from zero.
        const std::int64_t lo = up ? whole : (whole - 1);
        const std::int64_t hi = up ? (whole + 1) : whole;
        // Midpoint is lo + 0.5: negative if lo < 0 (rounds to lo), positive if lo >= 0 (rounds to hi).
        return lo < 0 ? lo : hi;
    };

    // Apply the same 2^-30 grid snap used by scenario::detail::value_of_type for |v| < 2^22.
    const auto snap_and_round = [](double v) -> std::int64_t {
        if (std::fabs(v) < 0x1p22)
        {
            v = std::round(v * 0x1p30) * 0x1p-30;
        }
        return static_cast<std::int64_t>(std::round(v));
    };

    const auto check_sym = [&](std::int64_t a, std::int64_t b, Nanos dt, Nanos span) {
        const std::array<Point, 2> fwdSeg{Point{0ns, static_cast<double>(a)}, Point{span, static_cast<double>(b)}};
        const std::array<Point, 2> revSeg{Point{0ns, static_cast<double>(b)}, Point{span, static_cast<double>(a)}};
        const double fwd = points_linear(fwdSeg, dt);
        const double rev = points_linear(revSeg, span - dt);
        const double directFwd = detail::linear_interpolate(static_cast<double>(a), static_cast<double>(b), dt, span);
        const double directRev = detail::linear_interpolate(static_cast<double>(b), static_cast<double>(a), span - dt, span);
        CHECK_EQ(fwd, directFwd);
        CHECK_EQ(rev, directRev);
        const std::int64_t expected = exact_round_half_away(a, b, dt.count(), span.count());
        CHECK_EQ(static_cast<std::int64_t>(std::round(fwd)), expected);
        CHECK_EQ(static_cast<std::int64_t>(std::round(rev)), expected);
        // The 2^-30 grid-snap clearance applies only when int_grid_margin == true.
        const double gridFwd = detail::points_linear_impl(fwdSeg, dt, 0.0, true);
        const double gridRev = detail::points_linear_impl(revSeg, span - dt, 0.0, true);
        CHECK_EQ(gridFwd, detail::linear_interpolate(static_cast<double>(a), static_cast<double>(b), dt, span, true));
        CHECK_EQ(gridRev, detail::linear_interpolate(static_cast<double>(b), static_cast<double>(a), span - dt, span, true));
        CHECK_EQ(snap_and_round(gridFwd), expected);
        CHECK_EQ(snap_and_round(gridRev), expected);
    };

    // Previous int32_t half-integer regression cases.
    const std::array<Point, 2> segA{Point{0ms, -424493989.0}, Point{200ms, -1863205759.0}};
    CHECK_EQ(points_linear(segA, 70ms), -928043108.5);
    CHECK_EQ(std::llround(points_linear(segA, 70ms)), -928043109LL);
    check_sym(-424493989, -1863205759, 70ms, 200ms);

    const std::array<Point, 2> segB{Point{0ms, 155598469.0}, Point{200ms, -521690861.0}};
    CHECK_EQ(points_linear(segB, 70ms), -81452796.5);
    CHECK_EQ(std::llround(points_linear(segB, 70ms)), -81452797LL);
    check_sym(155598469, -521690861, 70ms, 200ms);

    // X4-03 long int32_t ramp counterexample: -2000000000 <-> 2002006003 over 4000006ms at 4000003ms / 3ms.
    check_sym(-2000000000, 2002006003, 4000003ms, 4000006ms);
    CHECK_EQ(std::llround(detail::linear_interpolate(-2000000000.0, 2002006003.0, 4000003ms, 4000006ms)), 2002003002LL);
    CHECK_EQ(std::llround(detail::linear_interpolate(2002006003.0, -2000000000.0, 3ms, 4000006ms)), 2002003002LL);

    // Near-half below/exact/above across large, small, zero-crossing, and 2^22 grid-threshold endpoints.
    check_sym(2000000000, 2000000001, 5000000ms, 10000001ms);
    check_sym(2000000000, 2000000001, 5000001ms, 10000001ms);
    check_sym(10, 11, 5000000ms, 10000001ms);
    check_sym(10, 11, 5000001ms, 10000001ms);
    check_sym(-11, -10, 5000000ms, 10000001ms);
    check_sym(-11, -10, 5000001ms, 10000001ms);
    check_sym(-1, 0, 5000000ms, 10000001ms);
    check_sym(-1, 0, 5000001ms, 10000001ms);
    check_sym(-1, 0, 5ms, 10ms);
    check_sym(0, 1, 5ms, 10ms);

    // 2^22 grid boundary (4194304): |mid| = 4194303.5 (< 2^22) vs |mid| = 4194304.5 (>= 2^22), both signs.
    const Nanos kTenBillionPlus1{10'000'000'001LL};
    const Nanos kFiveBillion{5'000'000'000LL};
    const Nanos kFiveBillionPlus1{5'000'000'001LL};
    for (const std::int64_t lo : {4194303LL, 4194304LL, -4194304LL, -4194305LL})
    {
        check_sym(lo, lo + 1, kFiveBillion, kTenBillionPlus1);
        check_sym(lo, lo + 1, kFiveBillionPlus1, kTenBillionPlus1);
        check_sym(lo, lo + 1, kFiveBillion, Nanos{10'000'000'000LL});
    }

    // Full int32_t endpoints and 31-year (~1e18 ns) spans.
    constexpr std::int64_t kMinI32 = -2147483648LL;
    constexpr std::int64_t kMaxI32 = 2147483647LL;
    const std::array<Point, 2> fullI32{Point{0ms, static_cast<double>(kMinI32)}, Point{20ms, static_cast<double>(kMaxI32)}};
    CHECK_EQ(points_linear(fullI32, 0ms), static_cast<double>(kMinI32));
    CHECK_EQ(points_linear(fullI32, 10ms), -0.5);
    CHECK_EQ(points_linear(fullI32, 20ms), static_cast<double>(kMaxI32));
    check_sym(kMinI32, kMaxI32, 10ms, 20ms);
    check_sym(kMinI32, 0, 7ns, 19ns);
    check_sym(0, kMaxI32, 13ns, 29ns);

    const Nanos k31YearsOdd{1'000'000'000'000'000'001LL}; // ~31.7 years in ns
    const Nanos k31YearsHalfLo{500'000'000'000'000'000LL};
    const Nanos k31YearsHalfHi{500'000'000'000'000'001LL};
    const Nanos k31YearsEven{1'000'000'000'000'000'000LL};
    check_sym(kMinI32, kMaxI32, k31YearsHalfLo, k31YearsOdd);
    check_sym(kMinI32, kMaxI32, k31YearsHalfHi, k31YearsOdd);
    check_sym(kMinI32, kMaxI32, k31YearsHalfLo, k31YearsEven);
    check_sym(kMinI32, kMaxI32, Nanos{333'333'333'333'333'333LL}, k31YearsOdd);
    check_sym(10, 11, k31YearsHalfLo, k31YearsOdd);
    check_sym(10, 11, k31YearsHalfHi, k31YearsOdd);

    // -0.0 preservation when a == b or dt <= 0 or dt >= span.
    CHECK(std::signbit(detail::linear_interpolate(-0.0, -0.0, 5ms, 10ms)));
    CHECK(std::signbit(detail::linear_interpolate(-0.0, 1.0, 0ms, 10ms)));
    CHECK(std::signbit(detail::linear_interpolate(1.0, -0.0, 10ms, 10ms)));

    // Public points_linear / default linear_interpolate preserves full 53-bit double precision
    // without the 2^-30 integer grid-snap flat plateau or discontinuity around k + 0.5.
    const std::array<Point, 2> unitTen{Point{0ms, 0.0}, Point{10s, 1.0}};
    const double p4995 = points_linear(unitTen, 4999999995ns);
    const double p4999 = points_linear(unitTen, 4999999999ns);
    const double p5001 = points_linear(unitTen, 5000000001ns);
    CHECK(near(p4999, 0.4999999999, 1e-15));
    CHECK(p4999 < 0.5);
    CHECK(p4995 < p4999);
    CHECK(near(p5001, 0.5000000001, 1e-15));
    CHECK(p5001 > 0.5);
    // int_grid_margin == true keeps near-half integer values on the exact side of 10.5 under 2^-30 snap.
    CHECK_EQ(snap_and_round(detail::linear_interpolate(10.0, 11.0, kFiveBillion, kTenBillionPlus1, true)), 10LL);
    CHECK_EQ(snap_and_round(detail::linear_interpolate(10.0, 11.0, kFiveBillionPlus1, kTenBillionPlus1, true)), 11LL);

    // Fractional endpoints for integer signals (int_grid_margin == true) canonicalize direction
    // and use std::fma so forward and reverse ramps/segments agree at symmetric times.
    const double fracFwd = detail::linear_interpolate(0.1, 10000000.0, 60ms, 110ms, true);
    const double fracRev = detail::linear_interpolate(10000000.0, 0.1, 50ms, 110ms, true);
    CHECK_EQ(fracFwd, fracRev);
    CHECK_EQ(snap_and_round(fracFwd), 5454546LL);
    CHECK_EQ(snap_and_round(fracRev), 5454546LL);
    const std::array<Point, 2> fracFwdSeg{Point{0ms, 0.1}, Point{110ms, 10000000.0}};
    const std::array<Point, 2> fracRevSeg{Point{0ms, 10000000.0}, Point{110ms, 0.1}};
    CHECK_EQ(snap_and_round(detail::points_linear_impl(fracFwdSeg, 60ms, 0.0, true)), 5454546LL);
    CHECK_EQ(snap_and_round(detail::points_linear_impl(fracRevSeg, 50ms, 0.0, true)), 5454546LL);
    // Real path (int_grid_margin == false) matches public points_linear within FP contraction
    // tolerance (Clang -O1 default -ffp-contract=on can differ by 1 ULP across call sites).
    const double realFrac = detail::linear_interpolate(0.1, 10000000.0, 60ms, 110ms, false);
    const double realFracSeg = points_linear(fracFwdSeg, 60ms);
    CHECK(near(realFrac, realFracSeg, 1e-8));
    CHECK(near(realFrac, 5454545.5, 1e-8));

    // Huge Real spans remain finite and accurate via the double formula.
    const std::array<Point, 2> hugeReal{Point{0ms, -1e307}, Point{1000ms, 1e307}};
    const double midHuge = points_linear(hugeReal, 333ms);
    CHECK(std::isfinite(midHuge));
    CHECK(near(midHuge / 1e307, -1.0 + 2.0 * 0.333, 1e-12));
}
