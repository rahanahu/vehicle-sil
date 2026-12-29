// SPDX-License-Identifier: MIT
//
// Static YAML scenario peer lifecycle actions (start / stop):
// syntax, literal targets, timing, parallel/dynamic exclusions, source-bearing discovery,
// static stopped-access checks with template provenance, generation-local input/dither flow,
// and ScenarioEngine::issue_step rejection fallback.
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <map>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

ScenarioContext template_context(std::map<std::string, std::string> files, std::string root_file = "root.yaml")
{
    ScenarioContext ctx;
    ctx.scenario_file = std::move(root_file);
    ctx.read_template = [files = std::move(files)](const std::string& path,
                                                   std::string& problem) -> std::optional<std::string> {
        if (const auto it = files.find(path); it != files.end())
        {
            return it->second;
        }
        problem = "not found";
        return std::nullopt;
    };
    return ctx;
}

bool has_finding(const std::vector<Finding>& findings, Severity severity, const std::string& code,
                 const std::string& substring = {})
{
    return std::any_of(findings.begin(), findings.end(), [&](const Finding& f) {
        return f.severity == severity && f.code == code &&
               (substring.empty() || f.message.find(substring) != std::string::npos);
    });
}

ScenarioCatalog lifecycle_catalog()
{
    ScenarioCatalog cat = catalog();
    // Make Spare an initially stopped prepared standby ECU with variables.
    cat[2].unusable.clear();
    cat[2].step = 10ms;
    cat[2].variables = model_variables();
    cat[2].initially_stopped = true;
    for (auto& p : cat)
    {
        p.wire_revision = 1;
        p.describe_availability = true;
        for (auto& v : p.variables)
        {
            v.reports_availability = true;
        }
    }
    CatalogParticipant left_out;
    left_out.name = "VariantOnly";
    left_out.not_in_variant = true;
    cat.push_back(std::move(left_out));
    return cat;
}

} // namespace

TEST_CASE(scenario_peer_actions_syntax_timing_parallel_dynamic_and_literal_rules)
{
    // Basic start/stop parsing, kind-based waits(), step_kind_name(), text, and has_peer_actions.
    {
        const Scenario ordinary = read(kHead + "  - set: { Body.level: 10 }\n");
        CHECK(!ordinary.has_peer_actions);

        const Scenario s = read(kHead + "  - at_ms: 100\n    stop: Body\n  - after_ms: 50\n    start: Body\n");
        CHECK(s.has_peer_actions);
        CHECK_EQ(s.steps.size(), std::size_t{2});
        CHECK(s.steps[0].kind == StepKind::Stop);
        CHECK(s.steps[0].ecu == "Body");
        CHECK(s.steps[0].waits());
        CHECK(std::string(step_kind_name(StepKind::Stop)) == "stop");
        CHECK(s.steps[0].text == "stop Body");
        CHECK(s.steps[1].kind == StepKind::Start);
        CHECK(s.steps[1].ecu == "Body");
        CHECK(s.steps[1].waits());
        CHECK(std::string(step_kind_name(StepKind::Start)) == "start");
        CHECK(s.steps[1].text == "start Body");

        // Kind-based waits() stays true even on a default-constructed step with empty ecu.
        ScenarioStep empty_stop;
        empty_stop.kind = StepKind::Stop;
        CHECK(empty_stop.waits());
        ScenarioStep empty_start;
        empty_start.kind = StepKind::Start;
        CHECK(empty_start.waits());
    }

    // Subsequent absolute at_ms after stop or start is rejected with scenario-time.
    {
        const ScenarioRead after_stop =
            read_scenario(kHead + "  - at_ms: 10\n    stop: Body\n  - at_ms: 20\n    expect: { Door.level: 0 }\n",
                          catalog());
        CHECK(!after_stop.scenario);
        CHECK(has_finding(after_stop.findings, Severity::Error, "scenario-time", "at_ms after a step that waits"));

        const ScenarioRead after_start =
            read_scenario(kHead + "  - at_ms: 10\n    start: Body\n  - at_ms: 20\n    expect: { Body.level: 0 }\n",
                          catalog());
        CHECK(!after_start.scenario);
        CHECK(has_finding(after_start.findings, Severity::Error, "scenario-time", "at_ms after a step that waits"));
    }

    // Literal peer target rules: no ${param}, no empty/blank/control/DEL/non-string.
    {
        ScenarioContext with_param;
        with_param.params.push_back(param("ecu", "Body", ParamSource::CommandLine));
        const ScenarioRead interp =
            read_scenario(kHead + "  - start: \"${ecu}\"\n", catalog(), with_param);
        CHECK(!interp.scenario);
        CHECK(has_finding(interp.findings, Severity::Error, "scenario-param", "literal ECU name"));
        CHECK(interp.peer_actions.empty());

        for (const std::string bad : {"''", "'   '", "\"A\\tB\"", "\"A\\x7fB\"", "[Body]", "123"})
        {
            const ScenarioRead r = read_scenario(kHead + "  - stop: " + bad + "\n", catalog());
            CHECK(!r.scenario);
            CHECK(has_finding(r.findings, Severity::Error, "scenario-peer"));
            CHECK(r.peer_actions.empty());
        }
    }

    // Unknown ECU and variant-excluded ECU rejected in bound mode.
    {
        const ScenarioRead unknown = read_scenario(kHead + "  - start: Ghost\n", lifecycle_catalog());
        CHECK(!unknown.scenario);
        CHECK(has_finding(unknown.findings, Severity::Error, "scenario-peer", "unknown ECU 'Ghost'"));
        CHECK(unknown.peer_actions.empty());

        const ScenarioRead left_out = read_scenario(kHead + "  - stop: VariantOnly\n", lifecycle_catalog());
        CHECK(!left_out.scenario);
        CHECK(has_finding(left_out.findings, Severity::Error, "scenario-peer", "left out by the chosen variant"));
        CHECK(left_out.peer_actions.empty());
    }

    // Dynamic run_scenario rejects both start and stop.
    {
        ScenarioContext dyn;
        dyn.dynamic = true;
        const ScenarioRead r =
            read_scenario(kHead + "  - stop: Body\n  - start: Body\n", catalog(), dyn);
        CHECK(!r.scenario);
        CHECK(has_finding(r.findings, Severity::Error, "scenario-peer", "static scenario"));
        CHECK(r.peer_actions.empty());
    }

    // Direct and template-expanded start/stop inside parallel are rejected with provenance.
    {
        const ScenarioRead direct = read_scenario(
            kHead + "  - parallel:\n      branches:\n        - steps:\n            - stop: Body\n", catalog());
        CHECK(!direct.scenario);
        CHECK(has_finding(direct.findings, Severity::Error, "value", "cannot be used inside a parallel branch"));

        const ScenarioContext ctx = template_context({
            {"nested.yaml", "vehicle_sil_scenario_template: 2\nsteps:\n  - start: Body\n"},
        });
        const ScenarioRead via_tpl = read_scenario(
            kHead + "  - parallel:\n      branches:\n        - steps:\n            - template: nested.yaml\n",
            catalog(), ctx);
        CHECK(!via_tpl.scenario);
        const auto it = std::ranges::find_if(via_tpl.findings, [](const Finding& f) {
            return f.severity == Severity::Error && f.message.find("cannot be used inside a parallel branch") != std::string::npos;
        });
        CHECK(it != via_tpl.findings.end());
        CHECK(it->file == "nested.yaml");
        CHECK_EQ(it->line, std::size_t{3});
        CHECK_EQ(it->call_stack.size(), std::size_t{1});
    }

    // Invalid modifier and action combinations.
    {
        const std::vector<std::string> bad_steps = {
            "  - after_steps: 1\n    stop: Body\n",
            "  - timeout_ms: 100\n    stop: Body\n",
            "  - within_ms: 100\n    start: Body\n",
            "  - hold_for_ms: 100\n    stop: Body\n",
            "  - undersampled: ok\n    start: Body\n",
            "  - stop: Body\n    expect: { Door.level: 0 }\n",
            "  - start: Body\n    stop: Body\n",
            "  - start: Body\n    set: { Door.level: 1 }\n",
            "  - at_ms: 10\n    after_ms: 10\n    stop: Body\n",
        };
        for (const std::string& step_yaml : bad_steps)
        {
            const ScenarioRead r = read_scenario(kHead + step_yaml, catalog());
            CHECK(!r.scenario);
            CHECK(has_finding(r.findings, Severity::Error, "value"));
        }
    }
}

TEST_CASE(scenario_peer_actions_discovery_provenance_and_stopped_access)
{
    // Discovery records BOTH start and stop in expansion order with full provenance even when binding fails.
    {
        const ScenarioContext ctx = template_context({
            {"outer.yaml", "vehicle_sil_scenario_template: 2\nsteps:\n  - template: inner.yaml\n"},
            {"inner.yaml",
             "vehicle_sil_scenario_template: 2\nsteps:\n"
             "  - stop: Body\n"
             "  - start: Spare\n"
             "  - set: { Spare.level: 10 }\n"},
        });
        // Use base catalog() where Spare is disabled/unusable so binding of Spare.level fails!
        const ScenarioRead pass1 = read_scenario(kHead + "  - template: outer.yaml\n", catalog(), ctx);
        CHECK(!pass1.scenario);
        CHECK_EQ(pass1.peer_actions.size(), std::size_t{2});
        CHECK(pass1.peer_actions[0].kind == StepKind::Stop);
        CHECK(pass1.peer_actions[0].ecu == "Body");
        CHECK(pass1.peer_actions[0].file == "inner.yaml");
        CHECK_EQ(pass1.peer_actions[0].line, std::size_t{3});
        CHECK_EQ(pass1.peer_actions[0].call_stack.size(), std::size_t{2});
        CHECK(pass1.peer_actions[1].kind == StepKind::Start);
        CHECK(pass1.peer_actions[1].ecu == "Spare");
        CHECK(pass1.peer_actions[1].file == "inner.yaml");
        CHECK_EQ(pass1.peer_actions[1].line, std::size_t{4});
        CHECK_EQ(pass1.peer_actions[1].call_stack.size(), std::size_t{2});
    }

    // Static stopped-access rejection via add_at with full template provenance for ALL access forms.
    {
        const ScenarioCatalog cat = lifecycle_catalog();
        const ScenarioContext ctx = template_context({
            {"outer.yaml", "vehicle_sil_scenario_template: 2\nsteps:\n  - template: access.yaml\n"},
            {"access.yaml",
             "vehicle_sil_scenario_template: 2\nsteps:\n"
             "  - set: { Body.level: 5 }\n"
             "  - ramp: { Body.level: { to: 10, over_ms: 20 } }\n"
             "  - wave: { Body.level: { sine: { amplitude: 5, period_ms: 100 }, around: 10, for_ms: 100 } }\n"
             "  - dither: { Body.level: { triangle: { amplitude: 1, period_ms: 100 } } }\n"
             "  - dither: { Body.level: none }\n"
             "  - expect: { Body.level: 5 }\n"
             "  - wait_until: { Body.level: 5 }\n"
             "    timeout_ms: 50\n"
             "  - ramp: { Door.level: { to: 10, over_ms: 20 } }\n"
             "    expect: { Body.level: 5 }\n"
             "  - expect: { Body.level: { availability: inactive } }\n"
             "  - expect: { Door.level: { variable: Body.level } }\n"},
        });
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Spare.level: { dither: { triangle: { amplitude: 1, period_ms: 100 } } }\n"
            "steps:\n"
            "  - stop: Body\n"
            "  - template: outer.yaml\n"
            "  - start: Spare\n"
            "  - start: Body\n"
            "  - set: { Body.level: 15, Spare.level: 10 }\n",
            cat, ctx);
        CHECK(!r.scenario);

        // 1 inputs access on initially-stopped Spare + 10 step accesses in access.yaml = 11 scenario-peer errors.
        std::vector<Finding> peer_errors;
        for (const Finding& f : r.findings)
        {
            if (f.severity == Severity::Error && f.code == "scenario-peer")
            {
                peer_errors.push_back(f);
            }
        }
        CHECK_EQ(peer_errors.size(), std::size_t{11});
        // First is root inputs: Spare.level at line 3.
        CHECK(peer_errors[0].file.empty());
        CHECK_EQ(peer_errors[0].line, std::size_t{3});
        CHECK(peer_errors[0].message.find("Spare.level") != std::string::npos);
        // All 10 template accesses carry access.yaml provenance and 2-frame call_stack (outer -> access).
        for (std::size_t i = 1; i < peer_errors.size(); ++i)
        {
            CHECK(peer_errors[i].file == "access.yaml");
            CHECK(peer_errors[i].line >= 3);
            CHECK_EQ(peer_errors[i].call_stack.size(), std::size_t{2});
            CHECK(peer_errors[i].message.find("Body.level") != std::string::npos);
        }
    }

    // Normal access before stop, to another running ECU during stop, and after start is permitted.
    {
        const ScenarioCatalog cat = lifecycle_catalog();
        const ScenarioRead ok = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - set: { Body.level: 10 }\n"
            "  - stop: Body\n"
            "  - set: { Door.level: 20 }\n"
            "  - start: Spare\n"
            "  - set: { Spare.level: 30 }\n"
            "  - start: Body\n"
            "  - set: { Body.level: 40 }\n"
            "  - expect: { Body.level: 40, Spare.level: 30 }\n",
            cat);
        CHECK(ok.scenario.has_value());
        CHECK(ok.findings.empty());
    }
}

TEST_CASE(scenario_peer_actions_generation_local_flow_and_pre_stop_dither_unused)
{
    // 1. participants_read resets put[] on stop: a post-restart ramp without `from:` reads the restarted ECU.
    {
        const Scenario without_stop = read(
            kHead + "  - set: { Body.level: 10 }\n  - ramp: { Body.level: { to: 20, over_ms: 50 } }\n");
        const std::vector<bool> r0 = participants_read(without_stop);
        CHECK_EQ(r0.size(), std::size_t{1});
        CHECK(!r0[0]);

        const Scenario with_stop = read(
            kHead +
            "  - set: { Body.level: 10 }\n"
            "  - stop: Body\n"
            "  - start: Body\n"
            "  - ramp: { Body.level: { to: 20, over_ms: 50 } }\n");
        const std::vector<bool> r1 = participants_read(with_stop);
        CHECK_EQ(r1.size(), std::size_t{1});
        CHECK(r1[0]);
    }

    // 2. check_wide_set_inheritance resets wide_set on stop.
    {
        ScenarioCatalog wide_cat = catalog();
        wide_cat[0].variables[0].min.reset();
        wide_cat[0].variables[0].max.reset();
        const ScenarioRead with_stop = read_scenario(
            kHead +
                "  - set: { Body.level: 3000000000 }\n"
                "  - stop: Body\n"
                "  - start: Body\n"
                "  - ramp: { Body.level: { to: 10, over_ms: 50 } }\n",
            wide_cat);
        CHECK(with_stop.scenario.has_value());
        CHECK(!has_finding(with_stop.findings, Severity::Error, "scenario-value", "waveform range"));
    }

    // 3. Pre-stop inputs dither is terminated on stop:
    //    (a) A post-restart set MUST NOT silence the pre-stop scenario-dither-unused warning!
    {
        const ScenarioRead unused_before_stop = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 100 } } }\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    stop: Body\n"
            "  - start: Body\n"
            "  - set: { Body.level: 50 }\n",
            catalog());
        CHECK(unused_before_stop.scenario.has_value());
        CHECK(has_finding(unused_before_stop.findings, Severity::Warning, "scenario-dither-unused"));
    }

    //    (b) A pre-stop set DOES use the inputs dither (no scenario-dither-unused), AND the pre-stop
    //        inputs dither does NOT leak into a post-restart set near the range edge (no false scenario-dither-range).
    {
        const ScenarioRead used_before_stop = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 100 } } }\n"
            "steps:\n"
            "  - set: { Body.level: 50 }\n"
            "  - stop: Body\n"
            "  - start: Body\n"
            "  - set: { Body.level: 100 }\n",
            catalog());
        CHECK(used_before_stop.scenario.has_value());
        CHECK(!has_finding(used_before_stop.findings, Severity::Warning, "scenario-dither-unused"));
        CHECK(!has_finding(used_before_stop.findings, Severity::Warning, "scenario-dither-range"));
    }

    //    (c) A pre-stop set near the range edge does NOT leak into a post-restart dither step.
    {
        const ScenarioRead base_cleared = read_scenario(
            kHead +
                "  - set: { Body.level: 100 }\n"
                "  - stop: Body\n"
                "  - start: Body\n"
                "  - dither: { Body.level: { triangle: { amplitude: 2, period_ms: 100 } } }\n",
            catalog());
        CHECK(base_cleared.scenario.has_value());
        CHECK(!has_finding(base_cleared.findings, Severity::Warning, "scenario-dither-range"));
    }
}

TEST_CASE(scenario_engine_issue_step_rejects_start_and_stop)
{
    // Default ScenarioPort rejects sequential peer actions with scenario-peer.
    for (const std::string action : {"stop: Body", "start: Body"})
    {
        const Scenario s = read(kHead + "  - " + action + "\n");
        World w;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(run.steps.size(), std::size_t{1});
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-peer");
        CHECK(run.steps[0].message.find("does not support scenario peer actions") != std::string::npos);
    }

    // Non-serial fallback inside issue_step() still rejects any Start/Stop routed through a parallel group.
    for (const StepKind kind : {StepKind::Stop, StepKind::Start})
    {
        Scenario s = read(kHead +
                          "  - parallel:\n"
                          "      branches:\n"
                          "        - steps:\n"
                          "            - set: { Body.level: 5 }\n"
                          "        - steps:\n"
                          "            - set: { Door.level: 10 }\n");
        s.has_peer_actions = true;
        s.steps[0].kind = kind;
        s.steps[0].ecu = "Body";
        s.steps[0].writes.clear();
        World w;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-peer");
        CHECK(run.steps[0].message.find("sequential") != std::string::npos);
    }
}
