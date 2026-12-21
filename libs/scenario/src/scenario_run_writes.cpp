// SPDX-License-Identifier: MIT
//
// Input line placement, dither grid, write batching, and write-result judgment of ScenarioEngine
// (scenario_run.hpp).
#include "scenario_run_internal.hpp"
#include "vehicle_sil/control/range.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {

using detail::applies_before_stop;
using detail::ms_text;
using detail::target_status_text;

namespace {

/// "0 to 100", "100 at most", "0 at least".
std::string range_text(const ScenarioVariable& v)
{
    const bool as_integer = v.type == control::ValueType::Integer || v.type == control::ValueType::Enum;
    const bool empty_integer = as_integer && control::integer_range_is_empty(v.min, v.max);
    const auto text = [&](double end, bool is_min) {
        if (as_integer && !empty_integer)
        {
            if (const auto exact = is_min ? control::integer_at_least(end) : control::integer_at_most(end))
            {
                return value_text(control::Value{*exact});
            }
        }
        return value_text(control::Value{end});
    };
    return v.min && v.max ? text(*v.min, true) + " to " + text(*v.max, false)
                          : v.max ? "(" + text(*v.max, false) + " at most)"
                                  : v.min ? "(" + text(*v.min, true) + " at least)" : std::string{};
}

/// Checks whether applying `line.overlay()` on an Integer variable at `at` stays within
/// `[-kMaxWaveformInt, +kMaxWaveformInt]`. Returns an actionable error message if out of bounds.
std::optional<std::string> dither_int_range_error(const ScenarioVariable& v, const detail::Line& line, SimTime at,
                                                  SimTime origin,
                                                  const std::optional<control::Value>& explicit_val = std::nullopt)
{
    if (v.type != control::ValueType::Integer || !line.overlay())
    {
        return std::nullopt;
    }
    std::optional<std::int64_t> base_i;
    std::optional<double> num;
    if (explicit_val)
    {
        if (const auto* iv = std::get_if<std::int64_t>(&*explicit_val))
        {
            base_i = *iv;
        }
        num = detail::number_of(*explicit_val);
    }
    else
    {
        num = line.number(at);
        if (!line.motion() && line.base())
        {
            if (const auto* iv = std::get_if<std::int64_t>(&*line.base()))
            {
                base_i = *iv;
            }
        }
    }
    if (!num)
    {
        return std::nullopt;
    }
    const SimDuration rel = at > origin ? (at - origin) : SimDuration::zero();
    const double combined = *num + line.overlay()->value(rel, 0.0);
    if ((base_i && !detail::in_waveform_int_range(*base_i)) || !detail::in_waveform_int_range(combined))
    {
        const std::string shown = base_i ? std::to_string(*base_i) : value_text(control::Value{*num});
        return "the dither of " + v.text + " cannot be applied to " + shown + " at " + ms_text(at) +
               " ms: outside the supported integer waveform range (-1099511627776 to 1099511627776); "
               "take the dither off before writing larger 64-bit integers";
    }
    return std::nullopt;
}

} // namespace

SimTime ScenarioEngine::judge_time(const std::vector<ScenarioWrite>& writes, SimTime at) const
{
    SimTime latest = next_tick_after(at);
    for (const ScenarioWrite& w : writes)
    {
        const SimDuration step = scenario_.participants[scenario_.variables[w.variable].participant].step;
        if (step > SimDuration::zero())
        {
            // The ECU's first step at or after `at` applies it; its result is there at the
            // controller's first step after that one.
            const std::int64_t applied = (to_ns(at) + step.count() - 1) / step.count() * step.count();
            latest = std::max(latest, next_tick_after(SimTime{} + SimDuration(applied)));
        }
    }
    return latest;
}

bool ScenarioEngine::submit_one(Write write, std::size_t unchecked)
{
    const auto at_or_after_stop = [&](std::size_t variable) {
        return !applies_before_stop(write.at, step_of(variable), stop_at_);
    };
    if (write.motion && at_or_after_stop(motions_[*write.motion].motion.variable))
    {
        return true;
    }
    // Its step begins when the engine looks at what became of it (taken_at_once()), in the order
    // sent: a write after one that was refused at once leaves its step NotRun.
    bool omitted_overlay = false;
    bool usable_overlay = false;
    if (write.grid)
    {
        // Its values were worked out when it was made (submit()).
    }
    else if (write.dither)
    {
        // The step's inputs that have something to swing around: the line as it stands now, with
        // the dither the step put (none: the line's value alone). An input the scenario has put
        // nothing on yet is not written: its dither waits for the first set, ramp or wave.
        const std::vector<ScenarioOverlay>& overlays = scenario_.steps[write.step].overlays;
        std::optional<std::pair<std::size_t, std::string>> dither_int_error;
        const auto check_overlay = [&](const ScenarioOverlay& overlay) {
            if (dither_int_error || at_or_after_stop(overlay.variable))
            {
                if (at_or_after_stop(overlay.variable))
                {
                    omitted_overlay = true;
                }
                return;
            }
            usable_overlay = true;
            const detail::Line& line = lines_->lines[overlay.variable];
            if (auto err = dither_int_range_error(scenario_.variables[overlay.variable], line, write.at, origin_))
            {
                dither_int_error = std::pair{overlay.variable, std::move(*err)};
                return;
            }
            if (const auto value = line.written_value(write.at))
            {
                write.writes.push_back(ScenarioWrite{overlay.variable, *value});
                write.bases.push_back(*line.number(write.at));
            }
        };
        if (write.parts.empty())
        {
            for (const ScenarioOverlay& overlay : overlays)
            {
                check_overlay(overlay);
            }
        }
        else
        {
            for (const std::size_t idx : write.parts)
            {
                check_overlay(overlays[idx]);
            }
        }
        if (dither_int_error)
        {
            if (!taken_at_once(unchecked))
            {
                return false;
            }
            TimelineFailure failure;
            failure.writes.push_back(TimelineFailedWrite{
                dither_int_error->first, write.at, std::nullopt, std::nullopt, false,
                "dithered value is outside the supported integer waveform range"});
            failure.write = 0;
            fail(write.step, write.at, "scenario-write", std::move(dither_int_error->second), std::move(failure));
            return false;
        }
        if (write.writes.empty())
        {
            if (!usable_overlay)
            {
                return true;
            }
            if (omitted_overlay)
            {
                ++open_writes_[write.step];
            }
            // Nothing to send. Decided like a write all the same, at the controller's first step
            // after its time (judge()): not now, when its time may still be ahead.
            write.judge = next_tick_after(write.at);
            sent_.push_back(std::move(write));
            return true;
        }
    }
    else if (write.motion)
    {
        // The motion's value at this time. It was put on its line before the writes of its
        // first time went out (place()); without a base it fails here, at its first write.
        const Motion& motion = motions_[*write.motion];
        const ScenarioVariable& v = scenario_.variables[motion.motion.variable];
        const std::optional<detail::LineMotion>& placed = lines_->placed[*write.motion];
        if (!placed || !placed->has_value())
        {
            // A write that went out before this one and was refused at once comes first.
            if (!taken_at_once(unchecked))
            {
                return false;
            }
            const std::string kind = step_kind_name(scenario_.steps[write.step].kind);
            const Variable& var = variables_[motion.motion.variable];
            const std::string& peer = scenario_.participants[v.participant].name;
            TimelineFailure failure;
            // Nothing was sent: the one write the step could not make.
            failure.writes.push_back(TimelineFailedWrite{
                motion.motion.variable, write.at, std::nullopt, std::nullopt, false,
                var.disconnected_at
                    ? "participant '" + peer + "' disconnected at " + ms_text(*var.disconnected_at) + " ms"
                    : std::string("no value to start from")});
            failure.write = 0;
            fail(write.step, write.at, "scenario-write",
                 var.disconnected_at
                     ? "the " + kind + " of " + v.text + " has no value to start from: participant '" + peer +
                           "' disconnected at " + ms_text(*var.disconnected_at) + " ms; " + motion.motion.hint
                     : "the " + kind + " of " + v.text + " has no value to start from: no sample of its ECU has arrived before " +
                           ms_text(write.at) + " ms and the scenario has not written it; " + motion.motion.hint,
                 std::move(failure));
            return false;
        }
        if (const auto bad = lines_->motion_base_overflow.find(*write.motion);
            bad != lines_->motion_base_overflow.end())
        {
            if (!taken_at_once(unchecked))
            {
                return false;
            }
            const std::string kind = step_kind_name(scenario_.steps[write.step].kind);
            TimelineFailure failure;
            failure.writes.push_back(TimelineFailedWrite{
                motion.motion.variable, write.at, std::nullopt, std::nullopt, false,
                "base value " + std::to_string(bad->second) + " is outside the supported integer waveform range"});
            failure.write = 0;
            fail(write.step, write.at, "scenario-write",
                 "the " + kind + " of " + v.text + " cannot start from " + std::to_string(bad->second) +
                     ": outside the supported integer waveform range (-1099511627776 to 1099511627776); "
                     "use set for larger 64-bit integers, or " +
                     motion.motion.hint,
                 std::move(failure));
            return false;
        }
        const double number = detail::motion_number(*placed, write.at);
        const detail::Line& line = lines_->lines[motion.motion.variable];
        if (v.type == control::ValueType::Integer)
        {
            const SimDuration rel = write.at > origin_ ? (write.at - origin_) : SimDuration::zero();
            const double combined = line.overlay() ? number + line.overlay()->value(rel, 0.0) : number;
            if (!detail::in_waveform_int_range(combined))
            {
                if (!taken_at_once(unchecked))
                {
                    return false;
                }
                const std::string kind = step_kind_name(scenario_.steps[write.step].kind);
                TimelineFailure failure;
                failure.writes.push_back(TimelineFailedWrite{
                    motion.motion.variable, write.at, std::nullopt, std::nullopt, false,
                    "waveform value is outside the supported integer waveform range"});
                failure.write = 0;
                fail(write.step, write.at, "scenario-write",
                     "the " + kind + " of " + v.text + " reached " + value_text(control::Value{combined}) + " at " +
                         ms_text(write.at) +
                         " ms: outside the supported integer waveform range (-1099511627776 to 1099511627776); "
                         "use set for larger 64-bit integers",
                     std::move(failure));
                return false;
            }
        }
        const control::Value written =
            line.overlay() ? line.written(number, write.at) : detail::motion_value(*placed, write.at);
        write.writes.push_back(ScenarioWrite{motion.motion.variable, written});
        write.bases.push_back(number);
    }
    else
    {
        // A set: its value, with what is on top of the line at this time (written()).
        for (const ScenarioWrite& w : write.writes)
        {
            if (auto err = dither_int_range_error(scenario_.variables[w.variable], lines_->lines[w.variable], write.at,
                                                  origin_, w.value))
            {
                if (!taken_at_once(unchecked))
                {
                    return false;
                }
                TimelineFailure failure;
                failure.writes.push_back(TimelineFailedWrite{
                    w.variable, write.at, std::nullopt, std::nullopt, false,
                    "dithered value is outside the supported integer waveform range"});
                failure.write = 0;
                fail(write.step, write.at, "scenario-write", std::move(*err), std::move(failure));
                return false;
            }
        }
        for (ScenarioWrite& w : write.writes)
        {
            write.bases.push_back(detail::number_of(w.value));
            w.value = lines_->lines[w.variable].written(w.value, write.at);
        }
    }
    // A command can address ECUs with different periods. Keep the targets that can apply it
    // before the stop, preserving their order and the positions of writes within each ECU.
    if (stop_at_)
    {
        std::vector<ScenarioWrite> before_stop;
        std::vector<double> before_stop_bases;
        for (std::size_t i = 0; i < write.writes.size(); ++i)
        {
            if (!at_or_after_stop(write.writes[i].variable))
            {
                before_stop.push_back(std::move(write.writes[i]));
                before_stop_bases.push_back(write.bases[i]);
            }
        }
        if (before_stop.empty())
        {
            return true;
        }
        if ((before_stop.size() != write.writes.size() || omitted_overlay) && !write.grid)
        {
            // The submitted targets still need their results checked, but their success cannot
            // complete a step whose other targets will not run before the boundary.
            ++open_writes_[write.step];
        }
        write.writes = std::move(before_stop);
        write.bases = std::move(before_stop_bases);
    }
    std::vector<control::PeerWrite> out;
    for (std::size_t i = 0; i < write.writes.size(); ++i)
    {
        const ScenarioWrite& w = write.writes[i];
        const ScenarioVariable& v = scenario_.variables[w.variable];
        out.push_back(control::PeerWrite{scenario_.participants[v.participant].name, v.name, w.value});
        write.sent.push_back(record_ != nullptr
                                 ? record_->written(write.grid ? TimelineRecord::kNoStep : write.step, w.variable, write.at, w.value,
                                                    write.motion.has_value() || write.grid, write.bases[i])
                                 : std::nullopt);
    }
    write.ticket = port_.write(std::move(out), write.at);
    write.judge = judge_time(write.writes, write.at);
    // Refused by the hub (no link, an unknown variable, no room): known now, without waiting.
    // Nothing more goes out; the writes before it come first (taken_at_once()).
    const auto result = port_.result(write.ticket);
    const bool refused = result && std::any_of(result->targets.begin(), result->targets.end(), [](const control::TargetResult& t) {
                             return control::is_final(t.status) && t.status != control::TargetStatus::Applied;
                         });
    sent_.push_back(std::move(write));
    return !refused || taken_at_once(unchecked);
}

bool ScenarioEngine::taken_at_once(std::size_t from)
{
    if (from >= sent_.size())
    {
        return true;
    }
    port_.settle();
    for (std::size_t i = from; i < sent_.size(); ++i)
    {
        const Write& write = sent_[i];
        if (!write.grid)
        {
            started(write.step);
        }
        if (write.writes.empty())
        {
            continue; // a dither step with nothing to write: nothing went out
        }
        // Refused at once (the agent's check, no room, no link): no need to wait for the step.
        const auto result = port_.result(write.ticket);
        if (!result)
        {
            // (Cannot happen: as judge().)
            if (write.grid)
            {
                control::TargetResult lost;
                lost.peer = scenario_.participants[scenario_.variables[write.writes.front().variable].participant].name;
                lost.status = control::TargetStatus::Unknown;
                lost.reason = "the result is not known any more: this is an error of vehicle_sil_launch";
                fail_grid(write, nullptr, lost, "did not take");
            }
            else
            {
                fail(write.step, write.at, "scenario-write",
                     "the result of the write for " + ms_text(write.at) + " ms is not known any more: this is an error of "
                                                                          "vehicle_sil_launch",
                     failed_write(write, nullptr, {}));
            }
            sent_.erase(sent_.begin() + static_cast<std::ptrdiff_t>(i), sent_.end());
            return false;
        }
        for (const control::TargetResult& target : result->targets)
        {
            if (control::is_final(target.status) && target.status != control::TargetStatus::Applied)
            {
                if (write.grid)
                {
                    fail_grid(write, &*result, target, "did not take");
                }
                else
                {
                    TimelineFailure failure = failed_write(write, &*result, target);
                    const std::string which = applied_text(failure, target.peer); // before `failure` is moved from
                    fail(write.step, write.at, "scenario-write",
                         "the write for " + ms_text(write.at) + " ms was not taken by participant '" + target.peer +
                             "': " + target_status_text(target.status) +
                             (target.reason.empty() ? "" : " (" + target.reason + ")") + which,
                         std::move(failure));
                }
                // This write and the ones after it are not judged: as if they had not been made.
                sent_.erase(sent_.begin() + static_cast<std::ptrdiff_t>(i), sent_.end());
                return false;
            }
        }
    }
    return true;
}

void ScenarioEngine::submit(SimTime from_exclusive, SimTime to_inclusive, bool at_start)
{
    const auto in_range = [&](SimTime t) { return t > from_exclusive && t <= to_inclusive && (!stop_at_ || t < *stop_at_); };
    // Cannot happen: a write's time is always after the step of the controller that issues it,
    // and tick() is called at every step.
    const auto missed = [&](std::size_t step, SimTime at) {
        fail(step, at, "scenario-write",
             "the write for " + ms_text(at) + " ms was not sent in time (the launcher stood at " + ms_text(now_) +
                 " ms already): this is an error of vehicle_sil_launch");
    };
    std::vector<Write> due;
    for (auto it = to_send_.begin(); it != to_send_.end();)
    {
        if (it->due_at <= from_exclusive && !at_start)
        {
            missed(it->step, it->at);
            return;
        }
        if (in_range(it->due_at))
        {
            due.push_back(std::move(*it));
            it = to_send_.erase(it);
        }
        else
        {
            ++it;
        }
    }
    std::size_t keep = 0;
    for (std::size_t pos = 0; pos < lines_->active_motions.size(); ++pos)
    {
        const std::size_t i = lines_->active_motions[pos];
        Motion& motion = motions_[i];
        const SimTime end = motion.from_time + std::chrono::milliseconds(motion.motion.length_ms);
        bool finished = false;
        while (!finished)
        {
            const SimTime regular = motion.from_time + motion.next * motion.period;
            const bool last = regular >= end;
            const SimTime at = last ? end : regular;
            const SimTime due_at = variable_applied_step(at, motion.motion.variable);
            if (due_at <= from_exclusive && !at_start)
            {
                if (keep != pos)
                {
                    const std::size_t remaining = lines_->active_motions.size() - pos;
                    std::copy(lines_->active_motions.begin() + static_cast<std::ptrdiff_t>(pos),
                              lines_->active_motions.end(),
                              lines_->active_motions.begin() + static_cast<std::ptrdiff_t>(keep));
                    lines_->active_motions.resize(keep + remaining);
                }
                missed(motion.step, at);
                return;
            }
            if (!in_range(due_at))
            {
                break;
            }
            Write write;
            write.step = motion.step;
            write.at = at;
            write.due_at = due_at;
            write.motion = i;
            due.push_back(std::move(write));
            ++motion.next;
            finished = last;
        }
        if (!finished)
        {
            lines_->active_motions[keep++] = i;
        }
    }
    lines_->active_motions.resize(keep);
    // Writes for one time take effect in the order of the steps.
    std::stable_sort(due.begin(), due.end(), [](const Write& a, const Write& b) {
        return a.at != b.at ? a.at < b.at : a.step < b.step;
    });
    // The times at which a dither alone may write: the steps of the ECUs of the inputs that ever
    // have one, k x step. (None without a dither in the scenario: the loop below is then the
    // writes of the steps alone.)
    std::vector<SimTime> grid;
    for (const std::size_t v : lines_->dithered)
    {
        const std::int64_t step = step_of(v).count();
        const std::int64_t from = to_ns(from_exclusive);
        // The first multiple of the step after `from` (which is -1 at the start: 0).
        for (std::int64_t t = from < 0 ? 0 : (from / step + 1) * step; t <= to_ns(to_inclusive); t += step)
        {
            const SimTime at = SimTime{} + SimDuration(t);
            if (at < origin_)
            {
                continue;
            }
            if (!in_range(at) || (end_ms_ && at >= *end_ms_))
            {
                break;
            }
            grid.push_back(at);
        }
    }
    std::sort(grid.begin(), grid.end());
    grid.erase(std::unique(grid.begin(), grid.end()), grid.end());

    std::vector<bool> stepWrites(scenario_.variables.size(), false); // per variable: a step writes it at the time at hand
    // The writes go out one after the other without waiting; the engine waits once, after the
    // last, and then looks at what the agents said (taken_at_once()).
    const std::size_t unchecked = sent_.size();
    for (std::size_t first = 0, next = 0; first < due.size() || next < grid.size();)
    {
        const SimTime t = first < due.size() && (next == grid.size() || due[first].at <= grid[next]) ? due[first].at : grid[next];
        std::size_t end = first;
        while (end < due.size() && due[end].at == t)
        {
            ++end;
        }
        // Time by time. Before any write of a time goes out, the steps that begin at it put what
        // they do on the lines, in the order of the steps: a motion's base is where the line
        // stands then, whether or not the write of a step before it is taken; and every write of
        // the time carries the dither that was put last at it.
        for (std::size_t i = first; i < end; ++i)
        {
            place(due[i]);
        }
        const bool onGrid = next < grid.size() && grid[next] == t;
        if (onGrid)
        {
            ++next;
            std::fill(stepWrites.begin(), stepWrites.end(), false);
            for (std::size_t i = first; i < end; ++i)
            {
                for (const ScenarioWrite& w : due[i].writes)
                {
                    stepWrites[w.variable] = true;
                }
                if (due[i].motion)
                {
                    stepWrites[motions_[*due[i].motion].motion.variable] = true;
                }
                if (due[i].dither)
                {
                    const auto& overlays = scenario_.steps[due[i].step].overlays;
                    if (due[i].parts.empty())
                    {
                        for (const ScenarioOverlay& overlay : overlays)
                        {
                            stepWrites[overlay.variable] = true;
                        }
                    }
                    else
                    {
                        for (const std::size_t idx : due[i].parts)
                        {
                            stepWrites[overlays[idx].variable] = true;
                        }
                    }
                }
            }
        }
        for (; first < end; ++first)
        {
            if (!submit_one(std::move(due[first]), unchecked))
            {
                return;
            }
        }
        if (onGrid)
        {
            // After the steps' writes of this time: the inputs whose dither is all that moves
            // them now, in the order of the variables, as one command per participant.
            Write write;
            write.at = t;
            write.grid = true;
            for (const std::size_t v : lines_->dithered)
            {
                const detail::Line& line = lines_->lines[v];
                if (!line.overlay() || stepWrites[v] || to_ns(t) % step_of(v).count() != 0)
                {
                    continue;
                }
                // While a motion runs (from its time to its end, both included) its own writes
                // carry the dither.
                if (line.motion() && t <= line.motion()->from + line.motion()->length)
                {
                    continue;
                }
                if (auto err = dither_int_range_error(scenario_.variables[v], line, t, origin_))
                {
                    if (!taken_at_once(unchecked))
                    {
                        return;
                    }
                    TimelineFailure failure;
                    failure.writes.push_back(TimelineFailedWrite{
                        v, t, std::nullopt, std::nullopt, false,
                        "dithered value is outside the supported integer waveform range"});
                    failure.write = 0;
                    const auto undecided = std::find_if(run_.steps.begin(), run_.steps.end(),
                                                        [](const ScenarioStepRun& step) {
                                                            return step.status != StepStatus::Passed &&
                                                                   step.status != StepStatus::Skipped;
                                                        });
                    if (undecided != run_.steps.end())
                    {
                        fail(static_cast<std::size_t>(undecided - run_.steps.begin()), t, "scenario-write",
                             std::move(*err), std::move(failure));
                    }
                    else
                    {
                        if (record_ != nullptr)
                        {
                            record_->failed(TimelineRecord::kNoStep, std::move(failure));
                        }
                        run_.code = "scenario-write";
                        run_.message = std::move(*err);
                        run_.failed_at = t;
                        if (const ScenarioOverlay* dither = lines_->dither[v]; dither != nullptr)
                        {
                            run_.failed_file = dither->file;
                            run_.failed_line = dither->line;
                            run_.failed_name = dither->name;
                            run_.failed_call_stack = dither->call_stack;
                        }
                        finish(ScenarioStatus::Failed);
                    }
                    return;
                }
                if (const auto value = line.written_value(t))
                {
                    write.writes.push_back(ScenarioWrite{v, *value});
                    write.bases.push_back(*line.number(t));
                }
            }
            if (!write.writes.empty() && !submit_one(std::move(write), unchecked))
            {
                return;
            }
        }
    }
    taken_at_once(unchecked);
}

void ScenarioEngine::fail_grid(const Write& write, const control::OperationResult* result, const control::TargetResult& target,
                               const std::string& did_not, const std::string& hint)
{
    // What became of every write of the request, and which of them is the reason, if that can
    // be told (failed_write(): the only one of the participant's command, or the one the result
    // points at). The ECU has applied the writes of its command before the one it rejected.
    TimelineFailure failure = failed_write(write, result, target);
    // The writes of the command that the participant refused.
    std::vector<const ScenarioWrite*> command;
    for (const ScenarioWrite& w : write.writes)
    {
        const ScenarioVariable& v = scenario_.variables[w.variable];
        if (scenario_.participants[v.participant].name == target.peer)
        {
            command.push_back(&w);
        }
    }
    const ScenarioWrite* named = failure.write ? &write.writes[*failure.write] : nullptr;
    const std::string why = std::string(target_status_text(target.status)) + (target.reason.empty() ? "" : " (" + target.reason + ")") + hint;
    std::string message;
    if (named != nullptr)
    {
        const ScenarioVariable& v = scenario_.variables[named->variable];
        const ScenarioOverlay* dither = lines_->dither[named->variable];
        message = "the dither of " + v.text +
                  (dither != nullptr ? " (" +
                                           (dither->file.empty() ? "line " + std::to_string(dither->line)
                                                                 : dither->file + ":" + std::to_string(dither->line)) +
                                           ")"
                                     : "") +
                  " wrote " + value_text(named->value, &v) + " at " + ms_text(write.at) + " ms, ";
        // Beyond its range, if that is what the agent says (not for a value that happens to be
        // outside while the write failed of something else: no link, no room, a setter).
        // This find("out of range") is the one place left that reads a reason's text to learn
        // what kind of refusal it is: a result has no field for the kind yet (a later revision
        // of the control messages can add one; then compare that field here).
        bool above = false;
        bool below = false;
        if (const auto* iv = std::get_if<std::int64_t>(&named->value))
        {
            above = v.max && !control::integer_in_range(*iv, std::nullopt, v.max);
            below = v.min && !control::integer_in_range(*iv, v.min, std::nullopt);
        }
        else
        {
            const double number = detail::number_of(named->value);
            above = v.max && number > *v.max;
            below = v.min && number < *v.min;
        }
        if (target.status == control::TargetStatus::Invalid && target.reason.find("out of range") != std::string::npos && (above || below))
        {
            message += std::string(above ? "above" : "below") + " its range " + range_text(v) + " (" + target.reason +
                       "): lower its amplitude, or keep the value further from the end of the range";
        }
        else
        {
            message += "and participant '" + target.peer + "' " + did_not + " the write: " + why;
        }
        if (command.size() > 1)
        {
            message += "; the dither" + std::string(command.size() > 2 ? "s" : "") + " of " + std::to_string(command.size() - 1) +
                       " other input" + (command.size() > 2 ? "s" : "") + " of that participant " +
                       (command.size() > 2 ? "were" : "was") + " in the same command";
        }
    }
    else
    {
        // Not known which: the participant's command as a whole, with everything in it.
        std::string all;
        for (std::size_t i = 0; i < command.size(); ++i)
        {
            const ScenarioVariable& v = scenario_.variables[command[i]->variable];
            all += (i == 0 ? "" : i + 1 == command.size() ? " and " : ", ") + v.text + " " + value_text(command[i]->value, &v);
        }
        message = "the dithers of participant '" + target.peer + "' wrote " + all + " at " + ms_text(write.at) +
                  " ms as one command, and the participant " + did_not + " it: " + why +
                  " (which of the inputs it was about is not known; the reason may say)";
    }
    message += applied_text(failure, target.peer);
    // It is no step's write: the first step that is not decided yet fails (as when the
    // simulation stops by itself, stopped_at()).
    const auto undecided = std::find_if(run_.steps.begin(), run_.steps.end(), [](const ScenarioStepRun& step) {
        return step.status != StepStatus::Passed && step.status != StepStatus::Skipped;
    });
    if (undecided != run_.steps.end())
    {
        fail(static_cast<std::size_t>(undecided - run_.steps.begin()), write.at, "scenario-write",
             std::move(message), std::move(failure));
        return;
    }
    // All steps are already Passed or Skipped (e.g. a dither grid write failed in (last_step_at, end_ms]):
    // fail at the scenario level without overwriting a decided step or emitting a contradictory step event.
    if (record_ != nullptr)
    {
        record_->failed(TimelineRecord::kNoStep, std::move(failure));
    }
    run_.code = "scenario-write";
    run_.message = std::move(message);
    run_.failed_at = write.at;
    if (named != nullptr)
    {
        if (const ScenarioOverlay* dither = lines_->dither[named->variable]; dither != nullptr)
        {
            run_.failed_file = dither->file;
            run_.failed_line = dither->line;
            run_.failed_name = dither->name;
            run_.failed_call_stack = dither->call_stack;
        }
    }
    else if (!command.empty())
    {
        const ScenarioOverlay* firstDither = lines_->dither[command.front()->variable];
        if (firstDither != nullptr &&
            std::all_of(command.begin() + 1, command.end(), [&](const ScenarioWrite* w) {
                const ScenarioOverlay* other = lines_->dither[w->variable];
                return other != nullptr && other->file == firstDither->file && other->line == firstDither->line &&
                       other->name == firstDither->name && other->call_stack == firstDither->call_stack;
            }))
        {
            run_.failed_file = firstDither->file;
            run_.failed_line = firstDither->line;
            run_.failed_name = firstDither->name;
            run_.failed_call_stack = firstDither->call_stack;
        }
    }
    finish(ScenarioStatus::Failed);
}

void ScenarioEngine::place(const Write& write)
{
    if (write.dither)
    {
        const std::vector<ScenarioOverlay>& overlays = scenario_.steps[write.step].overlays;
        const auto place_overlay = [&](std::size_t i) {
            const ScenarioOverlay& overlay = overlays[i];
            if (!applies_before_stop(write.at, step_of(overlay.variable), stop_at_))
            {
                return;
            }
            lines_->lines[overlay.variable].overlay(overlay.shape);
            lines_->dither[overlay.variable] = overlay.shape ? &overlay : nullptr;
            if (record_ != nullptr)
            {
                TimelineRecord::Line line;
                line.step = write.step;
                line.part = i;
                line.variable = overlay.variable;
                record_->dither(std::move(line));
            }
        };
        if (write.parts.empty())
        {
            for (std::size_t i = 0; i < overlays.size(); ++i)
            {
                place_overlay(i);
            }
        }
        else
        {
            for (const std::size_t i : write.parts)
            {
                place_overlay(i);
            }
        }
        return;
    }
    if (!write.motion)
    {
        for (std::size_t i = 0; i < write.writes.size(); ++i)
        {
            const ScenarioWrite& w = write.writes[i];
            if (!applies_before_stop(write.at, step_of(w.variable), stop_at_))
            {
                continue;
            }
            lines_->lines[w.variable].set(write.at, w.value);
            if (record_ != nullptr)
            {
                const std::size_t part = i < write.parts.size() ? write.parts[i] : i;
                record_->line(TimelineRecord::Line{write.step, part, w.variable, write.at, w.value,
                                                   detail::base_source_name(detail::BaseSource::Written)});
            }
        }
        return;
    }
    const Motion& motion = motions_[*write.motion];
    if (write.at != motion.from_time)
    {
        return; // not its first write
    }
    const std::size_t v = motion.motion.variable;
    if (!applies_before_stop(write.at, step_of(v), stop_at_))
    {
        return;
    }
    // Guard Integer motions inheriting an out-of-range int64_t base from the line or ECU sample.
    std::optional<std::int64_t> bad_int_base;
    if (scenario_.variables[v].type == control::ValueType::Integer && motion.motion.shape->uses_base() &&
        !motion.motion.base)
    {
        const std::optional<control::Value> inherited =
            lines_->lines[v].value(write.at) ? lines_->lines[v].value(write.at) : variables_[v].value;
        if (inherited)
        {
            if (const auto* iv = std::get_if<std::int64_t>(&*inherited);
                iv != nullptr && !detail::in_waveform_int_range(*iv))
            {
                bad_int_base = *iv;
                lines_->motion_base_overflow[*write.motion] = *iv;
            }
        }
    }
    // A sample only if the scenario has put nothing on the line yet: the latest looked at.
    const detail::LineMotion& placed =
        lines_->lines[v].move(write.at, motion.motion.shape, std::chrono::milliseconds(motion.motion.length_ms),
                              motion.motion.base, variables_[v].value);
    lines_->placed[*write.motion] = placed;
    if (record_ != nullptr)
    {
        // The base as the file shows it: the number the step names as it is (a bool as a bool),
        // what the line or the sample had as the variable's type has it.
        const control::ValueType type = scenario_.variables[v].type;
        std::optional<control::Value> base;
        if (bad_int_base)
        {
            base = control::Value{*bad_int_base};
        }
        else if (placed.exact_base && type == control::ValueType::Enum)
        {
            base = control::Value{*placed.exact_base};
        }
        else if (placed.base)
        {
            base = placed.source == detail::BaseSource::Written && type != control::ValueType::Bool
                       ? control::Value{*placed.base}
                       : detail::value_of_type(*placed.base, type);
        }
        record_->line(TimelineRecord::Line{write.step, motion.part, v, write.at, std::move(base), detail::base_source_name(placed.source)});
    }
}

SimTime ScenarioEngine::applied_step(const Write& write) const
{
    SimTime latest = write.at;
    for (const ScenarioWrite& w : write.writes)
    {
        const SimDuration step = step_of(w.variable);
        const std::int64_t applied = (to_ns(write.at) + step.count() - 1) / step.count() * step.count();
        latest = std::max(latest, SimTime{} + SimDuration(applied));
    }
    return latest;
}

bool ScenarioEngine::can_settle_at(SimTime p) const
{
    if (!end_ms_ || p < *end_ms_ || phase_ != Phase::Running)
    {
        return false;
    }
    if (!to_send_.empty() || !watches_.empty() || !can_watches_.empty() || !base_.has_value() ||
        next_ != scenario_.steps.size() || sent_.empty())
    {
        return false;
    }
    if (!lines_->active_motions.empty())
    {
        return false;
    }
    return std::all_of(sent_.begin(), sent_.end(), [this, p](const Write& w) { return applied_step(w) <= p; });
}

void ScenarioEngine::settle_at(SimTime p)
{
    while (phase_ == Phase::Running && !sent_.empty())
    {
        Write write = std::move(sent_.front());
        sent_.pop_front();
        if (write.writes.empty())
        {
            judge_write(write, std::nullopt, p);
            continue;
        }
        const auto result = port_.wait_done(write.ticket);
        if (result && std::any_of(result->targets.begin(), result->targets.end(),
                                  [](const control::TargetResult& t) { return !control::is_final(t.status); }))
        {
            sent_.push_front(std::move(write));
            return;
        }
        judge_write(write, result, p);
    }
}

void ScenarioEngine::judge(SimTime p)
{
    while (phase_ == Phase::Running && !sent_.empty())
    {
        // In the order sent; the judge times of one participant's writes follow that order.
        const auto it = std::find_if(sent_.begin(), sent_.end(), [p](const Write& w) { return w.judge <= p; });
        if (it == sent_.end())
        {
            return;
        }
        const Write write = std::move(*it);
        sent_.erase(it);
        judge_write(write, write.writes.empty() ? std::nullopt : port_.result(write.ticket), p);
    }
}

void ScenarioEngine::judge_write(const Write& write, const std::optional<control::OperationResult>& result, SimTime p)
{
    if (write.writes.empty())
    {
        // A dither step that had nothing to write (no input of it had a value yet).
        if (--open_writes_[write.step] == 0)
        {
            pass(write.step, step_applied_[write.step].value_or(write.at), *run_.steps[write.step].end);
        }
        return;
    }
    if (!result)
    {
        if (write.grid)
        {
            // (Cannot happen. Said of the participant of its first write.)
            control::TargetResult lost;
            lost.peer = scenario_.participants[scenario_.variables[write.writes.front().variable].participant].name;
            lost.status = control::TargetStatus::Unknown;
            lost.reason = "the result is not known any more: this is an error of vehicle_sil_launch";
            fail_grid(write, nullptr, lost, "did not apply");
            return;
        }
        fail(write.step, write.at, "scenario-write",
             "the result of the write for " + ms_text(write.at) + " ms is not known any more: this is an error of "
                                                                  "vehicle_sil_launch",
             failed_write(write, nullptr, {}));
        return;
    }
    SimTime applied = write.at;
    for (const control::TargetResult& target : result->targets)
    {
        if (target.status != control::TargetStatus::Applied && write.grid)
        {
            fail_grid(write, &*result, target, "did not apply",
                      control::is_final(target.status)
                          ? std::string{}
                          : "; at " + ms_text(p) + " ms the result of the ECU's step at " + ms_text(write.at) + " ms should be there");
            return;
        }
        if (target.status != control::TargetStatus::Applied)
        {
            TimelineFailure failure = failed_write(write, &*result, target);
            const std::string which = applied_text(failure, target.peer); // before `failure` is moved from
            fail(write.step, write.at, "scenario-write",
                 "the write for " + ms_text(write.at) + " ms was not applied by participant '" + target.peer + "': " +
                     target_status_text(target.status) + (target.reason.empty() ? "" : " (" + target.reason + ")") +
                     (control::is_final(target.status)
                          ? ""
                          : "; at " + ms_text(p) + " ms the result of the ECU's step at or after " + ms_text(write.at) +
                                " ms should be there (does the ECU step as --describe says?)") +
                     which,
                 std::move(failure));
            return;
        }
        if (target.applied_at)
        {
            applied = std::max(applied, *target.applied_at);
        }
    }
    // (A dither's write of no step decides nothing: it is no step's.)
    if (!write.grid)
    {
        step_applied_[write.step] =
            step_applied_[write.step] ? std::max(*step_applied_[write.step], applied) : applied;
        if (--open_writes_[write.step] == 0)
        {
            const ScenarioStepRun& step = run_.steps[write.step];
            pass(write.step, step.kind == StepKind::Ramp || step.kind == StepKind::Wave ? *step.end : *step_applied_[write.step],
                 *step.end);
        }
    }
}

} // namespace vehicle_sil::scenario
