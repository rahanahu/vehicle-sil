// SPDX-License-Identifier: MIT
//
// The run's result for people (format_run_text()) and as JSON (format_run_json()), and the names
// of its values. Pure functions of the RunReport: no state, no thread, no lock.
#include "vehicle_sil/launch/run.hpp"

#include "check_format.hpp"
#include "run_format.hpp"
#include "vehicle_sil/runner/detail/run_words.hpp"
#include "vehicle_sil/scenario/scenario_result.hpp"

#include "vehicle_sil/process/child_process.hpp"

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <utility>

namespace vehicle_sil::launch {

namespace {

using config::detail::kNanosPerMilli;
using config::detail::millis_text;

/// The cell of the participants' table.
std::string ending_cell(const runner::ParticipantRun& p)
{
    const auto status = [&p] {
        if (!p.exit)
        {
            return std::string{};
        }
        return p.exit->signal ? "signal " + process::signal_name(*p.exit->signal)
                              : "exit code " + runner::detail::exit_code_text(p.exit->code);
    };
    switch (p.ending)
    {
    case runner::Ending::NotStarted:
        if (p.enabled && p.manual)
        {
            return p.manual_joined ? "started by you (manual)" : "not joined (manual)";
        }
        return p.enabled ? "not started" : "not started (disabled)";
    case runner::Ending::ExitedBeforeStart:
    case runner::Ending::Exited:
        return status();
    case runner::Ending::Stopped:
        if (p.stopped_cooperatively)
        {
            return "stopped, " + status();
        }
        return "stopped (" + std::string(runner::stop_request_name()) + "), " + status();
    case runner::Ending::Killed:
        return "killed";
    }
    return "-";
}

const char* ending_name(runner::Ending ending)
{
    switch (ending)
    {
    case runner::Ending::NotStarted: return "not_started";
    case runner::Ending::ExitedBeforeStart:
    case runner::Ending::Exited: return "exited";
    case runner::Ending::Stopped: return "stopped";
    case runner::Ending::Killed: return "killed";
    }
    return "not_started";
}

} // namespace

namespace {

const char* simulation_name(runner::SimulationEnd end)
{
    switch (end)
    {
    case runner::SimulationEnd::NotStarted: return "not_started";
    case runner::SimulationEnd::ReachedStopAt: return "reached_stop_at";
    case runner::SimulationEnd::Ended: return "ended";
    case runner::SimulationEnd::Aborted: return "aborted";
    case runner::SimulationEnd::Interrupted: return "interrupted";
    }
    return "not_started";
}

const char* result_name(RunResult result)
{
    switch (result)
    {
    case RunResult::Passed: return "passed";
    case RunResult::Stopped: return "stopped";
    case RunResult::Incomplete: return "incomplete";
    case RunResult::Failed: return "failed";
    case RunResult::Interrupted: return "interrupted";
    case RunResult::CheckFailed: return "check_failed";
    case RunResult::Unreadable: return "unreadable";
    case RunResult::SetupFailed: return "setup_failed";
    case RunResult::Usage: return "usage";
    }
    return "failed";
}

} // namespace

std::string detail::timing_text(const config::RunTiming& timing)
{
    if (!timing.speed && timing.paced_steps == 0)
    {
        return {};
    }
    const auto actual = timing.actual_speed();
    std::string out = "time: speed " + config::speed_text(timing.speed) + ", ran at " + (actual ? config::speed_text(actual) : std::string("-")) +
                      " times real time; " + std::to_string(timing.late_steps) + " of " +
                      std::to_string(timing.paced_steps) + " paced steps more than " +
                      std::to_string(timing.late_tolerance_ms) + " ms late (the latest by " +
                      std::to_string(timing.max_late_ms) + " ms), " + std::to_string(timing.slipped_ms) + " ms behind in all";
    if (timing.paused_ms > 0)
    {
        out += "; paused for " + std::to_string(timing.paused_ms) + " ms (not counted)";
    }
    return out;
}

std::string format_run_text(const RunReport& report)
{
    const RunResult result = report.result();
    if (result == RunResult::Unreadable || result == RunResult::Usage)
    {
        return format_text(report.check);
    }
    std::string out = detail::check_text_body(report.check, detail::scenario_of(report.check));
    const std::string counts = detail::count_summary(report.errors(), report.warnings(), report.notes());
    if (!report.run)
    {
        out += "nothing was started: the check found " +
               std::string(report.check.errors() > 0 ? "errors" : "warnings, and --strict fails on them") +
               " (vehicle_sil_launch check " +
               (report.check.config && !report.check.config->variant.empty() ? "--variant " + report.check.config->variant + " " : std::string{}) +
               report.check.file + " shows the same)\n\nfailed: " + counts + "\n";
        return out;
    }
    const runner::RunOutcome& run = *report.run;
    std::string state;
    switch (run.end.simulation)
    {
    case runner::SimulationEnd::NotStarted:
        state = !run.setup.error.empty()      ? "the simulation could not be set up"
                : !run.end.interrupted_by.empty() ? run.end.stop_text() + " before the simulation started"
                                              : "the simulation did not start";
        break;
    case runner::SimulationEnd::ReachedStopAt:
        state = "the simulation ran to stop_at_ms (" + std::to_string(run.end.stop_at_ms.value_or(0)) + " ms) and ended";
        break;
    case runner::SimulationEnd::Ended:
        state = !run.end.controller_state.empty() ? "the simulation ended in state " + run.end.controller_state
                : !run.scenario.not_observed.empty()
                    ? "the simulation was stopped before its first step: the scenario was not begun"
                : run.end.stopped_by_scenario     ? "the simulation ran until the scenario was over (" +
                                                    std::to_string(run.timing.sim_ms) + " ms) and ended"
                                              : "the simulation ran until a participant ended it";
        break;
    case runner::SimulationEnd::Aborted:
        state = run.end.timed_out ? "the simulation was aborted: it did not end within --timeout-ms (" +
                                    std::to_string(run.end.timeout_ms.value_or(0)) + " ms)"
                : run.end.failed_participant.empty() ? "the simulation was aborted"
                                                 : "the simulation was aborted: participant '" + run.end.failed_participant + "' failed";
        break;
    case runner::SimulationEnd::Interrupted:
        state = run.end.stop_text() + ": the simulation was stopped";
        break;
    }
    out += "run: " + state + "\n";
    if (const std::string time = run.end.simulation != runner::SimulationEnd::NotStarted ? detail::timing_text(run.timing) : std::string{};
        !time.empty())
    {
        out += time + "\n";
    }
    out += "\n";
    if (run.scenario.result)
    {
        out += detail::scenario_text(*run.scenario.result) + "\n";
    }
    for (const runner::DynamicScenarioResult& dyn : run.scenario.dynamic_results)
    {
        out += "dynamic scenario #" + std::to_string(dyn.scenario_id) + ":\n" + detail::scenario_text(dyn.result) + "\n";
    }
    // --connect: the networks connected to a real bus, each through its bridge (the last rows below).
    for (const runner::RunOutside& o : run.outside)
    {
        out += "outside: " + o.network + " -> " + config::connect_target_text(o.target, o.virtual_target) + " (" +
               o.participant + ")";
        if (o.to_outside && o.from_outside)
        {
            out += ": " + std::to_string(*o.to_outside) + (*o.to_outside == 1 ? " frame out, " : " frames out, ") +
                   std::to_string(*o.from_outside) + " from devices";
        }
        out += "\n";
    }
    if (!run.outside.empty())
    {
        out += "\n";
    }
    if (!run.participants.empty())
    {
        std::vector<std::vector<std::string>> rows{{"participant", "required", "ended"}};
        for (const auto& p : run.participants)
        {
            rows.push_back({p.name, !p.enabled ? "-" : p.required ? "yes" : "no", ending_cell(p)});
        }
        out += detail::table_text(rows) + "\n";
    }
    if (run.traffic)
    {
        out += detail::traffic_text(*run.traffic) + "\n";
    }
    out += detail::findings_text(report.check.file, report.findings);
    switch (result)
    {
    case RunResult::Passed: out += "passed: " + counts + "\n"; break;
    case RunResult::Stopped: out += "stopped: " + counts + "\n"; break;
    case RunResult::Incomplete: out += "incomplete: " + counts + "\n"; break;
    case RunResult::Interrupted: out += "interrupted: " + counts + "\n"; break;
    default:
        out += "failed: " + counts + (report.errors() == 0 && run.setup.error.empty() ? " (--strict)" : "") + "\n";
        break;
    }
    return out;
}

namespace {

/// A virtual time in milliseconds for people ("300", "2.5").
std::string sim_millis_text(SimTime t)
{
    return config::detail::millis_text(to_ns(t));
}

std::string hex_u32(std::uint32_t value, int width)
{
    char buf[24];
    std::snprintf(buf, sizeof(buf), "0x%0*X", width, static_cast<unsigned>(value));
    return buf;
}

std::string format_can_evidence_text(const scenario::CanEvidence& ev)
{
    std::string out = ev.network + " " + std::string(can_codec::to_string(ev.kind));
    if (!ev.message.empty())
    {
        out += " " + ev.message;
    }
    if (ev.kind == can_codec::MatchKind::Raw && ev.can_id)
    {
        out += " (ID " + hex_u32(*ev.can_id, ev.extended.value_or(false) ? 8 : 3) +
               (ev.extended.value_or(false) ? " ext" : " std") + ")";
    }
    else if (ev.kind == can_codec::MatchKind::J1939 && ev.pgn)
    {
        out += " (PGN " + hex_u32(*ev.pgn, 4);
        if (ev.sa)
        {
            out += ", SA " + hex_u32(*ev.sa, 2);
        }
        if (ev.da)
        {
            out += ", DA " + hex_u32(*ev.da, 2);
        }
        out += ")";
    }
    if (ev.at)
    {
        out += " at " + sim_millis_text(*ev.at) + " ms";
    }
    if (ev.started_at && (!ev.at || *ev.started_at != *ev.at))
    {
        out += " (started " + sim_millis_text(*ev.started_at) + " ms)";
    }
    if (ev.ack_at)
    {
        out += " (ack " + sim_millis_text(*ev.ack_at) + " ms)";
    }
    if (ev.seq)
    {
        out += (ev.kind == can_codec::MatchKind::Raw ? " seq=" : " first_seq=") + std::to_string(*ev.seq);
    }
    out += " [matched=" + std::to_string(ev.matched_count) + "]";
    if (!ev.signals.empty())
    {
        out += ": ";
        for (std::size_t i = 0; i < ev.signals.size(); ++i)
        {
            const auto& s = ev.signals[i];
            if (i > 0)
            {
                out += "; ";
            }
            out += s.name + "=" + s.actual + (s.matched ? " (ok)" : " (expected " + s.expected + ")");
        }
    }
    return out;
}

void write_can_evidence_json(vehicle_sil::json::JsonWriter& w, const scenario::CanEvidence& ev)
{
    const auto time = [&w](std::string_view key, const std::optional<SimTime>& t) {
        w.real(key, t ? std::optional<double>(static_cast<double>(to_ns(*t)) /
                                              static_cast<double>(config::detail::kNanosPerMilli))
                      : std::nullopt);
    };
    w.begin_object("can_evidence");
    w.string("network", ev.network);
    w.string("kind", can_codec::to_string(ev.kind));
    if (!ev.message.empty())
    {
        w.string("message", ev.message);
    }
    if (ev.kind == can_codec::MatchKind::Raw)
    {
        if (ev.can_id)
        {
            w.integer("can_id", static_cast<std::int64_t>(*ev.can_id));
        }
        if (ev.extended)
        {
            w.boolean("extended", *ev.extended);
        }
    }
    else
    {
        if (ev.pgn)
        {
            w.integer("pgn", static_cast<std::int64_t>(*ev.pgn));
        }
        if (ev.sa)
        {
            w.integer("sa", static_cast<std::int64_t>(*ev.sa));
        }
        if (ev.da)
        {
            w.integer("da", static_cast<std::int64_t>(*ev.da));
        }
    }
    if (ev.at)
    {
        time("at_ms", ev.at);
    }
    if (ev.started_at)
    {
        time("started_at_ms", ev.started_at);
    }
    if (ev.observable_at)
    {
        time("observable_at_ms", ev.observable_at);
    }
    if (ev.ack_at)
    {
        time("ack_at_ms", ev.ack_at);
    }
    if (ev.seq)
    {
        w.unsigned_integer(ev.kind == can_codec::MatchKind::Raw ? "seq" : "first_seq", *ev.seq);
    }
    if (ev.last_seq && ev.kind != can_codec::MatchKind::Raw)
    {
        w.unsigned_integer("last_seq", *ev.last_seq);
    }
    w.unsigned_integer("matched_count", ev.matched_count);
    w.begin_array("signals");
    for (const scenario::CanSignalEvidence& sig : ev.signals)
    {
        w.begin_object();
        w.string("name", sig.name);
        w.string("expected", sig.expected);
        w.string("actual", sig.actual);
        w.string("state", sig.state);
        w.boolean("matched", sig.matched);
        w.end_object();
    }
    w.end_array();
    w.end_object();
}

} // namespace

std::string detail::traffic_text(const runner::RunTraffic& traffic)
{
    if (traffic.per_network.empty())
    {
        return "traffic: no network in use\n";
    }
    const auto why = [](runner::TrafficNotCounted reason) -> std::string {
        switch (reason)
        {
        case runner::TrafficNotCounted::None: return {};
        case runner::TrafficNotCounted::NoControlLink: return "not counted: no control link";
        case runner::TrafficNotCounted::Restarted: return "not counted: restarted";
        case runner::TrafficNotCounted::RealTime: return "not counted: real time";
        case runner::TrafficNotCounted::NoCounters: return "not counted: J1939 only (raw CAN/non-J1939 traffic not counted)";
        case runner::TrafficNotCounted::Mapped: return "not counted: counters mapped by variables";
        case runner::TrafficNotCounted::NoSample: return "not counted: no sample before the end";
        }
        return {};
    };
    const auto unplaced = [](const runner::TrafficUnplaced& p) -> std::string {
        switch (p.reason)
        {
        case runner::TrafficUnplacedReason::NoControlLink: return "unplaced: no control link";
        case runner::TrafficUnplacedReason::NoCounters: return "unplaced: J1939 only (raw CAN/non-J1939 traffic not counted)";
        }
        return {};
    };
    const auto participants = [](std::size_t n) { return std::to_string(n) + (n == 1 ? " participant" : " participants"); };
    std::string line;
    std::vector<std::vector<std::string>> rows{{"network", "participant", "sent", "received"}};
    for (const runner::TrafficNetwork& network : traffic.per_network)
    {
        const std::size_t counted = network.counted();
        const std::size_t others = network.participants.size() - counted;
        const std::string may_be =
            network.unplaced.empty() ? std::string{} : ", " + std::to_string(network.unplaced.size()) + " unplaced";
        const std::string in_all = " (" + std::to_string(counted) + " counted" +
                                   (others > 0 ? ", " + std::to_string(others) + " not counted" : std::string{}) + may_be + ")";
        // "nothing sent" only when everyone who may be on it is counted and nobody received.
        const bool silent = network.senders() == 0 && others == 0 && network.unplaced.empty() && network.receivers() == 0;
        // Who sent and who received, not a share: a participant that only listens is as it should be.
        line += (line.empty() ? "" : "; ") + network.name + ": " +
                (network.participants.empty() ? "not counted (no participant known to be on it" + may_be + ")"
                 : counted == 0               ? "not counted (" + participants(others) + ")"
                 : silent                     ? "nothing sent" + in_all
                                              : participants(network.senders()) + " sent, " +
                                                    std::to_string(network.receivers()) + " received" + in_all);
        for (const runner::TrafficParticipant& p : network.participants)
        {
            std::vector<std::string> row{network.name, p.name, p.frames_sent ? std::to_string(*p.frames_sent) : "-",
                                         p.frames_received ? std::to_string(*p.frames_received) : "-"};
            if (!p.counted())
            {
                row.push_back(why(p.not_counted));
            }
            rows.push_back(std::move(row));
        }
        if (network.participants.empty())
        {
            rows.push_back({network.name, "-", "-", "-", "no participant known to be on it"});
        }
        // One that its counters place on another network gets a row here; one that is known on
        // no network gets one row after the networks.
        for (const runner::TrafficUnplaced& p : network.unplaced)
        {
            if (std::find(traffic.unplaced.begin(), traffic.unplaced.end(), p) == traffic.unplaced.end())
            {
                rows.push_back({network.name, p.name, "-", "-", unplaced(p)});
            }
        }
    }
    for (const runner::TrafficUnplaced& p : traffic.unplaced)
    {
        rows.push_back({"-", p.name, "-", "-", unplaced(p)});
    }
    // The numbers to the right.
    for (const std::size_t column : {std::size_t{2}, std::size_t{3}})
    {
        std::size_t width = 0;
        for (const auto& row : rows)
        {
            width = std::max(width, row[column].size());
        }
        for (std::size_t i = 1; i < rows.size(); ++i)
        {
            rows[i][column].insert(0, width - rows[i][column].size(), ' ');
        }
    }
    return "traffic: " + line + " (steps before " + std::to_string(traffic.before_ms) + " ms)\n\n" + detail::table_text(rows);
}

std::string detail::scenario_text(const scenario::ScenarioRun& scenario)
{
    const auto passed = static_cast<std::size_t>(std::count_if(
        scenario.steps.begin(), scenario.steps.end(), [](const scenario::ScenarioStepRun& step) { return step.status == scenario::StepStatus::Passed; }));
    std::string state;
    switch (scenario.status)
    {
    case scenario::ScenarioStatus::NotRun: state = "not run"; break;
    case scenario::ScenarioStatus::Passed: state = "passed"; break;
    case scenario::ScenarioStatus::Failed: state = "FAILED"; break;
    case scenario::ScenarioStatus::Incomplete: state = "incomplete"; break;
    }
    std::string headerMeta;
    if (!scenario.name.empty())
    {
        headerMeta = scenario.name;
    }
    if (!scenario.case_name.empty())
    {
        headerMeta += (headerMeta.empty() ? "" : ", ") + std::string("case ") + scenario.case_name;
    }
    std::string out = "scenario " + scenario.file + (headerMeta.empty() ? "" : " (" + headerMeta + ")") + ": " + state +
                      ", " + std::to_string(passed) + " of " + std::to_string(scenario.steps.size()) + " steps passed" +
                      (scenario.skipped() > 0 ? ", " + std::to_string(scenario.skipped()) + " skipped" : std::string{}) +
                      (scenario.unchecked_expects() > 0
                           ? ", " + std::to_string(scenario.unchecked_expects()) +
                                 (scenario.unchecked_expects() == 1 ? " expect not checked" : " expects not checked")
                           : std::string{}) +
                      "\n\n";
    const bool hasFile = std::any_of(scenario.steps.begin(), scenario.steps.end(), [&](const scenario::ScenarioStepRun& s) {
        return !s.file.empty() && s.file != scenario.file;
    });
    const bool hasName = std::any_of(scenario.steps.begin(), scenario.steps.end(),
                                     [](const scenario::ScenarioStepRun& s) { return !s.name.empty(); });
    std::vector<std::string> header{hasFile ? "where" : "line"};
    if (hasName)
    {
        header.push_back("name");
    }
    header.push_back("step");
    header.push_back("result");
    header.push_back("at");
    std::vector<std::vector<std::string>> rows{std::move(header)};
    for (const scenario::ScenarioStepRun& step : scenario.steps)
    {
        std::vector<std::string> row;
        const std::size_t shownLine =
            step.status == scenario::StepStatus::Failed && step.failed_line > 0 ? step.failed_line : step.line;
        row.push_back(hasFile ? ((step.file.empty() ? scenario.file : step.file) + ":" + std::to_string(shownLine))
                              : std::to_string(shownLine));
        if (hasName)
        {
            row.push_back(step.name.empty() ? std::string("-") : step.name);
        }
        row.push_back(step.text);
        row.push_back(scenario::step_result_text(step.status));
        row.push_back(step.at ? sim_millis_text(*step.at) + " ms" : "-");
        rows.push_back(std::move(row));
    }
    out += detail::table_text(rows);
    // Why, for the steps that were skipped and the expects that were not checked: the table has no
    // room for it.
    const auto add_call_stack = [&](const std::vector<scenario::SourceFrame>& stack) {
        if (!stack.empty())
        {
            out += scenario::format_call_stack_text(stack, "    ") + "\n";
        }
    };
    if (!scenario.parallel_groups.empty())
    {
        for (const scenario::ScenarioParallelGroupRun& grp : scenario.parallel_groups)
        {
            const std::string where =
                grp.file.empty() ? "line " + std::to_string(grp.line) : grp.file + ":" + std::to_string(grp.line);
            out += "parallel group #" + std::to_string(grp.group);
            if (!grp.name.empty())
            {
                out += " (" + grp.name + ")";
            }
            out += " at " + where + ": " + scenario::step_result_text(grp.status);
            if (grp.origin && grp.join)
            {
                out += " (" + sim_millis_text(*grp.origin) + ".." + sim_millis_text(*grp.join) + " ms)";
            }
            else if (grp.origin)
            {
                out += " (origin " + sim_millis_text(*grp.origin) + " ms)";
            }
            out += "\n";
            add_call_stack(grp.call_stack);
        }
    }
    for (const scenario::ScenarioStepRun& step : scenario.steps)
    {
        const std::string where = step.file.empty() ? "line " + std::to_string(step.line) : step.file + ":" + std::to_string(step.line);
        if (step.status == scenario::StepStatus::Skipped)
        {
            out += where + " skipped: " + step.message + "\n";
            add_call_stack(step.call_stack);
        }
        else if (!step.expect_skipped.empty())
        {
            out += where + " expect not checked: " + step.expect_skipped + "\n";
            add_call_stack(step.call_stack);
        }
        if (step.can_evidence)
        {
            out += where + " can evidence: " + format_can_evidence_text(*step.can_evidence) + "\n";
        }
        if (step.condition && !step.condition->matched && step.status == scenario::StepStatus::Passed)
        {
            out += where + " condition false (boundary " + sim_millis_text(step.condition->evaluated_at) + " ms): " +
                   step.condition->reason + "\n";
        }
    }
    return out;
}

std::string format_run_json(const RunReport& report)
{
    vehicle_sil::json::JsonWriter w;
    detail::write_run_json(w, {}, report);
    std::string out = w.take();
    out += '\n';
    return out;
}

std::string format_result_event(const RunReport& report, bool launcher_ends, const ExecutionStatus* status)
{
    vehicle_sil::json::JsonWriter w(true);
    w.begin_object();
    w.boolean("launcher_ends", launcher_ends);
    if (status != nullptr)
    {
        w.begin_object("status");
        detail::write_status_members(w, *status);
        w.end_object();
    }
    detail::write_run_json(w, "result", report);
    w.end_object();
    return w.take();
}

void detail::write_run_json(vehicle_sil::json::JsonWriter& w, std::string_view key, const RunReport& report)
{
    w.begin_object(key);
    w.integer("vehicle_sil_run", kRunFormat);
    w.string("vehicle_sil", version());
    if (report.check.file.empty())
    {
        w.null("file");
    }
    else
    {
        w.string("file", report.check.file);
    }
    w.string("result", result_name(report.result()));
    if (report.run)
    {
        w.string("end", runner::end_reason_name(runner::end_reason(*report.run)));
    }
    else
    {
        w.null("end");
    }
    w.boolean("ok", report.ok());
    w.string("message", report.message());
    w.boolean("strict", report.strict);
    w.integer("errors", static_cast<std::int64_t>(report.errors()));
    w.integer("warnings", static_cast<std::int64_t>(report.warnings()));
    w.integer("notes", static_cast<std::int64_t>(report.notes()));
    if (report.run)
    {
        w.string("simulation", simulation_name(report.run->end.simulation));
    }
    else
    {
        w.null("simulation");
    }
    if (report.run && !report.run->end.interrupted_by.empty())
    {
        w.string("interrupted_by", report.run->end.interrupted_by);
    }
    else
    {
        w.null("interrupted_by");
    }
    if (report.run && !report.run->setup.registry_uri.empty())
    {
        w.string("registry_uri", report.run->setup.registry_uri);
    }
    else
    {
        w.null("registry_uri");
    }
    if (report.run)
    {
        const config::RunTiming& t = report.run->timing;
        if (report.run->end.stop_at_ms) w.integer("stop_at_ms", *report.run->end.stop_at_ms);
        else w.null("stop_at_ms");
        w.begin_object("timing");
        if (t.speed)
        {
            w.real("speed", t.speed);
        }
        else
        {
            w.string("speed", "max");
        }
        const auto millis = [](const std::optional<std::int64_t>& ns) {
            return ns ? std::optional<double>(static_cast<double>(*ns) / static_cast<double>(config::detail::kNanosPerMilli)) : std::nullopt;
        };
        w.integer("time_step_ms", t.time_step_ms);
        w.real("ecu_step_ms", millis(t.ecu_step_ns));
        w.real("step_delay_ms", millis(t.step_delay_ns));
        w.integer("late_tolerance_ms", t.late_tolerance_ms);
        w.integer("sim_ms", t.sim_ms);
        w.integer("wall_ms", t.wall_ms);
        w.real("actual_speed", t.actual_speed());
        w.integer("paced_steps", static_cast<std::int64_t>(t.paced_steps));
        w.integer("late_steps", static_cast<std::int64_t>(t.late_steps));
        w.integer("max_late_ms", t.max_late_ms);
        w.integer("slipped_ms", t.slipped_ms);
        w.integer("late_ms", t.late_ms);
        w.integer("paused_ms", t.paused_ms);
        w.end_object();
    }
    else
    {
        w.null("timing");
    }
    w.begin_array("participants");
    if (report.run)
    {
        for (const auto& p : report.run->participants)
        {
            w.begin_object();
            w.string("name", p.name);
            w.boolean("required", p.required);
            w.boolean("enabled", p.enabled);
            w.boolean("manual", p.manual);
            if (p.for_network.empty())
            {
                w.null("for_network");
            }
            else
            {
                w.string("for_network", p.for_network);
            }
            w.string("ended", ending_name(p.ending));
            if (p.exit && !p.exit->signal)
            {
                w.integer("exit_code", p.exit->code);
            }
            else
            {
                w.null("exit_code");
            }
            if (p.exit && p.exit->signal)
            {
                w.string("signal", process::signal_name(*p.exit->signal));
            }
            else
            {
                w.null("signal");
            }
            w.boolean("left_processes", p.left_processes);
            if (p.reap_unconfirmed)
            {
                w.boolean("reap_unconfirmed", true);
            }
            if (p.log.empty())
            {
                w.null("log");
            }
            else
            {
                w.string("log", p.log);
            }
            w.begin_object("control_link");
            w.string("state", runner::control_link_name(p.control));
            if (p.control == runner::ControlLink::Connected)
            {
                w.integer("variables", static_cast<std::int64_t>(p.control_variables));
            }
            else
            {
                w.null("variables");
            }
            if (p.control == runner::ControlLink::VersionMismatch)
            {
                w.integer("version", p.control_version);
            }
            else
            {
                w.null("version");
            }
            w.integer("late_messages", static_cast<std::int64_t>(p.control_late_messages));
            w.end_object();
            w.end_object();
        }
    }
    w.end_array();
    w.begin_array("outside");
    if (report.run)
    {
        for (const runner::RunOutside& o : report.run->outside)
        {
            w.begin_object();
            w.string("network", o.network);
            w.string("target", o.target);
            if (o.virtual_target)
            {
                w.string("virtual_target", *o.virtual_target);
            }
            w.string("participant", o.participant);
            const auto count = [&w](const char* name, const std::optional<std::uint64_t>& value) {
                if (value)
                {
                    w.integer(name, static_cast<std::int64_t>(*value));
                }
                else
                {
                    w.null(name);
                }
            };
            count("to_outside", o.to_outside);
            count("from_outside", o.from_outside);
            // Every count of the bridge's last statistics line, with its own keys.
            w.begin_object("counts");
            for (const auto& [name, value] : o.link.counts)
            {
                w.integer(name, static_cast<std::int64_t>(value));
            }
            w.end_object();
            w.end_object();
        }
    }
    w.end_array();
    if (report.run && report.run->traffic)
    {
        const runner::RunTraffic& traffic = *report.run->traffic;
        w.begin_object("traffic");
        w.integer("before_ms", traffic.before_ms);
        const auto unplaced = [&w](const std::vector<runner::TrafficUnplaced>& all) {
            w.begin_array("unplaced");
            for (const runner::TrafficUnplaced& p : all)
            {
                w.begin_object();
                w.string("participant", p.name);
                w.string("reason", runner::traffic_unplaced_reason_name(p.reason));
                w.end_object();
            }
            w.end_array();
        };
        unplaced(traffic.unplaced);
        w.begin_array("networks");
        for (const runner::TrafficNetwork& network : traffic.per_network)
        {
            w.begin_object();
            w.string("name", network.name);
            w.string("kind", network.kind);
            w.integer("counted", static_cast<std::int64_t>(network.counted()));
            w.integer("senders", static_cast<std::int64_t>(network.senders()));
            w.integer("receivers", static_cast<std::int64_t>(network.receivers()));
            if (const std::optional<bool> delivered = network.delivered())
            {
                w.boolean("delivered", *delivered);
            }
            else
            {
                w.null("delivered");
            }
            unplaced(network.unplaced);
            w.begin_array("participants");
            for (const runner::TrafficParticipant& p : network.participants)
            {
                const auto number = [&w](std::string_view member, const std::optional<std::int64_t>& value) {
                    if (value)
                    {
                        w.integer(member, *value);
                    }
                    else
                    {
                        w.null(member);
                    }
                };
                w.begin_object();
                w.string("name", p.name);
                w.boolean("counted", p.counted());
                if (p.counted())
                {
                    w.null("not_counted");
                }
                else
                {
                    w.string("not_counted", runner::traffic_not_counted_name(p.not_counted));
                }
                if (p.virtual_time)
                {
                    w.boolean("virtual_time", *p.virtual_time);
                }
                else
                {
                    w.null("virtual_time");
                }
                w.real("at_ms", p.at ? std::optional<double>(static_cast<double>(to_ns(*p.at)) / static_cast<double>(config::detail::kNanosPerMilli))
                                     : std::nullopt);
                number("frames_sent", p.frames_sent);
                number("frames_received", p.frames_received);
                w.end_object();
            }
            w.end_array();
            w.end_object();
        }
        w.end_array();
        w.end_object();
    }
    else
    {
        w.null("traffic");
    }
    detail::write_findings_json(w, report.check.file, report.findings);
    detail::write_check_json(w, "check", report.check, detail::CheckJsonParts::WithoutConfiguration);
    if (report.run && report.run->scenario.result)
    {
        // Only with --scenario: a result without one is as it was before scenarios.
        detail::write_scenario_json(w, "scenario", *report.run->scenario.result);
    }
    if (report.run && report.run->scenario.allow_scenarios)
    {
        w.begin_array("scenarios");
        for (const runner::DynamicScenarioResult& dyn : report.run->scenario.dynamic_results)
        {
            w.begin_object();
            w.integer("scenario_id", static_cast<std::int64_t>(dyn.scenario_id));
            detail::write_scenario_json(w, "scenario", dyn.result, /*include_start_ms=*/true);
            w.end_object();
        }
        w.end_array();
    }
    if (report.run && !report.run->faults.empty())
    {
        w.begin_array("faults");
        for (const runner::FaultRun& f : report.run->faults)
        {
            w.begin_object();
            w.unsigned_integer("index", f.index);
            w.string("placement", f.placement);
            w.string("network", f.network);
            w.string("participant", f.participant);
            if (f.controller && !f.controller->empty())
            {
                w.string("controller", *f.controller);
            }
            w.string("direction", config::to_string(f.direction));
            w.integer("requested_start_ms", f.requested_start_ms);
            if (f.requested_end_ms)
            {
                w.integer("requested_end_ms", *f.requested_end_ms);
            }
            else
            {
                w.null("requested_end_ms");
            }
            w.real("effective_start_ms", f.effective_start_ms);
            w.real("effective_end_ms", f.effective_end_ms);
            w.string("end_reason", runner::fault_end_reason_name(f.end_reason));
            w.begin_object("drop_counts");
            w.unsigned_integer("tx_canceled", f.drop_counts.tx_canceled.value_or(0));
            w.unsigned_integer("rx_suppressed", f.drop_counts.rx_suppressed.value_or(0));
            if (!f.drop_counts.measured())
            {
                w.boolean("measured", false);
            }
            w.end_object();
            w.unsigned_integer("matched_controllers", f.matched_controllers);
            w.end_object();
        }
        w.end_array();
    }
    if (report.run && !report.run->scenario.timeline.empty())
    {
        w.string("timeline", report.run->scenario.timeline);
    }
    else
    {
        w.null("timeline");
    }
    if (report.run && !report.run->scenario.timeline.empty() && report.run->scenario.timeline_error.empty() &&
        report.timeline_content && !report.timeline_content->sha256.empty())
    {
        w.begin_object("timeline_content");
        w.unsigned_integer("bytes", report.timeline_content->bytes);
        w.string("sha256", report.timeline_content->sha256);
        w.end_object();
    }
    if (report.run && (!report.run->end.failed_participant.empty() || !report.run->end.failure_reason.empty() ||
                       report.run->end.timed_out))
    {
        const runner::OutcomeEnd& end = report.run->end;
        w.begin_object("end_detail");
        if (end.failed_participant.empty())
        {
            w.null("failed_participant");
        }
        else
        {
            w.string("failed_participant", end.failed_participant);
        }
        if (end.failure_reason.empty())
        {
            w.null("failure_reason");
        }
        else
        {
            w.string("failure_reason", end.failure_reason);
        }
        w.boolean("timed_out", end.timed_out);
        if (end.timed_out && end.timeout_ms)
        {
            w.integer("timeout_ms", *end.timeout_ms);
        }
        else
        {
            w.null("timeout_ms");
        }
        w.end_object();
    }
    if (report.run && report.run->fault_simulator_reap_unconfirmed)
    {
        w.boolean("reap_unconfirmed", true);
    }
    w.end_object();
}

void detail::write_scenario_step_members(vehicle_sil::json::JsonWriter& w, const scenario::ScenarioStepRun& step)
{
    const auto time = [&w](std::string_view key, const std::optional<SimTime>& t) {
        w.real(key, t ? std::optional<double>(static_cast<double>(to_ns(*t)) / static_cast<double>(config::detail::kNanosPerMilli)) : std::nullopt);
    };
    w.integer("index", static_cast<std::int64_t>(step.index));
    if (!step.file.empty())
    {
        w.string("file", step.file);
    }
    w.integer("line", static_cast<std::int64_t>(step.line));
    if (step.status == scenario::StepStatus::Failed && step.failed_line > 0 && step.failed_line != step.line)
    {
        w.integer("failed_line", static_cast<std::int64_t>(step.failed_line));
    }
    w.string("kind", scenario::step_kind_name(step.kind));
    if (!step.name.empty())
    {
        w.string("name", step.name);
    }
    w.string("text", step.text);
    w.string("status", scenario::step_status_name(step.status));
    time("start_ms", step.start);
    time("at_ms", step.at);
    time("end_ms", step.end);
    if (step.status == scenario::StepStatus::Failed || step.status == scenario::StepStatus::Skipped ||
        (step.status == scenario::StepStatus::Unfinished && !step.code.empty()))
    {
        w.string("code", step.code);
        w.string("message", step.message);
    }
    else
    {
        w.null("code");
        w.null("message");
    }
    if (!step.expect_skipped.empty())
    {
        // Only when there is one: the steps of a scenario without it are as they were.
        w.string("expect_skipped", step.expect_skipped);
    }
    if (step.can_evidence)
    {
        write_can_evidence_json(w, *step.can_evidence);
    }
    if (step.condition)
    {
        const scenario::StepConditionResult& cond = *step.condition;
        w.begin_object("condition");
        w.boolean("matched", cond.matched);
        time("evaluated_at_ms", cond.evaluated_at);
        w.string("reason", cond.reason);
        w.begin_array("samples");
        for (const scenario::StepConditionSample& s : cond.samples)
        {
            w.begin_object();
            w.string("variable", s.variable);
            if (!s.value)
            {
                w.null("value");
            }
            else if (const auto* b = std::get_if<bool>(&*s.value))
            {
                w.boolean("value", *b);
            }
            else if (const auto* i = std::get_if<std::int64_t>(&*s.value))
            {
                w.integer("value", *i);
            }
            else
            {
                w.real("value", std::get<double>(*s.value));
            }
            time("sample_ms", s.sample);
            w.integer("generation", static_cast<std::int64_t>(s.generation));
            if (s.availability)
            {
                w.string("availability", scenario::availability_name(*s.availability));
                time("availability_ms", s.availability_at);
            }
            w.end_object();
        }
        w.end_array();
        w.end_object();
    }
    if (step.parallel.active())
    {
        w.begin_object("parallel");
        w.integer("group", static_cast<std::int64_t>(step.parallel.group));
        w.integer("branch", static_cast<std::int64_t>(step.parallel.branch));
        w.integer("leaf", static_cast<std::int64_t>(step.parallel.leaf));
        w.end_object();
    }
    detail::write_call_stack_json(w, "call_stack", step.call_stack);
}

namespace {

void write_control_value(vehicle_sil::json::JsonWriter& w, std::string_view key, const std::optional<control::Value>& value)
{
    if (!value)
    {
        w.null(key);
    }
    else if (const auto* b = std::get_if<bool>(&*value))
    {
        w.boolean(key, *b);
    }
    else if (const auto* i = std::get_if<std::int64_t>(&*value))
    {
        w.integer(key, *i);
    }
    else
    {
        w.real(key, std::get<double>(*value));
    }
}

void write_step_failure_json(vehicle_sil::json::JsonWriter& w, const scenario::ScenarioStepRun& step)
{
    const auto time = [&w](std::string_view key, const std::optional<SimTime>& t) {
        w.real(key, t ? std::optional<double>(static_cast<double>(to_ns(*t)) / static_cast<double>(config::detail::kNanosPerMilli)) : std::nullopt);
    };
    const scenario::StepFailure& failure = *step.failure;
    w.begin_object("failure");
    time("at_ms", step.at);
    w.string("code", step.code);
    w.begin_array("conditions");
    for (const scenario::StepFailedCondition& cond : failure.conditions)
    {
        w.begin_object();
        w.string("variable", cond.variable);
        w.begin_array("expected");
        for (const scenario::StepExpectedComparison& exp : cond.expected)
        {
            w.begin_object();
            w.string("op", scenario::compare_name(exp.op));
            if (!exp.variable.empty())
            {
                w.null("value");
                w.string("variable", exp.variable);
            }
            else
            {
                write_control_value(w, "value", exp.value);
            }
            w.real("tolerance", exp.tolerance);
            w.end_object();
        }
        w.end_array();
        write_control_value(w, "actual", cond.actual);
        time("sample_ms", cond.sample);
        if (!cond.compared.empty())
        {
            w.begin_array("compared");
            for (const scenario::StepComparedValue& rhs : cond.compared)
            {
                w.begin_object();
                w.string("variable", rhs.variable);
                write_control_value(w, "value", rhs.value);
                time("sample_ms", rhs.sample);
                w.end_object();
            }
            w.end_array();
        }
        if (cond.expected_availability)
        {
            w.string("expected_availability", scenario::availability_name(*cond.expected_availability));
            if (cond.actual_availability)
            {
                w.string("actual_availability", scenario::availability_name(*cond.actual_availability));
            }
            else
            {
                w.null("actual_availability");
            }
            time("availability_ms", cond.availability_ms);
            time("availability_since_ms", cond.availability_since_ms);
            if (cond.availability_reason)
            {
                w.string("availability_reason", scenario::availability_reason_name(*cond.availability_reason));
            }
            else
            {
                w.null("availability_reason");
            }
        }
        if (cond.expected_transition)
        {
            w.string("expected_transition", scenario::transition_name(*cond.expected_transition));
            write_control_value(w, "previous", cond.previous);
            time("previous_sample_ms", cond.previous_sample);
            if (cond.transition_reason)
            {
                w.string("transition_reason", scenario::transition_reason_name(*cond.transition_reason));
            }
            else
            {
                w.null("transition_reason");
            }
        }
        w.end_object();
    }
    w.end_array();
    w.begin_array("writes");
    for (const scenario::StepFailedWrite& write : failure.writes)
    {
        w.begin_object();
        w.string("variable", write.variable);
        time("at_ms", write.at);
        write_control_value(w, "value", write.value);
        if (write.applied)
        {
            w.boolean("applied", *write.applied);
        }
        else
        {
            w.null("applied");
        }
        if (write.reason.empty())
        {
            w.null("reason");
        }
        else
        {
            w.string("reason", write.reason);
        }
        if (write.expected_apply_at)
        {
            time("expected_apply_ms", write.expected_apply_at);
            time("actual_apply_ms", write.actual_apply_at);
        }
        w.end_object();
    }
    w.end_array();
    w.end_object();
}

} // namespace

void detail::write_scenario_json(vehicle_sil::json::JsonWriter& w, std::string_view key,
                                 const scenario::ScenarioRun& scenario, bool include_start_ms)
{
    w.begin_object(key);
    w.string("file", scenario.file);
    if (scenario.name.empty())
    {
        w.null("name");
    }
    else
    {
        w.string("name", scenario.name);
    }
    w.string("status", scenario::scenario_status_name(scenario.status));
    if (include_start_ms)
    {
        w.real("start_ms",
               scenario.start_at ? std::optional<double>(static_cast<double>(to_ns(*scenario.start_at)) /
                                                         static_cast<double>(config::detail::kNanosPerMilli))
                                 : std::nullopt);
    }
    w.real("over_at_ms", scenario.over_at ? std::optional<double>(static_cast<double>(to_ns(*scenario.over_at)) /
                                                                  static_cast<double>(config::detail::kNanosPerMilli))
                                          : std::nullopt);
    if (scenario.end_ms)
    {
        w.integer("end_ms", *scenario.end_ms);
    }
    else
    {
        w.null("end_ms");
    }
    const bool has_failed_step =
        std::any_of(scenario.steps.begin(), scenario.steps.end(),
                    [](const scenario::ScenarioStepRun& step) { return step.status == scenario::StepStatus::Failed; });
    if ((scenario.status == scenario::ScenarioStatus::Failed || scenario.status == scenario::ScenarioStatus::Incomplete) &&
        !has_failed_step && !scenario.code.empty())
    {
        w.string("code", scenario.code);
        if (!scenario.message.empty())
        {
            w.string("message", scenario.message);
        }
    }
    if (scenario.skipped() > 0)
    {
        // Only then: a result without skipped steps is as it was before them.
        w.integer("skipped_steps", static_cast<std::int64_t>(scenario.skipped()));
    }
    if (scenario.unchecked_expects() > 0)
    {
        // Only then, as skipped_steps.
        w.integer("unchecked_expects", static_cast<std::int64_t>(scenario.unchecked_expects()));
    }
    if (!scenario.parallel_groups.empty())
    {
        const auto time = [&w](std::string_view field, const std::optional<SimTime>& t) {
            w.real(field,
                   t ? std::optional<double>(static_cast<double>(to_ns(*t)) /
                                             static_cast<double>(config::detail::kNanosPerMilli))
                     : std::nullopt);
        };
        w.begin_array("parallel_groups");
        for (const scenario::ScenarioParallelGroupRun& grp : scenario.parallel_groups)
        {
            w.begin_object();
            w.integer("group", static_cast<std::int64_t>(grp.group));
            if (!grp.name.empty())
            {
                w.string("name", grp.name);
            }
            if (!grp.file.empty())
            {
                w.string("file", grp.file);
            }
            w.integer("line", static_cast<std::int64_t>(grp.line));
            time("origin_ms", grp.origin);
            time("join_ms", grp.join);
            w.string("status", scenario::step_status_name(grp.status));
            detail::write_call_stack_json(w, "call_stack", grp.call_stack);
            w.end_object();
        }
        w.end_array();
    }
    w.begin_array("steps");
    for (const scenario::ScenarioStepRun& step : scenario.steps)
    {
        w.begin_object();
        write_scenario_step_members(w, step);
        if (!scenario.parallel_groups.empty())
        {
            w.boolean("issued", step.issued);
        }
        if (step.status == scenario::StepStatus::Failed && step.failure)
        {
            write_step_failure_json(w, step);
        }
        w.end_object();
    }
    w.end_array();
    if (!scenario.case_name.empty())
    {
        w.string("case", scenario.case_name);
    }
    if (!scenario.params.empty())
    {
        write_params_json(w, "params", scenario.params);
    }
    w.end_object();
}

} // namespace vehicle_sil::launch
