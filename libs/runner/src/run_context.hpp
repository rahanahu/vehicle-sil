// SPDX-License-Identifier: MIT
//
// What every part of a run is given. Internal.
#pragma once

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/runner/run_outcome.hpp"
#include "vehicle_sil/runner/run_controls.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/runner/run_plan.hpp"
#include "time_commands_internal.hpp"
#include "vehicle_sil/scenario/scenario.hpp"

#include <algorithm>
#include <exception>
#include <functional>
#include <memory>
#include <string>
#include <string_view>

namespace vehicle_sil::runner::detail {

/// Observer calls must not prevent another notification or interrupt reaping.
/// The caller owns the first exception and rethrows it at the end of that work.
template <class Notify>
void try_notify(std::exception_ptr& first, Notify&& notify) noexcept
{
    try
    {
        notify();
    }
    catch (...)
    {
        if (!first)
        {
            first = std::current_exception();
        }
    }
}

/// What a run is given, fixed before it begins: the parts of the run (run_*.hpp) keep a reference.
/// Three things: the plan (a value: what was settled before the run), the observers (what the run
/// calls back) and the controls (borrowed: they may outlive the run).
///
/// Threads and locks: any thread of the run reads it, and nothing here is written while the run
/// lasts, so there is no lock. What it points to that does change keeps itself: the stop
/// requests are atomics (StopRequests), TimeCommands and the RunEvents keep themselves, and the
/// phase of the controls is the main thread's to set.
struct RunContext
{
    /// The plan's configuration and check (RunPlan::config(), RunPlan::check), named here because
    /// every part reads them.
    const config::SimulationConfig& config;
    const config::CheckReport& check;
    const RunPlan& plan;
    /// The Runner's copy of the caller's functions (run_events.hpp says of each which thread calls it and
    /// what it may do); none of them is in the RunPlan.
    const RunObservers& observers;
    /// What the run tells while it lasts (`serve` / `serve --once`), as the interface the run knows
    /// (run_events.hpp): the object of RunLent::events, which the parts of a run do not read.
    /// Null: nothing is told this way, and the lines go to RunObservers::write_line.
    RunEvents* events;
    /// run --scenario: the scenario the check read (RunPlan::scenario()); null without one.
    const scenario::Scenario* scenario;
    /// The run's controls: RunLent::controls, or the run's own (on RunLent::stops).
    RunControls& controls;
    /// The time commands of `controls`.
    TimeCommands& commands;

    /// The stop requests so far (of `controls`).
    [[nodiscard]] int interrupts() const { return controls.stops().count(); }
    /// True once any global stop has been requested via `StopRequests` or an accepted `"stop"` command.
    [[nodiscard]] bool stop_requested() const noexcept
    {
        return controls.stops().requested() || TimeCommandsAccess::stop_requested(commands);
    }
    /// What asked first to stop, as messages name it before it is noted (OutcomeEnd::stop_text()).
    [[nodiscard]] std::string stop_text() const
    {
        OutcomeEnd end;
        note_interrupt(end);
        return end.stop_text();
    }
    /// Notes in `end` what asked first to stop the run: its name and its kind (the one place that
    /// writes them). The kind is of the first request, whatever came after it.
    void note_interrupt(OutcomeEnd& end) const
    {
        if (controls.stops().first() == 0 && TimeCommandsAccess::stop_requested(commands))
        {
            end.interrupted_kind = StopKind::Operator;
            end.interrupted_by = std::string(stop_source_name(stop_source::kStopCommand));
            return;
        }
        end.interrupted_kind = stop_kind(controls.stops().first());
        end.interrupted_by = "interrupt";
        if (observers.interrupt_name)
        {
            end.interrupted_by = observers.interrupt_name();
        }
    }
    /// run --start-paused with a control server: the run holds before the first step.
    [[nodiscard]] bool holds() const { return plan.holds_before_start; }
};

inline std::string one_line(std::string text)
{
    std::replace(text.begin(), text.end(), '\n', ' ');
    std::replace(text.begin(), text.end(), '\r', ' ');
    return text;
}

} // namespace vehicle_sil::runner::detail
