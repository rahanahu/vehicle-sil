// SPDX-License-Identifier: MIT
//
// The line of one input of a scenario: where the scenario left the variable (its base), and the
// ramp or wave that moves it now. The scenario's engine (scenario_run.hpp) keeps one per variable
// it writes: a step that begins puts what it does on the line (a set its value, a ramp or a wave
// its motion), and a motion that does not name where it starts reads that from the line.
//
// The value of a motion at a time comes from one function, motion_number(), and motion_value()
// is that value as the variable's type has it. On top of the line there may be an overlay (a
// dither): a function of the virtual time itself that is added before the type is applied. What
// the engine sends is Line::written(): the number of what is written, plus the overlay then, as
// the variable's type has it. Whatever shows a line without running it has to call the same.
#pragma once

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/scenario/scenario.hpp"

#include <memory>
#include <optional>

namespace vehicle_sil::scenario::detail {

/// Threshold below which linear interpolation of exact integers + overlays stays strictly inside
/// `value_of_type()`'s `0x1p22` grid-cleanup bound (`|a|, |b|, |delta| < 2^21`, ULP <= 2^-31).
inline constexpr std::int64_t kExactDoubleFastPath = std::int64_t{1} << 21;
/// 2^64 as an exact IEEE-754 double (upper sentinel for `uint64_t` range checks).
inline constexpr double kTwoPow64 = 18446744073709551616.0;

/// A value as a number: a bool is 0 or 1.
[[nodiscard]] double number_of(const control::Value& value);

/// A number as a value of a variable's type: an integer is rounded to the nearest (halves away
/// from zero), a bool is true from 0.5.
///
/// Before an integer is rounded, the value is put on a grid of 2^-30: a value that is a half but
/// for the last bits of the arithmetic (a sine at 30 degrees is 0.49999999999999994 with one C
/// library and 0.5 with another) then rounds the same way everywhere. What can still differ by
/// one between platforms is a value that close to the middle between two points of the grid,
/// which a scenario does not meet by writing round numbers.
///
/// For Integer/Enum, non-finite values and rounded values outside [-2^63, 2^63) are returned as
/// `double` without saturating or invoking out-of-range casts, so `Agent::check()` rejects them
/// deterministically.
[[nodiscard]] control::Value value_of_type(double value, control::ValueType type);

/// Adds `delta` to an exact `int64_t` base using the same 2^-30 grid cleanup and halves-away-from-zero
/// rounding as `value_of_type()`. Returns std::nullopt if `delta` is non-finite or the rounded sum
/// overflows `[INT64_MIN, INT64_MAX]`.
[[nodiscard]] std::optional<std::int64_t> add_exact_int64(std::int64_t base, double delta) noexcept;

/// Like `add_exact_int64()`, returning `control::Value{int64_t}` on success or a non-finite /
/// out-of-range `double` (never saturating into `int64_t`) on overflow so `Agent::check()` rejects it.
[[nodiscard]] control::Value add_exact_int64_or_overflow(std::int64_t base, double delta) noexcept;

/// Where the base of a motion comes from.
enum class BaseSource
{
    None,    ///< it has none: its shape does not use one, or none was known
    Written, ///< the step names it (a ramp's from, a wave's around, the other value of a bool)
    Line,    ///< the value of the variable's line when the motion begins
    Sample,  ///< the line had no value yet: the latest sample of the variable
};
/// "written", "line", "sample"; null for None.
[[nodiscard]] const char* base_source_name(BaseSource source);

/// A ramp or a wave of one variable, put at a time.
struct LineMotion
{
    std::shared_ptr<const Waveform> shape;
    SimTime from{};
    SimDuration length{}; ///< > 0
    control::ValueType type = control::ValueType::Real;
    /// What the shape starts from or swings around (Waveform's base); empty: see `source`.
    std::optional<double> base{};
    /// Exact integer base when known (from `exact_named`, a prior exact line value, or an int64 sample).
    std::optional<std::int64_t> exact_base{};
    BaseSource source = BaseSource::None;

    /// Whether it can give values: it has a base, or its shape uses none.
    [[nodiscard]] bool has_value() const { return base.has_value() || !shape->uses_base(); }
};

/// The value of `motion` at `t` (at or after its `from`; it must have a value, has_value()) as a
/// number, before the variable's type is applied: the shape's value before the end of its length,
/// and what the shape leaves (Waveform::end()) from there on. The one place that knows when a
/// motion is over. What adds to a motion's value before it is rounded (a dither on top of it)
/// calls this one, and rounds the sum.
[[nodiscard]] double motion_number(const LineMotion& motion, SimTime t);

/// motion_number() as the variable's type has it (value_of_type()): what the engine sends.
[[nodiscard]] control::Value motion_value(const LineMotion& motion, SimTime t);

/// The line of one variable. Times given to it never go back.
class Line
{
public:
    explicit Line(control::ValueType type, SimTime origin = SimTime{}) : type_(type), origin_(origin) {}

    /// A set at `t`: the line stands at `value` from there.
    void set(SimTime t, control::Value value);
    /// A ramp or a wave from `t`. Its base is `named` if the step names one; else the value of
    /// the line at `t`, which is that of the motion before it at `t` if two are put at one time;
    /// else, while the line has no value, `sample` (the latest sample of the variable, if there
    /// is one). A shape that uses no base has none.
    /// @returns the motion as it was put (LineMotion::has_value() says whether it found its base).
    const LineMotion& move(SimTime t, std::shared_ptr<const Waveform> shape, SimDuration length, std::optional<double> named,
                           const std::optional<control::Value>& sample,
                           std::optional<std::int64_t> exact_named = std::nullopt);

    /// The overlay from here on: a shape around 0 without an end, whose value at a virtual time t
    /// is shape->value(t, 0) (t itself, not the time since it was put: putting the same shape
    /// again changes nothing). Null takes it off. A line has one; what is put on the line (set(),
    /// move()) leaves it where it is.
    void overlay(std::shared_ptr<const Waveform> shape) { overlay_ = std::move(shape); }
    [[nodiscard]] const std::shared_ptr<const Waveform>& overlay() const noexcept { return overlay_; }

    /// The value at `t`, at or after the time of what was put last: of the motion (its end value
    /// once it is over), else where the line stands. Empty if nothing was put yet, or the motion
    /// has no value. Without the overlay: this is where the next motion starts from.
    [[nodiscard]] std::optional<control::Value> value(SimTime t) const;
    /// The same before the variable's type is applied (the base, B(t)): the number of a set's
    /// value, a motion's motion_number(). The two differ for an integer whose motion ends between
    /// two integers: a lag that ends at 79.6 leaves value() at 80 (the next ramp starts there)
    /// and number() at 79.6 (the overlay is added to that).
    [[nodiscard]] std::optional<double> number(SimTime t) const;
    /// What is written at `t` for something that stands at `number` then (a set's value, a
    /// motion's motion_number(), number(t)): `number` plus the overlay at `t`, as the variable's
    /// type has it. Without an overlay `number` as the type has it, and nothing is added.
    /// The one place that puts the overlay on a value.
    [[nodiscard]] control::Value written(double number, SimTime t) const;
    /// The same for a value of the variable's type (a set's): without an overlay the value itself.
    [[nodiscard]] control::Value written(const control::Value& value, SimTime t) const;
    /// The same for a placed motion at `t`, preserving exact `int64_t` values when available.
    [[nodiscard]] control::Value written(const LineMotion& motion, SimTime t) const;
    /// written(number(t), t): what a write at `t` of the line as it stands carries. Empty where
    /// number() is.
    [[nodiscard]] std::optional<control::Value> written_value(SimTime t) const;
    /// Where the line stood when what is on it was put: the value of a set, and for a motion the
    /// value before it. Empty: nothing then.
    [[nodiscard]] const std::optional<control::Value>& base() const noexcept { return base_; }
    /// When that was; empty if nothing was put yet.
    [[nodiscard]] const std::optional<SimTime>& placed() const noexcept { return placed_; }
    /// The motion put last, also once it is over; empty after a set.
    [[nodiscard]] const std::optional<LineMotion>& motion() const noexcept { return motion_; }

private:
    control::ValueType type_;
    SimTime origin_{};
    std::optional<control::Value> base_{};
    std::optional<SimTime> placed_{};
    std::optional<LineMotion> motion_{};
    std::shared_ptr<const Waveform> overlay_{};
};

} // namespace vehicle_sil::scenario::detail
