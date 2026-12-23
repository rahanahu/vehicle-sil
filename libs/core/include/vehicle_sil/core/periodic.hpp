// SPDX-License-Identifier: MIT
//
// The rules of work in fixed steps that Ecu::every() and Ecu::at() follow on every place an ECU
// runs (Peer on SIL Kit, the ECUs of LocalBench). Header only, without SIL Kit
// (vehicle_sil::sim_base).
#pragma once

#include "vehicle_sil/core/sim_time.hpp"

#include <functional>
#include <optional>
#include <stdexcept>
#include <utility>

namespace vehicle_sil {

namespace detail {

inline void validate_periodic_arguments(SimDuration period, const std::function<void(SimTime)>& fn)
{
    if (period <= SimDuration::zero())
    {
        throw std::invalid_argument("vehicle_sil::periodic: the period must be > 0");
    }
    if (!fn)
    {
        throw std::invalid_argument("vehicle_sil::periodic: empty function");
    }
}

/// Wraps `fn` so that it runs on the first received step `t0`, then in the first step at or after
/// `t0 + period`, `t0 + 2 * period`, ... (once per step at most; a step that passes several
/// boundaries runs it once and preserves the sub-period remainder). Call the result with the start
/// time of every step, in non-decreasing order; `fn` always receives the absolute `now`.
/// std::invalid_argument for period <= 0 or an empty function.
[[nodiscard]] inline std::function<void(SimTime)> periodic_from_first_step(SimDuration period,
                                                                           std::function<void(SimTime)> fn)
{
    validate_periodic_arguments(period, fn);
    return [period, last = std::optional<SimTime>{}, fn = std::move(fn)](SimTime now) mutable {
        if (!last)
        {
            last = now;
            fn(now);
            return;
        }
        const SimDuration elapsed = now - *last;
        if (elapsed < period)
        {
            return;
        }
        *last = now - (elapsed % period);
        fn(now);
    };
}

} // namespace detail

/// Wraps `fn` so that it runs in the first step at or after 0, period, 2 * period, ... (once
/// per step at most; a step that passes several of them runs it once). Call the result with
/// the start time of every step, in increasing order. std::invalid_argument for period <= 0 or
/// an empty function.
///
/// The period need not be a multiple of the step: with steps of 10 and a period of 25, `fn` runs
/// at 0, 30, 50, 80, 100, ...
[[nodiscard]] inline std::function<void(SimTime)> periodic(SimDuration period, std::function<void(SimTime)> fn)
{
    detail::validate_periodic_arguments(period, fn);
    return [period, due = SimTime{}, fn = std::move(fn)](SimTime now) mutable {
        if (now < due)
        {
            return;
        }
        // Skip the times this step passed: once per step.
        due += period * ((now - due) / period + 1);
        fn(now);
    };
}

/// Wraps `fn` so that it runs once, in the first step at or after `time` (the first step if
/// `time` is before it). The step need not land on `time`: with steps of 10, a time of 25 runs
/// at 30. Call the result with the start time of every step, in increasing order; after the run
/// it does nothing, and if no step reaches `time` it never runs. std::invalid_argument for an
/// empty function.
[[nodiscard]] inline std::function<void(SimTime)> once_at(SimTime time, std::function<void(SimTime)> fn)
{
    if (!fn)
    {
        throw std::invalid_argument("vehicle_sil::once_at: empty function");
    }
    return [time, done = false, fn = std::move(fn)](SimTime now) mutable {
        if (done || now < time)
        {
            return;
        }
        done = true; // before the call: a function that throws does not run again
        fn(now);
    };
}

} // namespace vehicle_sil
