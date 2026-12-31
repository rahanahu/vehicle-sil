// SPDX-License-Identifier: MIT
//
// The step of the launcher's controller for a run, and what it means for the ECUs' steps
// (plan_time_step(), coarse_time_step()), with the timing numbers a run reports (RunTiming); and
// whether a run that is connected outside the simulation keeps real time (TimePolicy, TimeLock,
// time_lock(), planned_speed(), time_lock_findings()). Pure functions of the configuration, the
// request and what the check found: no state, no thread, no lock.
#pragma once

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/connect.hpp"

#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::config {

struct CheckReport; // check.hpp, which includes this header

/// Whether a millisecond duration/timestamp in [1, kMaxMillis] is valid (`stop_at_ms`, `time_step_ms`,
/// `start_timeout_ms`, `stop_timeout_ms`, `timeout_ms`, `describe_timeout_ms`).
[[nodiscard]] constexpr bool valid_positive_millis(std::int64_t ms) noexcept
{
    return ms >= 1 && ms <= kMaxMillis;
}

/// Whether a millisecond duration in [0, kMaxMillis] is valid (`late_tolerance_ms`).
[[nodiscard]] constexpr bool valid_non_negative_millis(std::int64_t ms) noexcept
{
    return ms >= 0 && ms <= kMaxMillis;
}

/// Whether a requested speed multiplier is finite and in [kMinSpeed, kMaxSpeed] (empty: max / unset).
[[nodiscard]] bool valid_speed(double speed) noexcept;
[[nodiscard]] bool valid_speed(const std::optional<double>& speed) noexcept;
[[nodiscard]] bool valid_speed(const std::optional<std::optional<double>>& speed) noexcept;

/// Whether `stop_at_ms` (when set) lies on a positive `time_step_ms` boundary.
[[nodiscard]] constexpr bool stop_on_time_step(std::optional<std::int64_t> stop_at_ms, std::int64_t time_step_ms) noexcept
{
    return !stop_at_ms || (valid_positive_millis(time_step_ms) && *stop_at_ms % time_step_ms == 0);
}

/// The timing and timeout numbers of a request or a run plan that share the 1..kMaxMillis,
/// 0..kMaxMillis and kMinSpeed..kMaxSpeed bounds.
struct TimingValues
{
    std::optional<std::int64_t> stop_at_ms{};
    std::optional<std::int64_t> late_tolerance_ms{};
    std::optional<std::optional<double>> speed{};
    std::int64_t start_timeout_ms = 30000;
    std::int64_t stop_timeout_ms = 10000;
    std::optional<std::int64_t> timeout_ms{};
    std::optional<std::int64_t> describe_timeout_ms{};
    std::optional<std::int64_t> time_step_ms{};
};

/// Whether every field in `values` is within its allowed range.
[[nodiscard]] bool valid_timing_values(const TimingValues& values) noexcept;

/// One "usage" finding for each out-of-range timing field in `values`, in request validation order.
[[nodiscard]] std::vector<Finding> validate_timing_values(const TimingValues& values);

/// --time-policy: what a run does about time when it is connected outside the simulation.
enum class TimePolicy
{
    /// It starts at speed 1 and not paused: the check refuses another --speed and --start-paused
    /// (time_lock_findings()).
    Realtime,
    /// The time is the user's to change, as in a run that is not connected outside.
    Free,
};
[[nodiscard]] const char* to_string(TimePolicy policy);
/// "realtime" or "free"; empty for anything else.
[[nodiscard]] std::optional<TimePolicy> time_policy_named(std::string_view name) noexcept;

/// What a run does after a scenario passes (`after_scenario` in a run request).
enum class AfterScenario
{
    /// Stop the simulation once the scenario finishes (the default).
    Stop,
    /// Pause the simulation at the controller step where the scenario passed for manual handover.
    Pause,
};
[[nodiscard]] const char* to_string(AfterScenario after);
/// "stop" or "pause"; empty for anything else.
[[nodiscard]] std::optional<AfterScenario> after_scenario_named(std::string_view name) noexcept;

/// Whether a run keeps real time, and what connects it outside the simulation (time_lock()).
struct TimeLock
{
    /// The run starts at speed 1 and not paused: the policy is TimePolicy::Realtime and
    /// `connected` or `bridges` has a name.
    bool locked = false;
    /// The networks with a physical or virtual connection, in the order given.
    std::vector<std::string> connected{};
    /// The enabled participants with role: bridge, in the file's order.
    std::vector<std::string> bridges{};
    bool has_virtual_target = false;

    /// `connected`, then `bridges`: what locks the time, or would with TimePolicy::Realtime
    /// (check --json: time_lock.because).
    [[nodiscard]] std::vector<std::string> because() const;

    friend bool operator==(const TimeLock&, const TimeLock&) = default;
};

/// The time lock of a check or a run of `config` (after --variant, --disable and --enable) with
/// the --connect requests `connect` and `policy`. What connects a run outside:
/// - a connection request that specifies an interface or channel (whether or not the rest of
///   the check accepts it);
/// - an enabled participant with role: bridge, also one with describe: false.
/// A disabled participant does not count, and neither does a real-time peer (an ecu or a test
/// participant without a step): that is the user's own software, which can be written to stand
/// still. Needs no --describe output: the file and the request decide.
[[nodiscard]] TimeLock time_lock(const SimulationConfig& config, std::span<const ConnectRequest> connect, TimePolicy policy);

/// The speed a run starts at: 1 with `lock.locked`; else `asked` (--speed; the inner empty: max)
/// if it is set, else `otherwise` (the caller's default; empty: as fast as possible).
[[nodiscard]] std::optional<double> planned_speed(const TimeLock& lock, const std::optional<std::optional<double>>& asked,
                                                  const std::optional<double>& otherwise);

/// What the check says about the time of a run that is connected outside (none if `lock` names
/// nothing). `asked`, `otherwise`: as for planned_speed(); `start_paused`: run --start-paused;
/// `after_scenario`: run after_scenario.
/// - With `lock.locked`: the error outside-real-time for an `asked` speed other than 1, and one
///   for `start_paused` / `after_scenario == AfterScenario::Pause`; the note outside-speed-set if
///   no speed is asked for and `otherwise` is not 1 (the run goes at 1 instead).
/// - Not locked (TimePolicy::Free): the note outside-not-real-time if the run's speed is not 1,
///   and one for `start_paused` / `after_scenario == AfterScenario::Pause`.
/// `origin` (RunRequest::origin; RequestOrigin{} for a request of the command line alone): the
/// speed, the paused start, the after_scenario and the policy that a request file gave ("speed",
/// "start_paused", "after_scenario", "time_policy") are named by their key and the file, not as
/// options, and so is the way to run without a network that the file connects (`origin.connected`).
[[nodiscard]] std::vector<Finding> time_lock_findings(const TimeLock& lock, const std::optional<std::optional<double>>& asked,
                                                      const std::optional<double>& otherwise, bool start_paused,
                                                      const RequestOrigin& origin,
                                                      AfterScenario after_scenario = AfterScenario::Stop);

/// How the simulation's time went (the result's "timing"). The pacing numbers are the time gate's
/// (TimeControlOptions in vehicle_sil/core/simulation_controller.hpp has the definitions): they
/// run from the first step of the launcher's controller to the last one, and include a step that
/// had not begun when the run was ended although its real time had come.
struct RunTiming
{
    /// The speed at the end; empty: as fast as possible.
    std::optional<double> speed{};
    /// The step of the launcher's controller (detail::plan_time_step()), and whether the file's
    /// time_step_ms gave it.
    std::int64_t time_step_ms = 0;
    bool time_step_written = false;
    /// The smallest step of the ECUs in nanoseconds; empty if a participant's step is not known
    /// (describe: false), or none has one.
    std::optional<std::int64_t> ecu_step_ns{};
    /// How long after the real time its virtual time stands for an ECU step may run although
    /// nothing is late, because the controller's step is coarser than the ECUs' (nanoseconds; 0:
    /// every ECU step starts at a controller step); empty if a participant's step is not known.
    std::optional<std::int64_t> step_delay_ns{};
    /// The time_step_ms with which step_delay_ns is 0.
    std::int64_t fine_step_ms = 0;
    /// The check found coarse-time-step already (the file has speed and time_step_ms, and the run
    /// keeps that speed): assess_run() does not report it again.
    bool coarse_step_checked = false;
    std::int64_t late_tolerance_ms = 0;
    /// The virtual time the simulation reached (the controller's last step).
    std::int64_t sim_ms = 0;
    /// From the beginning of the controller's first step to the beginning of its last one (to the
    /// end of the run if the next step was overdue then, or the speed was max): without the
    /// start-up, the shutdown and the time until a failure was noticed after the simulation ended.
    std::int64_t wall_ms = 0;
    /// Of wall_ms, the time it stood still (paused).
    std::int64_t paused_ms = 0;
    /// The controller steps that were measured against real time (a speed was set), and those
    /// that began more than the tolerance late.
    std::uint64_t paced_steps = 0;
    std::uint64_t late_steps = 0;
    /// The largest lateness of a paced step, in milliseconds (rounded up).
    std::int64_t max_late_ms = 0;
    /// The sum of the lateness of the late steps (rounded up): the simulation does not catch up
    /// after a late step, so this is how far behind the speed asked for it came in all.
    std::int64_t slipped_ms = 0;
    /// How late the step was that had not begun when the run ended (rounded up); 0 if none was
    /// overdue.
    std::int64_t late_ms = 0;

    /// sim_ms / (wall_ms - paused_ms) to three decimals; empty if it did not run for a
    /// millisecond.
    [[nodiscard]] std::optional<double> actual_speed() const;
};

namespace detail {
/// What connects a run outside, for a message: "--connect connects CAN1 to a real bus" (with a
/// request file that has the connect: "connect in bench.json connects CAN1 to a real bus"),
/// "participant 'Gateway' is a bridge (role: bridge) to something outside the simulation", or
/// both. "" if `lock` names nothing.
[[nodiscard]] std::string connected_outside(const TimeLock& lock, const RequestOrigin& origin = {});
/// How to run on SIL Kit only, for a message: "without --connect", "with --disable Gateway
/// --disable Tap", or both ("without --connect and with --disable Gateway": it takes both).
[[nodiscard]] std::string not_connected(const TimeLock& lock);
/// The enabled participants of the file that run in real time, in the file's order: an ecu or a
/// test participant (not a bridge) whose --describe output `check` has and names no step. The
/// time gate does not move them, and they do not stand still when the simulation does. One with
/// describe: false is not known, and not named. A bridge that run adds for --connect has the role
/// bridge (detail::with_bridges()), so `config` may be the file's or the run's.
[[nodiscard]] std::vector<std::string> real_time_peers(const SimulationConfig& config, const CheckReport& check);
/// The explicit step, or the greatest common divisor of 10 ms, the requested stop time,
/// and the enabled synchronous ECU periods before bridges are added. Unknown periods or
/// a non-integral millisecond divisor use 1 ms. A described asynchronous ECU is excluded.
[[nodiscard]] RunTiming plan_time_step(const SimulationConfig& config, const CheckReport& check,
                                      std::optional<std::int64_t> stop_at_ms = {});

/// The warning coarse-time-step for `timing` (plan_time_step() with speed set as the run has it),
/// if it applies: a speed counts (timing.speed, or steps were paced) and an ECU step starts
/// between two controller steps. assess_run() reports it after a run; check_file() before one, if
/// the file has speed and time_step_ms.
[[nodiscard]] std::optional<Finding> coarse_time_step(const RunTiming& timing);

/// The error stop-not-on-step when `stop_at_ms` is set and is not a multiple of `time_step_ms`.
[[nodiscard]] std::optional<Finding> stop_not_on_step(std::optional<std::int64_t> stop_at_ms,
                                                      std::int64_t time_step_ms);
} // namespace detail

} // namespace vehicle_sil::config
