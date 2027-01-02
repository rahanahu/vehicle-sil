// SPDX-License-Identifier: MIT
//
// The step of the launcher's controller (plan_time_step()) and the warning about a step that is
// coarser than the ECUs' (coarse_time_step()); the time lock of a run that is connected outside
// the simulation (time_lock(), planned_speed(), time_lock_findings()). See time_plan.hpp.
#include "vehicle_sil/config/time_plan.hpp"

#include "vehicle_sil/config/check.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <numeric>
#include <string>
#include <vector>

namespace vehicle_sil::config {

using detail::and_list;
using detail::kNanosPerMilli;
using detail::millis_text;

bool valid_speed(double speed) noexcept
{
    return std::isfinite(speed) && speed >= kMinSpeed && speed <= kMaxSpeed;
}

bool valid_speed(const std::optional<double>& speed) noexcept
{
    return !speed || valid_speed(*speed);
}

bool valid_speed(const std::optional<std::optional<double>>& speed) noexcept
{
    return !speed || valid_speed(*speed);
}

bool valid_timing_values(const TimingValues& values) noexcept
{
    return (!values.stop_at_ms || valid_positive_millis(*values.stop_at_ms)) &&
           (!values.late_tolerance_ms || valid_non_negative_millis(*values.late_tolerance_ms)) &&
           valid_speed(values.speed) &&
           valid_positive_millis(values.start_timeout_ms) &&
           valid_positive_millis(values.stop_timeout_ms) &&
           (!values.timeout_ms || valid_positive_millis(*values.timeout_ms)) &&
           (!values.describe_timeout_ms || valid_positive_millis(*values.describe_timeout_ms)) &&
           (!values.time_step_ms || valid_positive_millis(*values.time_step_ms));
}

std::vector<Finding> validate_timing_values(const TimingValues& values)
{
    const auto usage = [](std::string message) {
        Finding f;
        f.code = "usage";
        f.message = std::move(message);
        return f;
    };
    std::vector<Finding> out;
    if (values.stop_at_ms && !valid_positive_millis(*values.stop_at_ms))
    {
        out.push_back(usage("stop_at_ms must be an integer from 1 to 1000000000000"));
    }
    if (values.late_tolerance_ms && !valid_non_negative_millis(*values.late_tolerance_ms))
    {
        out.push_back(usage("late_tolerance_ms must be an integer from 0 to 1000000000000"));
    }
    if (!valid_speed(values.speed))
    {
        out.push_back(usage("speed must be max or a number from 0.000001 to 1000000"));
    }
    if (!valid_positive_millis(values.start_timeout_ms))
    {
        out.push_back(usage("participant start timeout must be an integer from 1 to 1000000000000 ms"));
    }
    if (!valid_positive_millis(values.stop_timeout_ms))
    {
        out.push_back(usage("participant stop timeout must be an integer from 1 to 1000000000000 ms"));
    }
    if (values.timeout_ms && !valid_positive_millis(*values.timeout_ms))
    {
        out.push_back(usage("timeout must be an integer from 1 to 1000000000000 ms"));
    }
    if (values.describe_timeout_ms && !valid_positive_millis(*values.describe_timeout_ms))
    {
        out.push_back(usage("describe timeout must be an integer from 1 to 1000000000000 ms"));
    }
    if (values.time_step_ms && !valid_positive_millis(*values.time_step_ms))
    {
        out.push_back(usage("time_step_ms must be an integer from 1 to 1000000000000"));
    }
    return out;
}

const char* to_string(TimePolicy policy)
{
    return policy == TimePolicy::Free ? "free" : "realtime";
}

std::optional<TimePolicy> time_policy_named(std::string_view name) noexcept
{
    if (name == "realtime")
    {
        return TimePolicy::Realtime;
    }
    if (name == "free")
    {
        return TimePolicy::Free;
    }
    return std::nullopt;
}

const char* to_string(AfterScenario after)
{
    return after == AfterScenario::Pause ? "pause" : "stop";
}

std::optional<AfterScenario> after_scenario_named(std::string_view name) noexcept
{
    if (name == "stop")
    {
        return AfterScenario::Stop;
    }
    if (name == "pause")
    {
        return AfterScenario::Pause;
    }
    return std::nullopt;
}

std::vector<std::string> TimeLock::because() const
{
    std::vector<std::string> out = connected;
    out.insert(out.end(), bridges.begin(), bridges.end());
    return out;
}

TimeLock time_lock(const SimulationConfig& config, std::span<const ConnectRequest> connect, TimePolicy policy)
{
    TimeLock lock;
    for (const ConnectRequest& request : connect)
    {
        if (request.connects())
        {
            lock.connected.push_back(request.network);
            lock.has_virtual_target = lock.has_virtual_target || request.virtual_target.has_value();
        }
    }
    for (const ParticipantConfig& p : config.participants)
    {
        if (p.enabled && p.role == ParticipantRole::Bridge)
        {
            lock.bridges.push_back(p.name);
        }
    }
    lock.locked = policy == TimePolicy::Realtime && (!lock.connected.empty() || !lock.bridges.empty());
    return lock;
}

std::optional<double> planned_speed(const TimeLock& lock, const std::optional<std::optional<double>>& asked,
                                    const std::optional<double>& otherwise)
{
    if (lock.locked)
    {
        return 1.0;
    }
    return asked ? *asked : otherwise;
}

std::string detail::connected_outside(const TimeLock& lock, const RequestOrigin& origin)
{
    std::string out;
    if (!lock.connected.empty())
    {
        // As the user wrote it: --connect, or connect of the request file (or both).
        const auto fromFile = [&origin](const std::string& network) {
            return std::find(origin.connected.begin(), origin.connected.end(), network) != origin.connected.end();
        };
        const std::size_t inFile = static_cast<std::size_t>(std::count_if(lock.connected.begin(), lock.connected.end(), fromFile));
        const std::string cli = lock.has_virtual_target ? "the CLI interface selections" : "--connect";
        const bool mixed = inFile != 0 && inFile != lock.connected.size();
        const std::string words = inFile == 0 ? cli : "connect in " + origin.file + (mixed ? " and " + cli : "");
        const bool plural = mixed || (inFile == 0 && lock.has_virtual_target);
        out = words + (plural ? " connect " : " connects ") + and_list(lock.connected) +
              (lock.has_virtual_target ? " outside the simulation" : " to a real bus");
    }
    if (!lock.bridges.empty())
    {
        std::vector<std::string> quoted;
        for (const std::string& name : lock.bridges)
        {
            quoted.push_back("'" + name + "'");
        }
        out += out.empty() ? "" : ", and ";
        out += (quoted.size() == 1 ? "participant " + quoted.front() + " is a bridge" : "participants " + and_list(quoted) + " are bridges") +
               std::string(" (role: bridge) to something outside the simulation");
    }
    return out;
}

std::string detail::not_connected(const TimeLock& lock)
{
    std::string out = lock.connected.empty() ? "" : "without --connect";
    if (!out.empty() && lock.has_virtual_target)
    {
        out += " or --connect-virtual";
    }
    for (std::size_t i = 0; i < lock.bridges.size(); ++i)
    {
        out += (i > 0 ? " --disable " : out.empty() ? "with --disable " : " and with --disable ") + lock.bridges[i];
    }
    return out;
}

namespace {

using detail::connected_outside;
using detail::not_connected;

constexpr const char* kFreeCarries = "the bridge still carries frames both ways";

/// What to do to run on SIL Kit only, for a message: "run without --connect" (not_connected()),
/// or, for the networks that the request file connects, "take CAN1 out of connect in bench.json,
/// or pass --connect CAN1=none": the user typed no --connect to leave out.
std::string run_not_connected(const TimeLock& lock, const RequestOrigin& origin)
{
    std::vector<std::string> ofFile;
    for (const std::string& network : lock.connected)
    {
        if (std::find(origin.connected.begin(), origin.connected.end(), network) != origin.connected.end())
        {
            ofFile.push_back(network);
        }
    }
    if (ofFile.empty())
    {
        return "run " + not_connected(lock);
    }
    std::string names;
    std::string none;
    for (std::size_t i = 0; i < ofFile.size(); ++i)
    {
        names += (i == 0 ? "" : i + 1 == ofFile.size() ? " and " : ", ") + ofFile[i];
        none += (i == 0 ? "" : " ") + ("--connect " + ofFile[i] + "=none");
    }
    std::string out = "take " + names + " out of connect in " + origin.file + ", or pass " + none;
    // What else connects the run: the --connect of the command line, the bridges of the file.
    if (ofFile.size() < lock.connected.size())
    {
        out += lock.has_virtual_target ? ", and leave the other --connect or --connect-virtual options out"
                                       : ", and leave the other --connect out";
    }
    if (!lock.bridges.empty())
    {
        TimeLock bridges;
        bridges.bridges = lock.bridges;
        out += ", and run " + not_connected(bridges);
    }
    return out;
}

} // namespace

std::vector<Finding> time_lock_findings(const TimeLock& lock, const std::optional<std::optional<double>>& asked,
                                        const std::optional<double>& otherwise, bool start_paused,
                                        const RequestOrigin& origin, AfterScenario after_scenario)
{
    std::vector<Finding> out;
    if (lock.connected.empty() && lock.bridges.empty())
    {
        return out;
    }
    const std::string what = connected_outside(lock, origin);
    // The user of a request file has no command line to pass an option on.
    const std::string freely = (origin.file.empty() ? "pass --time-policy free" : "set time_policy free in " + origin.file) +
                               " if what is connected there can take messages that do not come in real time (" +
                               std::string(kFreeCarries) + ")";
    const std::optional<double> unlocked = asked ? *asked : otherwise;
    const bool realTime = unlocked == std::optional<double>(1.0);
    // As the user wrote them: an option, or a key of the request file.
    const std::string speed = origin.named("speed", "--speed", "speed");
    const std::string paused = origin.named("start_paused", "--start-paused", "start_paused");
    const std::string afterPaused = origin.named("after_scenario", "--after-scenario pause", "after_scenario \"pause\"");
    const std::string policy = origin.named("time_policy", "--time-policy free", "time_policy free");
    if (lock.locked)
    {
        if (asked && !realTime)
        {
            out.push_back(Finding{Severity::Error, "outside-real-time",
                                  what + ", which does not wait for the virtual time, so the run goes at speed 1: " +
                                      origin.named("speed", "--speed " + speed_text(*asked), "speed " + speed_text(*asked)) +
                                      " is refused. " +
                                      (origin.has("speed") ? "Take speed out of " + origin.file + ", or pass --speed 1"
                                                           : std::string("Leave --speed out")) +
                                      "; to go at another speed, " + run_not_connected(lock, origin) + ", or " + freely,
                                  0, "", ""});
        }
        if (!asked && !realTime)
        {
            out.push_back(Finding{Severity::Note, "outside-speed-set",
                                  what + ", which does not wait for the virtual time: the run goes at speed 1 (real time), not " +
                                      (otherwise ? "at the default speed " + speed_text(otherwise)
                                                 : std::string("as fast as possible")) +
                                      ". To go at another speed, " + run_not_connected(lock, origin) + ", or " + freely,
                                  0, "", ""});
        }
        if (start_paused)
        {
            out.push_back(Finding{Severity::Error, "outside-real-time",
                                  what + ", which does not stand still: " + paused +
                                      " is refused. To stop the simulation and look at it, " +
                                      run_not_connected(lock, origin) + ", or " + freely,
                                  0, "", ""});
        }
        if (after_scenario == AfterScenario::Pause)
        {
            out.push_back(Finding{Severity::Error, "outside-real-time",
                                  what + ", which does not stand still: " + afterPaused +
                                      " is refused. To pause the simulation after the scenario, " +
                                      run_not_connected(lock, origin) + ", or " + freely,
                                  0, "", ""});
        }
        return out;
    }
    if (!realTime)
    {
        std::string runs;
        if (asked)
        {
            runs = unlocked ? origin.named("speed", "--speed " + speed_text(unlocked), "speed " + speed_text(unlocked)) +
                                  " runs the simulation at that speed"
                            : origin.named("speed", "--speed max", "speed max") + " runs the simulation as fast as possible";
        }
        else
        {
            runs = unlocked ? "the simulation runs at the default speed " + speed_text(unlocked)
                            : std::string("the simulation runs as fast as possible");
        }
        out.push_back(Finding{Severity::Note, "outside-not-real-time",
                              what + ", which does not wait for the virtual time, and with " + policy + " " + runs +
                                  ": what is connected there gets the messages at the wrong times, and " + kFreeCarries +
                                  ". To run in real time, leave " + policy + (asked ? " and " + speed : "") + " out",
                              0, "", ""});
    }
    if (start_paused)
    {
        out.push_back(Finding{Severity::Note, "outside-not-real-time",
                              what + ", which does not stand still, and with " + policy + " " + paused +
                                  " makes the simulation wait before its first step: " + kFreeCarries +
                                  ", so frames from outside pile up while the simulation stands still. To run in "
                                  "real time, leave " + policy + " and " + paused + " out",
                              0, "", ""});
    }
    if (after_scenario == AfterScenario::Pause)
    {
        out.push_back(Finding{Severity::Note, "outside-not-real-time",
                              what + ", which does not stand still, and with " + policy + " " + afterPaused +
                                  " makes the simulation pause after the scenario: " + kFreeCarries +
                                  ", so frames from outside pile up while the simulation stands still. To run in "
                                  "real time, leave " + policy + " and " + afterPaused + " out",
                              0, "", ""});
    }
    return out;
}

std::optional<double> RunTiming::actual_speed() const
{
    const std::int64_t ran = wall_ms - paused_ms;
    if (ran < 1)
    {
        return std::nullopt;
    }
    return std::round(static_cast<double>(sim_ms) / static_cast<double>(ran) * 1000.0) / 1000.0;
}

std::vector<std::string> detail::real_time_peers(const SimulationConfig& config, const CheckReport& check)
{
    std::vector<std::string> out;
    for (std::size_t i = 0; i < config.participants.size() && i < check.participants.size(); ++i)
    {
        const ParticipantConfig& p = config.participants[i];
        if (p.enabled && p.role != ParticipantRole::Bridge &&
            check.participants[i].status == ParticipantStatus::Described && check.participants[i].ecu &&
            !SeenEcu(p, *check.participants[i].ecu).step())
        {
            out.push_back(p.name);
        }
    }
    return out;
}

RunTiming detail::plan_time_step(const SimulationConfig& config, const CheckReport& check, std::optional<std::int64_t> stop_at_ms)
{
    RunTiming t;
    // The synchronised ECUs' steps (an ECU without one runs in real time: the gate does not move it).
    bool known = true;
    std::vector<std::int64_t> steps;
    for (std::size_t i = 0; i < config.participants.size(); ++i)
    {
        if (!config.participants[i].enabled)
        {
            continue;
        }
        if (i < check.participants.size() && check.participants[i].status == ParticipantStatus::Described &&
            check.participants[i].ecu)
        {
            if (const std::optional<SimDuration> step = SeenEcu(config.participants[i], *check.participants[i].ecu).step())
            {
                steps.push_back(std::chrono::duration_cast<std::chrono::nanoseconds>(*step).count());
            }
        }
        else
        {
            known = false;
        }
    }
    const auto coarsest = std::gcd(kDefaultTimeStepMs, stop_at_ms.value_or(0));
    // The step at which every ECU step starts at a controller step.
    std::int64_t fine = coarsest * kNanosPerMilli;
    for (const std::int64_t step : steps)
    {
        fine = std::gcd(fine, step);
    }
    t.fine_step_ms = known && fine % kNanosPerMilli == 0 ? fine / kNanosPerMilli : 1;
    t.time_step_written = config.time_step_ms.has_value();
    t.time_step_ms = config.time_step_ms.value_or(t.fine_step_ms);
    if (known)
    {
        // An ECU step at T runs when the controller's first step at or after T is due.
        const std::int64_t gate = t.time_step_ms * kNanosPerMilli;
        std::int64_t delay = 0;
        for (const std::int64_t step : steps)
        {
            delay = std::max(delay, gate - std::gcd(gate, step));
        }
        t.step_delay_ns = delay;
        if (!steps.empty())
        {
            t.ecu_step_ns = *std::min_element(steps.begin(), steps.end());
        }
    }
    return t;
}

std::optional<Finding> detail::coarse_time_step(const RunTiming& t)
{
    // Only where a speed counts: a run as fast as possible keeps no real time anyway.
    if (!((t.speed || t.paced_steps > 0) && t.step_delay_ns.value_or(0) > 0))
    {
        return std::nullopt;
    }
    const std::string delay = millis_text(*t.step_delay_ns);
    return Finding{Severity::Warning, "coarse-time-step",
            "the launcher's controller steps every " + std::to_string(t.time_step_ms) + " ms (" +
                (t.time_step_written ? "time_step_ms" : "the automatic time step") + "), but " +
                (t.ecu_step_ns && *t.ecu_step_ns < t.time_step_ms * kNanosPerMilli
                     ? "the ECUs' steps are as small as " + millis_text(*t.ecu_step_ns) + " ms"
                     : std::string("not every ECU step starts at one of its steps")) +
                ": with a speed, the launcher keeps real time only at the controller's steps. An ECU step that starts "
                "between two of them runs at the later one, up to " +
                delay + " ms after the real time it stands for (never before it), together with the other steps in "
                        "between; a device attached in real time gets the messages of those steps up to " +
                delay + " ms late and in a burst. " +
                (t.fine_step_ms < t.time_step_ms
                     ? "Write time_step_ms: " + std::to_string(t.fine_step_ms) +
                           (t.time_step_written ? " (or leave time_step_ms out to use the automatic step)" : "")
                     : std::string("The controller's whole-millisecond step cannot align every ECU step.")), 0, "", ""};
}

std::optional<Finding> detail::stop_not_on_step(std::optional<std::int64_t> stop_at_ms, std::int64_t time_step_ms)
{
    if (!stop_at_ms || stop_on_time_step(stop_at_ms, time_step_ms))
    {
        return std::nullopt;
    }
    return Finding{Severity::Error, "stop-not-on-step",
                   "stop_at_ms (" + std::to_string(*stop_at_ms) + ") is not a multiple of time_step_ms (" +
                       std::to_string(time_step_ms) + ")",
                   0, "", ""};
}

} // namespace vehicle_sil::config
