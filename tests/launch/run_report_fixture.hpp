// SPDX-License-Identifier: MIT
//
// Pure run-report fixtures shared by tests/launch/test_run.cpp and
// tests/launch/test_run_scenario_reports.cpp: fabricated participants, runs, and RunReport
// construction without SIL Kit or runtime headers.

#pragma once

#include "launch_test_util.hpp"

#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/runner/run_outcome.hpp"

#include <cstddef>
#include <optional>
#include <string>
#include <utility>

namespace vehicle_sil::launch::test {

inline std::string stop_request_label()
{
    return std::string(runner::stop_request_name());
}

inline runner::ParticipantRun participant(const std::string& name, std::size_t line, bool required = true)
{
    runner::ParticipantRun p;
    p.name = name;
    p.line = line;
    p.required = required;
    return p;
}

inline runner::ParticipantRun exited(runner::ParticipantRun p, int code)
{
    p.ending = runner::Ending::Exited;
    p.exit = process::ExitStatus{code, std::nullopt};
    return p;
}

/// A run of two required ECUs that reached stop_at_ms and both exited with 0.
inline runner::RunOutcome passed_run()
{
    runner::RunOutcome o;
    o.end.simulation = runner::SimulationEnd::ReachedStopAt;
    o.end.stop_at_ms = 1000;
    o.start.timeout_ms = 30000;
    o.end.stop_timeout_ms = 10000;
    o.participants = {exited(participant("Engine", 5), 0), exited(participant("Brake", 7), 0)};
    o.timing.time_step_ms = 10;
    o.timing.late_tolerance_ms = 10;
    o.timing.sim_ms = 1000;
    o.timing.wall_ms = 40;
    return o;
}

/// passed_run() with the bridge of --connect for ETH (line 3) at eth0, which ended as `bridge` says.
inline runner::RunOutcome connected_run(runner::ParticipantRun bridge)
{
    runner::RunOutcome o = passed_run();
    bridge.name = "bridge.ETH";
    bridge.line = 3;
    bridge.required = false;
    bridge.for_network = "ETH";
    o.participants.push_back(std::move(bridge));
    o.outside.push_back(runner::RunOutside{"ETH", "eth0", "bridge.ETH", std::nullopt, std::nullopt});
    return o;
}

inline runner::ParticipantRun stopped_bridge(int code)
{
    runner::ParticipantRun p;
    p.ending = runner::Ending::Stopped;
    p.exit = process::ExitStatus{code, std::nullopt};
    return p;
}

/// A run that `by` (of `kind`) stopped while the simulation ran.
inline runner::RunOutcome stopped_run(std::string by, runner::StopKind kind)
{
    runner::RunOutcome o = passed_run();
    o.end.simulation = runner::SimulationEnd::Interrupted;
    o.end.interrupted_by = std::move(by);
    o.end.interrupted_kind = kind;
    return o;
}

/// A report of `outcome` after a check of the minimal simulation configuration that passed.
inline RunReport report_of(const runner::RunOutcome& outcome, bool strict = false)
{
    RunReport r;
    r.check.file = "sim.yaml";
    r.check.config =
        config::read_config("vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Engine\n    command: e\n")
            .config;
    r.check.strict = strict;
    r.strict = strict;
    r.run = outcome;
    r.findings = runner::assess_run(outcome);
    return r;
}

} // namespace vehicle_sil::launch::test
