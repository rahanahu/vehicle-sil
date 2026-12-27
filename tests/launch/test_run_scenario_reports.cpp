// SPDX-License-Identifier: MIT
//
// Scenario provenance, timeline JSON, CAN evidence, and codec-loading report checks for
// vehicle_sil_launch. Pure unit tests: no process or SIL Kit runtime is started.

#include "run_report_fixture.hpp"

#include "vehicle_sil/launch/timeline_format.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::launch::test;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::lines;

TEST_CASE(step_provenance_surfaces_in_run_text_json_and_findings)
{
    // 1. Legacy unnamed single-file scenario keeps exact header and omits provenance keys in JSON.
    {
        RunOutcome o = passed_run();
        scenario::ScenarioRun sr;
        sr.file = "s.yaml";
        sr.status = scenario::ScenarioStatus::Passed;
        sr.over_at = SimTime{std::chrono::milliseconds(10)};
        scenario::ScenarioStepRun st;
        st.index = 1;
        st.line = 4;
        st.kind = scenario::StepKind::Set;
        st.text = "set Body.level = 1";
        st.status = scenario::StepStatus::Passed;
        st.start = SimTime{};
        st.at = SimTime{};
        st.end = SimTime{};
        sr.steps.push_back(st);
        o.scenario.result = sr;
        const RunReport rep = report_of(o);
        const std::string txt = format_run_text(rep);
        CHECK(txt.find("line  step") != std::string::npos);
        CHECK(txt.find("  name  ") == std::string::npos);
        const std::string j = format_run_json(rep);
        CHECK(j.find("\"file\": \"s.yaml\"") != std::string::npos);
        // Step object should omit file, name, call_stack.
        const auto stepsPos = j.find("\"steps\": [");
        CHECK(stepsPos != std::string::npos);
        const std::string stepsJson = j.substr(stepsPos);
        CHECK(stepsJson.find("\"file\":") == std::string::npos);
        CHECK(stepsJson.find("\"name\":") == std::string::npos);
        CHECK(stepsJson.find("\"call_stack\":") == std::string::npos);
    }

    // 2. Named step and cross-file template step with call_stack.
    {
        RunOutcome o = passed_run();
        scenario::ScenarioRun sr;
        sr.file = "scenarios/load.yaml";
        sr.status = scenario::ScenarioStatus::Failed;
        sr.over_at = SimTime{std::chrono::milliseconds(20)};
        scenario::ScenarioStepRun st1;
        st1.index = 1;
        st1.line = 5;
        st1.kind = scenario::StepKind::Set;
        st1.name = "power on";
        st1.text = "set Body.level = 1";
        st1.status = scenario::StepStatus::Passed;
        st1.start = SimTime{};
        st1.at = SimTime{};
        st1.end = SimTime{};
        scenario::ScenarioStepRun st2;
        st2.index = 2;
        st2.file = "scenarios/templates/init.yaml";
        st2.line = 8;
        st2.kind = scenario::StepKind::Expect;
        st2.name = "check comms";
        st2.text = "expect Body.level eq 2";
        st2.status = scenario::StepStatus::Failed;
        st2.start = SimTime{std::chrono::milliseconds(10)};
        st2.at = SimTime{std::chrono::milliseconds(10)};
        st2.code = "scenario-failed";
        st2.message = "it was 1";
        st2.call_stack.push_back(scenario::SourceFrame{
            "scenarios/load.yaml",
            14,
            "run init",
            {scenario::SourceParam{"timeout_ms", "50", false, config::ParamSource::TemplateCall},
             scenario::SourceParam{"mode", "auto", true, config::ParamSource::TemplateCall}},
        });
        sr.steps = {st1, st2};
        o.scenario.result = sr;

        const RunReport rep = report_of(o);
        const std::string txt = format_run_text(rep);
        CHECK(txt.find("where") != std::string::npos);
        CHECK(txt.find("name") != std::string::npos);
        CHECK(txt.find("scenarios/load.yaml:5") != std::string::npos);
        CHECK(txt.find("scenarios/templates/init.yaml:8") != std::string::npos);
        CHECK(txt.find("power on") != std::string::npos);
        CHECK(txt.find("check comms") != std::string::npos);

        // Finding uses template file, step name, and call_stack detail.
        CHECK(lines(rep.findings).find("E 8 scenario-failed: 'check comms' (expect Body.level eq 2): it was 1") != std::string::npos);
        CHECK(txt.find("error: scenarios/templates/init.yaml:8: 'check comms' (expect Body.level eq 2): it was 1 [scenario-failed]") !=
              std::string::npos);
        CHECK(txt.find("    called from: scenarios/load.yaml:14 (step 'run init', timeout_ms = 50, mode = \"auto\")") !=
              std::string::npos);
        const auto fIt = std::find_if(rep.findings.begin(), rep.findings.end(),
                                      [](const Finding& f) { return f.code == "scenario-failed"; });
        CHECK(fIt != rep.findings.end());
        CHECK(fIt->file == "scenarios/templates/init.yaml");
        CHECK(fIt->detail.find("called from: scenarios/load.yaml:14 (step 'run init', timeout_ms = 50, mode = \"auto\")") !=
              std::string::npos);

        // JSON emits file, name, call_stack with typed scalar params.
        const std::string j = format_run_json(rep);
        CHECK(j.find("\"file\": \"scenarios/templates/init.yaml\"") != std::string::npos);
        CHECK(j.find("\"name\": \"check comms\"") != std::string::npos);
        CHECK(j.find("\"call_stack\": [") != std::string::npos);
        CHECK(j.find("\"timeout_ms\": 50") != std::string::npos);
        CHECK(j.find("\"mode\": \"auto\"") != std::string::npos);
    }
}

TEST_CASE(incomplete_finding_attributes_unfinished_step_before_skipped_step)
{
    RunOutcome o = passed_run();
    o.end.simulation = SimulationEnd::ReachedStopAt;
    o.timing.sim_ms = 50;
    scenario::ScenarioRun sr;
    sr.file = "scenarios/load.yaml";
    sr.status = scenario::ScenarioStatus::Incomplete;

    scenario::ScenarioStepRun unfinished;
    unfinished.index = 1;
    unfinished.file = "scenarios/templates/wait.yaml";
    unfinished.line = 4;
    unfinished.kind = scenario::StepKind::WaitUntil;
    unfinished.name = "wait comms";
    unfinished.text = "wait_until Engine.engine.speed ge 100 (timeout 200 ms)";
    unfinished.status = scenario::StepStatus::Unfinished;
    unfinished.start = SimTime{};
    unfinished.call_stack.push_back(scenario::SourceFrame{
        "scenarios/load.yaml",
        12,
        "call wait",
        {scenario::SourceParam{"timeout_ms", "200", false, config::ParamSource::TemplateCall}},
    });

    scenario::ScenarioStepRun skipped;
    skipped.index = 2;
    skipped.file = "scenarios/load.yaml";
    skipped.line = 7;
    skipped.kind = scenario::StepKind::Set;
    skipped.name = "skipped future";
    skipped.text = "set Engine.absent = 1";
    skipped.status = scenario::StepStatus::Skipped;
    skipped.code = "scenario-skipped";
    skipped.message = "absent";

    sr.steps = {unfinished, skipped};
    o.scenario.result = sr;

    const RunReport rep = report_of(o);
    const auto fIt = std::find_if(rep.findings.begin(), rep.findings.end(),
                                  [](const Finding& f) { return f.code == "scenario-incomplete"; });
    CHECK(fIt != rep.findings.end());
    CHECK_EQ(fIt->line, std::size_t{4});
    CHECK(fIt->file == "scenarios/templates/wait.yaml");
    CHECK(fIt->message.find("and the step at scenarios/templates/wait.yaml:4 ('wait comms' (wait_until Engine.engine.speed ge 100 "
                            "(timeout 200 ms))) was not decided yet") != std::string::npos);
    CHECK(fIt->message.find("skipped future") == std::string::npos);
    CHECK(fIt->detail.find("called from: scenarios/load.yaml:12 (step 'call wait', timeout_ms = 200)") != std::string::npos);
}

TEST_CASE(real_template_expansion_surfaces_call_stack_in_check_and_run_outputs)
{
    const auto files = std::map<std::string, std::string>{
        {"templates/outer.yaml",
         "vehicle_sil_scenario_template: 2\n"
         "parameters:\n"
         "  target: { type: integer }\n"
         "steps:\n"
         "  - name: invoke inner\n"
         "    template: inner.yaml\n"
         "    params: { expected: \"${target}\" }\n"},
        {"templates/inner.yaml",
         "vehicle_sil_scenario_template: 2\n"
         "parameters:\n"
         "  expected: { type: integer }\n"
         "steps:\n"
         "  - name: check level\n"
         "    expect: { Body.level: \"${expected}\" }\n"},
    };
    scenario::ScenarioCatalog cat;
    scenario::CatalogParticipant p;
    p.name = "Body";
    p.step = 10ms;
    control::VariableInfo levelVar;
    levelVar.name = "level";
    levelVar.type = control::ValueType::Integer;
    levelVar.causality = control::Causality::Input;
    levelVar.min = 0.0;
    levelVar.max = 100.0;
    p.variables.push_back(std::move(levelVar));
    cat.push_back(p);

    scenario::ScenarioContext ctx;
    ctx.scenario_file = "scenarios/load.yaml";
    ctx.read_template = [&](const std::string& path, std::string& problem) -> std::optional<std::string> {
        if (const auto it = files.find(path); it != files.end())
        {
            return it->second;
        }
        problem = "does not exist";
        return std::nullopt;
    };
    const std::string yaml =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - name: set initial\n"
        "    set: { Body.level: 10 }\n"
        "  - name: call outer\n"
        "    template: templates/outer.yaml\n"
        "    params: { target: 99 }\n";
    const scenario::ScenarioRead read = scenario::read_scenario(yaml, cat, ctx);
    CHECK(read.scenario.has_value());

    RunOutcome o = passed_run();
    scenario::ScenarioRun sr;
    sr.file = "scenarios/load.yaml";
    sr.status = scenario::ScenarioStatus::Failed;
    sr.over_at = SimTime{std::chrono::milliseconds(10)};
    for (std::size_t i = 0; i < read.scenario->steps.size(); ++i)
    {
        const scenario::ScenarioStep& s = read.scenario->steps[i];
        scenario::ScenarioStepRun r;
        r.index = i + 1;
        r.file = s.file;
        r.line = s.line;
        r.kind = s.kind;
        r.name = s.name;
        r.text = s.text;
        r.call_stack = s.call_stack;
        if (i == 0)
        {
            r.status = scenario::StepStatus::Passed;
            r.start = SimTime{};
            r.at = SimTime{};
            r.end = SimTime{};
        }
        else
        {
            r.status = scenario::StepStatus::Failed;
            r.start = SimTime{};
            r.at = SimTime{};
            r.code = "scenario-failed";
            r.message = "Body.level was 10";
        }
        sr.steps.push_back(std::move(r));
    }
    o.scenario.result = sr;

    const RunReport rep = report_of(o);
    const std::string txt = format_run_text(rep);
    CHECK(txt.find("scenarios/templates/inner.yaml:5") != std::string::npos);
    CHECK(txt.find("[scenario-failed] (called from scenarios/templates/outer.yaml:5, scenarios/load.yaml:5)") != std::string::npos);
    CHECK(txt.find("    called from: scenarios/templates/outer.yaml:5 (step 'invoke inner', expected = 99)") != std::string::npos);
    CHECK(txt.find("    called from: scenarios/load.yaml:5 (step 'call outer', target = 99)") != std::string::npos);

    const std::string j = format_run_json(rep);
    CHECK(j.find("\"file\": \"scenarios/templates/inner.yaml\"") != std::string::npos);
    CHECK(j.find("\"call_stack\": [") != std::string::npos);
}

TEST_CASE(run_report_surfaces_case_and_params_in_text_json_and_fail_grid_detail)
{
    RunOutcome o = passed_run();
    scenario::ScenarioRun sr;
    sr.file = "scenarios/load.yaml";
    sr.name = "load";
    sr.case_name = "上限直前";
    sr.params = {config::ParamValue{"wait_timeout_ms", "400", false, config::ParamSource::CommandLine, 0, true},
                 config::ParamValue{"throttle", "95", false, config::ParamSource::Case, 12, false}};
    sr.status = scenario::ScenarioStatus::Failed;
    sr.code = "scenario-write";
    sr.message = "dither grid write failed";
    sr.failed_at = SimTime{std::chrono::milliseconds(50)};
    sr.over_at = SimTime{std::chrono::milliseconds(60)};
    o.scenario.result = sr;

    const RunReport rep = report_of(o);
    const std::string txt = format_run_text(rep);
    CHECK(txt.find("scenario scenarios/load.yaml (load, case 上限直前): FAILED") != std::string::npos);
    CHECK(txt.find("case: 上限直前") != std::string::npos);
    CHECK(txt.find("params: wait_timeout_ms = 400 (--param), throttle = 95 (the case's params)") != std::string::npos);

    const std::string j = format_run_json(rep);
    const std::size_t stepsPos = j.find("\"steps\": []");
    const std::size_t casePos = j.find("\"case\": \"上限直前\"");
    const std::size_t paramsPos = j.find("\"params\": [");
    CHECK(stepsPos != std::string::npos);
    CHECK(casePos != std::string::npos && casePos > stepsPos);
    CHECK(paramsPos != std::string::npos && paramsPos > casePos);
    CHECK(j.find("\"from\": \"case\"") != std::string::npos);
}

TEST_CASE(run_report_surfaces_post_pass_fail_grid_template_provenance)
{
    RunOutcome o = passed_run();
    scenario::ScenarioRun sr;
    sr.file = "scenarios/load.yaml";
    sr.name = "load";
    sr.case_name = "上限直前";
    sr.params = {config::ParamValue{"amp", "5", false, config::ParamSource::Case, 12, false}};
    sr.status = scenario::ScenarioStatus::Failed;
    sr.code = "scenario-write";
    sr.message = "the dither of Body.level (scenarios/templates/dither.yaml:9) wrote 102 at 50 ms";
    sr.failed_at = SimTime{std::chrono::milliseconds(50)};
    sr.failed_file = "scenarios/templates/dither.yaml";
    sr.failed_line = 9;
    sr.failed_name = "inject overload";
    sr.failed_call_stack = {scenario::SourceFrame{"scenarios/load.yaml", 20, "call dither",
                                                  {scenario::SourceParam{"amp", "5", false, config::ParamSource::TemplateCall}}}};
    sr.over_at = SimTime{std::chrono::milliseconds(60)};
    o.scenario.result = sr;

    const RunReport rep = report_of(o);
    CHECK_EQ(rep.findings.size(), std::size_t{1});
    if (rep.findings.size() == 1)
    {
        CHECK(rep.findings[0].file == "scenarios/templates/dither.yaml");
        CHECK_EQ(rep.findings[0].line, std::size_t{9});
        CHECK(rep.findings[0].message.find("'inject overload': the dither of Body.level") == 0);
        CHECK(rep.findings[0].detail.find("called from: scenarios/load.yaml:20 (step 'call dither', amp = 5)") != std::string::npos);
        CHECK(rep.findings[0].detail.find("case: 上限直前") != std::string::npos);
        CHECK(rep.findings[0].detail.find("params: amp = 5 (the case's params)") != std::string::npos);
    }

    const std::string txt = format_run_text(rep);
    CHECK(txt.find("scenarios/templates/dither.yaml:9: 'inject overload':") != std::string::npos);
    CHECK(txt.find("called from: scenarios/load.yaml:20 (step 'call dither', amp = 5)") != std::string::npos);

    const std::string j = format_run_json(rep);
    CHECK(j.find("\"file\": \"scenarios/templates/dither.yaml\"") != std::string::npos);
    CHECK(j.find("\"line\": 9") != std::string::npos);
    CHECK(j.find("called from: scenarios/load.yaml:20") != std::string::npos);
    CHECK(j.find("\"call_stack\": [") != std::string::npos);
}

TEST_CASE(run_report_preserves_distinct_failed_line_and_paren_filename_call_stack)
{
    RunOutcome o = passed_run();
    scenario::ScenarioRun sr;
    sr.file = "scenarios/test (cold).yaml";
    sr.name = "cold check";
    sr.status = scenario::ScenarioStatus::Failed;
    sr.over_at = SimTime{std::chrono::milliseconds(20)};

    scenario::ScenarioStepRun st;
    st.index = 2;
    st.file = "scenarios/templates/inner.yaml";
    st.line = 5;
    st.failed_line = 9;
    st.kind = scenario::StepKind::Expect;
    st.name = "check pair";
    st.text = "expect Body.level eq 5; Body.body.speed ge 999";
    st.status = scenario::StepStatus::Failed;
    st.start = SimTime{std::chrono::milliseconds(20)};
    st.at = SimTime{std::chrono::milliseconds(20)};
    st.code = "scenario-failed";
    st.message = "Body.body.speed ge 999 (line 9), but it was 0 (its sample of 20 ms)";
    st.call_stack = {
        scenario::SourceFrame{"scenarios/test (cold).yaml", 4, "call outer",
                              {scenario::SourceParam{"target", "999", false, config::ParamSource::TemplateCall}}},
        scenario::SourceFrame{"scenarios/templates/outer (stage 1).yaml", 5, "call inner",
                              {scenario::SourceParam{"min_speed", "999", false, config::ParamSource::TemplateCall}}},
    };
    sr.steps.push_back(st);
    o.scenario.result = sr;

    const RunReport rep = report_of(o);
    CHECK_EQ(rep.findings.size(), std::size_t{1});
    if (rep.findings.size() == 1)
    {
        CHECK(rep.findings[0].file == "scenarios/templates/inner.yaml");
        CHECK_EQ(rep.findings[0].line, std::size_t{9});
        CHECK_EQ(rep.findings[0].call_stack.size(), std::size_t{2});
        CHECK(rep.findings[0].call_stack[0].file == "scenarios/test (cold).yaml");
        CHECK(rep.findings[0].call_stack[1].file == "scenarios/templates/outer (stage 1).yaml");
    }

    const std::string txt = format_run_text(rep);
    // Step table shows failing clause line 9, and finding line preserves untruncated " (" filenames.
    CHECK(txt.find("scenarios/templates/inner.yaml:9") != std::string::npos);
    CHECK(txt.find("(called from scenarios/templates/outer (stage 1).yaml:5, scenarios/test (cold).yaml:4)") !=
          std::string::npos);

    const std::string j = format_run_json(rep);
    // Step JSON preserves BOTH step line (5) and distinct failed_line (9) plus structured call_stack.
    CHECK(j.find("\"line\": 5,\n        \"failed_line\": 9,") != std::string::npos);
    // Finding JSON also carries structured call_stack with untruncated parenthetical filenames.
    CHECK(j.find("\"file\": \"scenarios/test (cold).yaml\"") != std::string::npos);
    CHECK(j.find("\"file\": \"scenarios/templates/outer (stage 1).yaml\"") != std::string::npos);
}

TEST_CASE(run_json_v3_unifies_top_level_timeline_and_omits_scenario_inputs_lines_and_timeline)
{
    // With scenario and timeline: top-level timeline string, scenario omits timeline/inputs/lines.
    RunOutcome withScenario = passed_run();
    scenario::ScenarioRun sr;
    sr.file = "s.yaml";
    sr.name = "demo";
    sr.status = scenario::ScenarioStatus::Passed;
    sr.over_at = SimTime{std::chrono::milliseconds(50)};
    sr.has_dither = true;
    scenario::ScenarioLineText lineText;
    lineText.variable = "Engine.throttle";
    lineText.kind = "dither";
    lineText.line = 3;
    lineText.time_source = scenario::ScenarioLineText::TimeSource::FirstWrite;
    lineText.text = "dither";
    sr.inputs.push_back(lineText);
    sr.lines = sr.inputs;
    withScenario.scenario.result = sr;
    withScenario.scenario.timeline = "out/demo.timeline.json";

    const std::string withTl = format_run_json(report_of(withScenario));
    const auto scenPos = withTl.rfind("\n  \"scenario\": {");
    CHECK(scenPos != std::string::npos);
    const std::string tail = withTl.substr(scenPos);
    CHECK(tail.find("\"inputs\"") == std::string::npos);
    CHECK(tail.find("\"lines\"") == std::string::npos);
    CHECK(tail.find("\n    \"timeline\"") == std::string::npos);
    CHECK(tail.ends_with("  },\n  \"timeline\": \"out/demo.timeline.json\"\n}\n"));

    // With scenario and no timeline: top-level timeline is null.
    withScenario.scenario.timeline.clear();
    const std::string scenNoTl = format_run_json(report_of(withScenario));
    CHECK(scenNoTl.ends_with("  },\n  \"timeline\": null\n}\n"));
    CHECK(scenNoTl.substr(scenNoTl.rfind("\n  \"scenario\": {")).find("\n    \"timeline\"") == std::string::npos);

    // Manual run with timeline: top-level timeline string, no scenario.
    RunOutcome manual = passed_run();
    manual.scenario.timeline = "out/manual.timeline.json";
    const std::string manualWithTl = format_run_json(report_of(manual));
    CHECK(manualWithTl.find("\n  \"scenario\":") == std::string::npos);
    CHECK(manualWithTl.ends_with("  },\n  \"timeline\": \"out/manual.timeline.json\"\n}\n"));

    // Manual run without timeline: top-level timeline is null.
    manual.scenario.timeline.clear();
    const std::string manualNoTl = format_run_json(report_of(manual));
    CHECK(manualNoTl.ends_with("  },\n  \"timeline\": null\n}\n"));
}

TEST_CASE(run_json_emits_structured_step_failure_only_on_failed_steps_and_end_detail_only_on_abnormal_end)
{
    // 1. Failed scenario step emits self-contained "failure" (conditions + writes); passed/not_run omit it.
    RunOutcome o = passed_run();
    scenario::ScenarioRun sr;
    sr.file = "scenarios/diag.yaml";
    sr.name = "diag";
    sr.status = scenario::ScenarioStatus::Failed;
    sr.over_at = SimTime{std::chrono::milliseconds(210)};

    scenario::ScenarioStepRun passedStep;
    passedStep.index = 1;
    passedStep.line = 4;
    passedStep.kind = scenario::StepKind::Set;
    passedStep.text = "set Engine.engine.throttle = 50";
    passedStep.status = scenario::StepStatus::Passed;
    passedStep.start = SimTime{std::chrono::milliseconds(0)};
    passedStep.at = SimTime{std::chrono::milliseconds(0)};
    passedStep.end = SimTime{std::chrono::milliseconds(0)};

    scenario::ScenarioStepRun failedCond;
    failedCond.index = 2;
    failedCond.line = 6;
    failedCond.kind = scenario::StepKind::Expect;
    failedCond.text = "expect Engine.engine.speed near Dashboard.dashboard.engine_speed (tol 5)";
    failedCond.status = scenario::StepStatus::Failed;
    failedCond.start = SimTime{std::chrono::milliseconds(0)};
    failedCond.at = SimTime{std::chrono::milliseconds(200)};
    failedCond.code = "scenario-failed";
    failedCond.message = "mismatch";
    scenario::StepFailure condFail;
    scenario::StepFailedCondition fc;
    fc.variable = "Engine.engine.speed";
    fc.expected.push_back(scenario::StepExpectedComparison{scenario::Compare::Near, std::nullopt, "Dashboard.dashboard.engine_speed", 5.0});
    fc.actual = 1050.0;
    fc.sample = SimTime{std::chrono::milliseconds(200)};
    fc.compared.push_back(scenario::StepComparedValue{"Dashboard.dashboard.engine_speed", 900.0, SimTime{std::chrono::milliseconds(200)}});
    condFail.conditions.push_back(std::move(fc));
    failedCond.failure = std::move(condFail);

    scenario::ScenarioStepRun failedWrite;
    failedWrite.index = 3;
    failedWrite.line = 8;
    failedWrite.kind = scenario::StepKind::Set;
    failedWrite.text = "set Body.mode = 2, Body.level = 13";
    failedWrite.status = scenario::StepStatus::Failed;
    failedWrite.start = SimTime{std::chrono::milliseconds(210)};
    failedWrite.at = SimTime{std::chrono::milliseconds(210)};
    failedWrite.code = "scenario-write";
    failedWrite.message = "rejected";
    scenario::StepFailure writeFail;
    writeFail.writes.push_back(scenario::StepFailedWrite{"Body.mode", SimTime{std::chrono::milliseconds(210)}, std::int64_t{2}, true, ""});
    writeFail.writes.push_back(scenario::StepFailedWrite{"Body.level", SimTime{std::chrono::milliseconds(210)}, std::int64_t{13}, false, "out of range"});
    failedWrite.failure = std::move(writeFail);

    scenario::ScenarioStepRun notRunStep;
    notRunStep.index = 4;
    notRunStep.line = 10;
    notRunStep.kind = scenario::StepKind::Expect;
    notRunStep.text = "expect Body.level eq 13";
    notRunStep.status = scenario::StepStatus::NotRun;

    sr.steps = {passedStep, failedCond, failedWrite, notRunStep};
    o.scenario.result = sr;

    const std::string j = format_run_json(report_of(o));
    // Passed step (before index 2) and not_run step (after index 4) have no "failure".
    const auto idx1 = j.find("\"index\": 1,");
    const auto idx2 = j.find("\"index\": 2,");
    const auto idx3 = j.find("\"index\": 3,");
    const auto idx4 = j.find("\"index\": 4,");
    CHECK(idx1 != std::string::npos && idx2 != std::string::npos && idx3 != std::string::npos && idx4 != std::string::npos);
    CHECK(j.substr(idx1, idx2 - idx1).find("\"failure\"") == std::string::npos);
    CHECK(j.substr(idx4).find("\"failure\"") == std::string::npos);

    const std::string step2 = j.substr(idx2, idx3 - idx2);
    CHECK(step2.find("\"failure\": {\n") != std::string::npos);
    CHECK(step2.find("\"variable\": \"Engine.engine.speed\",") != std::string::npos);
    CHECK(step2.find("\"op\": \"near\",") != std::string::npos);
    CHECK(step2.find("\"variable\": \"Dashboard.dashboard.engine_speed\",") != std::string::npos);
    CHECK(step2.find("\"tolerance\": 5") != std::string::npos);
    CHECK(step2.find("\"actual\": 1050,") != std::string::npos);
    CHECK(step2.find("\"sample_ms\": 200,") != std::string::npos);
    CHECK(step2.find("\"compared\": [") != std::string::npos);
    CHECK(step2.find("\"writes\": []") != std::string::npos);

    const std::string step3 = j.substr(idx3, idx4 - idx3);
    CHECK(step3.find("\"failure\": {\n") != std::string::npos);
    CHECK(step3.find("\"code\": \"scenario-write\",") != std::string::npos);
    CHECK(step3.find("\"variable\": \"Body.mode\",") != std::string::npos);
    CHECK(step3.find("\"applied\": true,") != std::string::npos);
    CHECK(step3.find("\"reason\": null") != std::string::npos);
    CHECK(step3.find("\"variable\": \"Body.level\",") != std::string::npos);
    CHECK(step3.find("\"applied\": false,") != std::string::npos);
    CHECK(step3.find("\"reason\": \"out of range\"") != std::string::npos);

    // Normal scenario failure (no abnormal OutcomeEnd) omits top-level end_detail.
    CHECK(j.find("\"end_detail\"") == std::string::npos);

    // 2. Passing run with --timeout-ms configured (not timed out) also omits end_detail.
    RunOutcome passingWithTimeout = passed_run();
    passingWithTimeout.end.timeout_ms = 5000;
    CHECK(format_run_json(report_of(passingWithTimeout)).find("\"end_detail\"") == std::string::npos);

    // 3. Aborted by participant failure emits end_detail (and timeout_ms stays null even if --timeout-ms was configured).
    RunOutcome crashed = passed_run();
    crashed.end.simulation = SimulationEnd::Aborted;
    crashed.end.failed_participant = "Engine";
    crashed.end.failure_reason = "left the simulation (state Error)";
    crashed.end.timeout_ms = 15000;
    crashed.participants[0] = exited(participant("Engine", 5), 1);
    const std::string crashedJson = format_run_json(report_of(crashed));
    CHECK(crashedJson.find(
              "  \"end_detail\": {\n"
              "    \"failed_participant\": \"Engine\",\n"
              "    \"failure_reason\": \"left the simulation (state Error)\",\n"
              "    \"timed_out\": false,\n"
              "    \"timeout_ms\": null\n"
              "  }\n") != std::string::npos);

    // 4. Aborted by wall-clock timeout emits end_detail with timed_out and timeout_ms.
    RunOutcome timedOut = passed_run();
    timedOut.end.simulation = SimulationEnd::Aborted;
    timedOut.end.timed_out = true;
    timedOut.end.timeout_ms = 3000;
    const std::string timedOutJson = format_run_json(report_of(timedOut));
    CHECK(timedOutJson.find(
              "  \"end_detail\": {\n"
              "    \"failed_participant\": null,\n"
              "    \"failure_reason\": null,\n"
              "    \"timed_out\": true,\n"
              "    \"timeout_ms\": 3000\n"
              "  }\n") != std::string::npos);
}

TEST_CASE(run_and_timeline_format_can_evidence_on_pass_and_fail)
{
    RunOutcome o = passed_run();
    scenario::ScenarioRun sr;
    sr.file = "can.yaml";
    sr.name = "can evidence formatting";
    sr.status = scenario::ScenarioStatus::Failed;
    sr.over_at = SimTime{std::chrono::milliseconds(60)};
    sr.failed_at = SimTime{std::chrono::milliseconds(60)};

    scenario::ScenarioStepRun passedCan;
    passedCan.index = 1;
    passedCan.line = 5;
    passedCan.kind = scenario::StepKind::ExpectCan;
    passedCan.text = "expect_can CAN1 j1939 SpeedResp [any]: Speed near 3469 ± 5 (within 50 ms)";
    passedCan.status = scenario::StepStatus::Passed;
    passedCan.start = SimTime{std::chrono::milliseconds(10)};
    passedCan.at = SimTime{std::chrono::milliseconds(40)};
    passedCan.end = SimTime{std::chrono::milliseconds(50)};
    scenario::CanEvidence passEv;
    passEv.network = "CAN1";
    passEv.kind = can_codec::MatchKind::J1939;
    passEv.message = "SpeedResp";
    passEv.pgn = 0xFF10;
    passEv.sa = 0x10;
    passEv.at = SimTime{std::chrono::milliseconds(35)};
    passEv.started_at = SimTime{std::chrono::milliseconds(20)};
    passEv.ack_at = SimTime{std::chrono::milliseconds(40)};
    passEv.observable_at = SimTime{std::chrono::milliseconds(40)};
    passEv.seq = 12;
    passEv.last_seq = 15;
    passEv.matched_count = 2;
    passEv.signals.push_back(scenario::CanSignalEvidence{"Speed", "near 3469 ± 5", "3469 rpm", "valid", true});
    passedCan.can_evidence = passEv;

    scenario::ScenarioStepRun failedCan;
    failedCan.index = 2;
    failedCan.line = 12;
    failedCan.kind = scenario::StepKind::ExpectCan;
    failedCan.text = "expect_can CAN1 raw RawStd11 [first]: Counter eq 42 (within 10 ms)";
    failedCan.status = scenario::StepStatus::Failed;
    failedCan.start = SimTime{std::chrono::milliseconds(50)};
    failedCan.at = SimTime{std::chrono::milliseconds(60)};
    failedCan.code = "scenario-failed";
    failedCan.message = "first matching CAN1 raw 'RawStd11' at 60 ms did not match";
    scenario::CanEvidence failEv;
    failEv.network = "CAN1";
    failEv.kind = can_codec::MatchKind::Raw;
    failEv.message = "RawStd11";
    failEv.can_id = 0x123;
    failEv.extended = false;
    failEv.at = SimTime{std::chrono::milliseconds(60)};
    failEv.observable_at = SimTime{std::chrono::milliseconds(60)};
    failEv.seq = 99;
    failEv.matched_count = 1;
    failEv.signals.push_back(scenario::CanSignalEvidence{"Counter", "eq 42", "7", "valid", false});
    failedCan.can_evidence = failEv;

    sr.steps = {passedCan, failedCan};
    o.scenario.result = sr;

    const std::string text = format_run_text(report_of(o));
    CHECK(text.find("line 5 can evidence: CAN1 j1939 SpeedResp (PGN 0xFF10, SA 0x10) at 35 ms (started 20 ms) (ack 40 ms) first_seq=12 [matched=2]: Speed=3469 rpm (ok)") != std::string::npos);
    CHECK(text.find("line 12 can evidence: CAN1 raw RawStd11 (ID 0x123 std) at 60 ms seq=99 [matched=1]: Counter=7 (expected eq 42)") != std::string::npos);

    const std::string json = format_run_json(report_of(o));
    CHECK(json.find("\"can_evidence\": {") != std::string::npos);
    CHECK(json.find("\"first_seq\": 12,") != std::string::npos);
    CHECK(json.find("\"last_seq\": 15,") != std::string::npos);
    CHECK(json.find("\"started_at_ms\": 20,") != std::string::npos);
    CHECK(json.find("\"ack_at_ms\": 40,") != std::string::npos);
    CHECK(json.find("\"seq\": 99,") != std::string::npos);
    CHECK(json.find("\"matched_count\": 2,") != std::string::npos);
    CHECK(json.find("\"matched\": true") != std::string::npos);
    CHECK(json.find("\"matched\": false") != std::string::npos);

    // Timeline JSON also carries additive `can_evidence` on steps.
    scenario::Scenario sc;
    sc.steps.resize(2);
    sc.steps[0].kind = scenario::StepKind::ExpectCan;
    sc.steps[1].kind = scenario::StepKind::ExpectCan;
    TimelineInput tlIn;
    tlIn.file = "sim.yaml";
    tlIn.time_step_ms = 10;
    tlIn.scenario = &sc;
    tlIn.run = &sr;
    const std::string tlJson = format_timeline_json(tlIn);
    CHECK(tlJson.find("\"can_evidence\": {") != std::string::npos);
    CHECK(tlJson.find("\"first_seq\": 12,") != std::string::npos);
    CHECK(tlJson.find("\"seq\": 99,") != std::string::npos);
    CHECK(tlJson.find("\"matched_count\": 2,") != std::string::npos);
}

TEST_CASE(check_file_loads_simulation_network_codecs_for_scenario_expect_can)
{
    namespace fs = std::filesystem;
    const fs::path dir = fs::temp_directory_path() / "vehicle_sil_test_check_can_codecs";
    std::error_code ec;
    fs::remove_all(dir, ec);
    fs::create_directories(dir / "codecs", ec);
    fs::create_directories(dir / "scenarios", ec);
    const auto cleanup = [&]() { fs::remove_all(dir, ec); };
    try
    {
        {
            std::ofstream f(dir / "codecs/bus.yaml");
            f << "vehicle_sil_codec: 1\n"
                 "indicators: j1939\n"
                 "messages:\n"
                 "  - name: SpeedResp\n"
                 "    pgn: 0xFF10\n"
                 "    length: 8\n"
                 "    signals:\n"
                 "      - name: Speed\n"
                 "        start_bit: 0\n"
                 "        length: 16\n"
                 "        unit: rpm\n";
        }
        {
            std::ofstream f(dir / "simulation.yaml");
            f << "vehicle_sil_simulation: 3\n"
                 "networks:\n"
                 "  - name: CAN1\n"
                 "    kind: can\n"
                 "    codecs:\n"
                 "      - codecs/bus.yaml\n"
                 "participants:\n"
                 "  - name: Logger\n"
                 "    command: [logger]\n"
                 "    describe: false\n";
        }
        {
            std::ofstream f(dir / "scenarios/check_speed.yaml");
            f << "vehicle_sil_scenario: 2\n"
                 "steps:\n"
                 "  - at_ms: 0\n"
                 "    within_ms: 50\n"
                 "    expect_can:\n"
                 "      network: CAN1\n"
                 "      j1939: { message: SpeedResp }\n"
                 "      match: any\n"
                 "      expect:\n"
                 "        Speed: { near: 3469, tolerance: 5 }\n";
        }
        RunRequest req;
        req.host.config = (dir / "simulation.yaml").string();
        req.intent.scenario = (dir / "scenarios/check_speed.yaml").string();
        CheckOptions opts;
        opts.file_only = false;
        const Checked checked = check_file(req, opts);
        CHECK(checked.scenario.has_value());
        CHECK(checked.scenario->scenario.has_value());
        CHECK(checked.scenario->scenario->uses_can_assertions());
        CHECK(checked.scenario->scenario->uses_can_j1939("CAN1"));
        CHECK(checked.scenario->scenario->codecs != nullptr);

        // check_file WITHOUT --scenario must still validate missing, broken, and Q8-conflicting
        // networks[].codecs with accurate configuration-directory wording and no duplicated filename.
        {
            std::ofstream f(dir / "codecs/broken.yaml");
            f << "not_a_codec: 123\n";
        }
        {
            std::ofstream f(dir / "codecs/dup1.yaml");
            f << "vehicle_sil_codec: 1\n"
                 "messages:\n"
                 "  - name: DupMsg\n"
                 "    pgn: 0xFF40\n"
                 "    length: 8\n"
                 "    signals:\n"
                 "      - { name: A, start_bit: 0, length: 8 }\n";
        }
        {
            std::ofstream f(dir / "codecs/dup2.yaml");
            f << "vehicle_sil_codec: 1\n"
                 "messages:\n"
                 "  - name: DupMsgOther\n"
                 "    pgn: 0xFF40\n"
                 "    length: 8\n"
                 "    signals:\n"
                 "      - { name: B, start_bit: 0, length: 8 }\n";
        }
        {
            std::ofstream f(dir / "sim_bad_codecs.yaml");
            f << "vehicle_sil_simulation: 3\n"
                 "networks:\n"
                 "  - name: CAN1\n"
                 "    kind: can\n"
                 "    codecs:\n"
                 "      - codecs/missing.yaml\n"
                 "      - codecs/broken.yaml\n"
                 "      - codecs/dup1.yaml\n"
                 "      - codecs/dup2.yaml\n"
                 "participants:\n"
                 "  - name: Logger\n"
                 "    command: [logger]\n"
                 "    describe: false\n";
        }
        RunRequest noScenReq;
        noScenReq.host.config = (dir / "sim_bad_codecs.yaml").string();
        const Checked badChecked = check_file(noScenReq, opts);
        CHECK(badChecked.errors() > 0);
        bool sawMissing = false;
        bool sawBroken = false;
        bool sawConflict = false;
        for (const config::Finding& f : badChecked.findings)
        {
            if (f.code == "scenario-codec-file")
            {
                sawMissing = true;
                CHECK(f.message.find("the configuration file's directory") != std::string::npos);
                CHECK(f.message.find("scenario file's directory") == std::string::npos);
                // Filename must not be duplicated ("codec 'codecs/missing.yaml': codecs/missing.yaml").
                CHECK(f.message.find("codec 'codecs/missing.yaml' does not exist") != std::string::npos);
            }
            if (f.code == "scenario-codec")
            {
                sawBroken = true;
                CHECK(f.file == "codecs/broken.yaml");
                CHECK_EQ(f.line, std::size_t{1});
                CHECK(f.message.find("codecs/broken.yaml:") != std::string::npos);
                CHECK(f.message.find("codec 'codecs/broken.yaml': codecs/broken.yaml") == std::string::npos);
            }
            if (f.code == "scenario-codec-conflict")
            {
                sawConflict = true;
            }
        }
        CHECK(sawMissing);
        CHECK(sawBroken);
        CHECK(sawConflict);

        // Variants + early scenario exits (`only:` not_for_variant, unselected `cases:`, missing
        // `--param`) and `file_only` must ALL validate `networks[].codecs` (never bypass them).
        {
            std::ofstream f(dir / "sim_variants_bad_codecs.yaml");
            f << "vehicle_sil_simulation: 3\n"
                 "variants:\n"
                 "  fast: {}\n"
                 "  full: {}\n"
                 "networks:\n"
                 "  - name: CAN1\n"
                 "    kind: can\n"
                 "    codecs:\n"
                 "      - codecs/missing.yaml\n"
                 "      - codecs/broken.yaml\n"
                 "      - codecs/dup1.yaml\n"
                 "      - codecs/dup2.yaml\n"
                 "participants:\n"
                 "  - name: Logger\n"
                 "    command: [logger]\n"
                 "    describe: false\n";
        }
        {
            std::ofstream f(dir / "scenarios/only_full.yaml");
            f << "vehicle_sil_scenario: 2\n"
                 "only: [full]\n"
                 "steps:\n"
                 "  - at_ms: 0\n"
                 "    within_ms: 50\n"
                 "    expect_can:\n"
                 "      network: CAN1\n"
                 "      j1939: { pgn: 0xFF10 }\n"
                 "      match: first\n";
        }
        {
            std::ofstream f(dir / "scenarios/multicase.yaml");
            f << "vehicle_sil_scenario: 2\n"
                 "cases:\n"
                 "  c1:\n"
                 "    params: { target: 1 }\n"
                 "  c2:\n"
                 "    params: { target: 2 }\n"
                 "steps:\n"
                 "  - at_ms: 0\n"
                 "    within_ms: 50\n"
                 "    expect_can:\n"
                 "      network: CAN1\n"
                 "      j1939: { pgn: 0xFF10 }\n"
                 "      match: first\n";
        }
        {
            std::ofstream f(dir / "scenarios/req_param.yaml");
            f << "vehicle_sil_scenario: 2\n"
                 "steps:\n"
                 "  - at_ms: 0\n"
                 "    within_ms: \"${must_give}\"\n"
                 "    expect_can:\n"
                 "      network: CAN1\n"
                 "      j1939: { pgn: 0xFF10 }\n"
                 "      match: first\n";
        }
        {
            std::ofstream f(dir / "scenarios/plain_can.yaml");
            f << "vehicle_sil_scenario: 2\n"
                 "steps:\n"
                 "  - at_ms: 0\n"
                 "    within_ms: 50\n"
                 "    expect_can:\n"
                 "      network: CAN1\n"
                 "      j1939: { pgn: 0xFF10 }\n"
                 "      match: first\n";
        }

        const auto count_code = [](const Checked& c, std::string_view code) {
            std::size_t n = 0;
            for (const config::Finding& f : c.findings)
            {
                if (f.code == code)
                {
                    ++n;
                }
            }
            return n;
        };
        const auto check_all_three_once = [&](const Checked& c) {
            CHECK_EQ(count_code(c, "scenario-codec-file"), std::size_t{1});
            CHECK_EQ(count_code(c, "scenario-codec"), std::size_t{1});
            CHECK_EQ(count_code(c, "scenario-codec-conflict"), std::size_t{1});
        };

        // 1. file_only = true with variant
        {
            RunRequest r;
            r.host.config = (dir / "sim_variants_bad_codecs.yaml").string();
            r.intent.variant = "fast";
            CheckOptions fo;
            fo.file_only = true;
            const Checked c = check_file(r, fo);
            check_all_three_once(c);
        }
        // 2. --scenario only_full.yaml (not_for_variant)
        {
            RunRequest r;
            r.host.config = (dir / "sim_variants_bad_codecs.yaml").string();
            r.intent.variant = "fast";
            r.intent.scenario = (dir / "scenarios/only_full.yaml").string();
            const Checked c = check_file(r, opts);
            CHECK(c.scenario.has_value() && c.scenario->not_for_variant);
            CHECK_EQ(count_code(c, "scenario-variant"), std::size_t{1});
            check_all_three_once(c);
        }
        // 3. --scenario multicase.yaml (unselected case -> usage + preserved config findings)
        {
            RunRequest r;
            r.host.config = (dir / "sim_variants_bad_codecs.yaml").string();
            r.intent.variant = "fast";
            r.intent.scenario = (dir / "scenarios/multicase.yaml").string();
            const Checked c = check_file(r, opts);
            CHECK(c.usage);
            CHECK(c.scenario.has_value());
            CHECK_EQ(count_code(c, "usage"), std::size_t{1});
            check_all_three_once(c);
        }
        // 4. --scenario req_param.yaml (missing required param)
        {
            RunRequest r;
            r.host.config = (dir / "sim_variants_bad_codecs.yaml").string();
            r.intent.variant = "fast";
            r.intent.scenario = (dir / "scenarios/req_param.yaml").string();
            const Checked c = check_file(r, opts);
            CHECK_EQ(count_code(c, "scenario-param"), std::size_t{1});
            check_all_three_once(c);
        }
        // 5. Normal scenario (load_codecs runs -> must NOT duplicate network codec findings)
        {
            RunRequest r;
            r.host.config = (dir / "sim_variants_bad_codecs.yaml").string();
            r.intent.variant = "fast";
            r.intent.scenario = (dir / "scenarios/plain_can.yaml").string();
            const Checked c = check_file(r, opts);
            check_all_three_once(c);
        }
    }
    catch (...)
    {
        cleanup();
        throw;
    }
    cleanup();
}

TEST_CASE(run_json_and_result_event_emit_timeline_content_only_on_clean_write)
{
    const std::string fake_sha(64, 'a');

    // 1. No run (e.g. check_failed): timeline is null and timeline_content is omitted.
    {
        RunReport check_failed;
        check_failed.check.file = "sim.yaml";
        check_failed.check.findings.push_back(Finding{Severity::Error, "missing", "bad", 1, "sim.yaml", ""});
        check_failed.timeline_content = TimelineContent{42, fake_sha};

        const std::string j = format_run_json(check_failed);
        CHECK(j.find("  \"timeline\": null\n") != std::string::npos);
        CHECK(j.find("\"timeline_content\"") == std::string::npos);

        const std::string ev = format_result_event(check_failed, true);
        CHECK(ev.find("\"timeline\":null") != std::string::npos);
        CHECK(ev.find("\"timeline_content\"") == std::string::npos);
    }

    // 2. Run without timeline path: timeline is null and timeline_content is omitted even if populated.
    {
        RunReport r = report_of(passed_run());
        r.timeline_content = TimelineContent{42, fake_sha};

        const std::string j = format_run_json(r);
        CHECK(j.find("  \"timeline\": null\n") != std::string::npos);
        CHECK(j.find("\"timeline_content\"") == std::string::npos);

        const std::string ev = format_result_event(r, false);
        CHECK(ev.find("\"timeline\":null") != std::string::npos);
        CHECK(ev.find("\"timeline_content\"") == std::string::npos);
    }

    // 3. Timeline path set, but timeline_content unset or sha256 empty: omitted.
    {
        RunOutcome o = passed_run();
        o.scenario.timeline = "out/unset.timeline.json";
        RunReport unset = report_of(o);
        CHECK(format_run_json(unset).find("\"timeline_content\"") == std::string::npos);
        CHECK(format_result_event(unset, false).find("\"timeline_content\"") == std::string::npos);

        RunReport empty_sha = report_of(o);
        empty_sha.timeline_content = TimelineContent{123, ""};
        CHECK(format_run_json(empty_sha).find("\"timeline_content\"") == std::string::npos);
        CHECK(format_result_event(empty_sha, false).find("\"timeline_content\"") == std::string::npos);
    }

    // 4. Partial/sidecar write failure (timeline_error non-empty): timeline_content MUST be omitted
    //    even if timeline_content was populated on the report.
    {
        RunOutcome o = passed_run();
        o.scenario.timeline = "out/partial.timeline.json";
        o.scenario.timeline_error = "writing CAN log failed";
        RunReport failed_write = report_of(o);
        failed_write.timeline_content = TimelineContent{456, fake_sha};

        const std::string j = format_run_json(failed_write);
        CHECK(j.find("  \"timeline\": \"out/partial.timeline.json\"\n") != std::string::npos);
        CHECK(j.find("\"timeline_content\"") == std::string::npos);

        const std::string ev = format_result_event(failed_write, false);
        CHECK(ev.find("\"timeline\":\"out/partial.timeline.json\"") != std::string::npos);
        CHECK(ev.find("\"timeline_content\"") == std::string::npos);
    }

    // 5. Clean scenario timeline write: timeline_content emitted immediately after "timeline",
    //    and before "end_detail" when present.
    {
        RunOutcome o = passed_run();
        scenario::ScenarioRun sr;
        sr.file = "s.yaml";
        sr.name = "demo";
        sr.status = scenario::ScenarioStatus::Passed;
        sr.over_at = SimTime{std::chrono::milliseconds(50)};
        o.scenario.result = sr;
        o.scenario.timeline = "out/scen.timeline.json";
        o.end.timed_out = true;
        o.end.timeout_ms = 500;
        RunReport r = report_of(o);
        r.timeline_content = TimelineContent{1234, fake_sha};

        const std::string j = format_run_json(r);
        CHECK(j.find("  \"timeline\": \"out/scen.timeline.json\",\n"
                     "  \"timeline_content\": {\n"
                     "    \"bytes\": 1234,\n"
                     "    \"sha256\": \"" +
                     fake_sha +
                     "\"\n"
                     "  },\n"
                     "  \"end_detail\": {") != std::string::npos);

        const std::string ev = format_result_event(r, false);
        CHECK(ev.find("\"timeline\":\"out/scen.timeline.json\","
                      "\"timeline_content\":{\"bytes\":1234,\"sha256\":\"" +
                      fake_sha +
                      "\"},"
                      "\"end_detail\":{") != std::string::npos);
    }

    // 6. Clean manual timeline write (no scenario): timeline_content emitted immediately after "timeline".
    {
        RunOutcome o = passed_run();
        o.scenario.timeline = "out/manual.timeline.json";
        RunReport r = report_of(o);
        r.timeline_content = TimelineContent{987, fake_sha};

        const std::string j = format_run_json(r);
        CHECK(j.find("\n  \"scenario\":") == std::string::npos);
        CHECK(j.ends_with("  \"timeline\": \"out/manual.timeline.json\",\n"
                          "  \"timeline_content\": {\n"
                          "    \"bytes\": 987,\n"
                          "    \"sha256\": \"" +
                          fake_sha +
                          "\"\n"
                          "  }\n}\n"));

        const std::string ev = format_result_event(r, true);
        CHECK(ev.find("\"timeline\":\"out/manual.timeline.json\","
                      "\"timeline_content\":{\"bytes\":987,\"sha256\":\"" +
                      fake_sha + "\"}}") != std::string::npos);
    }
}

