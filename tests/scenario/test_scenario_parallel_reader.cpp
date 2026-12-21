// SPDX-License-Identifier: MIT
//
// B4 fixed-time `parallel` scenario reader tests:
// syntax & schema boundaries, ScenarioParallelGroup & start_order population, templates/params/AST/CSV
// integration, B3 after_steps & B1 known-length skip inside branches, Causality::Parameter absolute-0
// enforcement, overflow & reflection-cap checks, execution-order passes (participants_read, X4 wide-set
// inheritance, check_dithers, note_lines, same-time read/write warnings), and standalone unverified mode.
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

bool has_finding(const std::vector<Finding>& findings, Severity severity, const std::string& code,
                 const std::string& needle = {})
{
    for (const Finding& f : findings)
    {
        if (f.severity == severity && f.code == code && (needle.empty() || f.message.find(needle) != std::string::npos))
        {
            return true;
        }
    }
    return false;
}

std::size_t count_findings(const std::vector<Finding>& findings, Severity severity, const std::string& code)
{
    std::size_t count = 0;
    for (const Finding& f : findings)
    {
        if (f.severity == severity && f.code == code)
        {
            ++count;
        }
    }
    return count;
}

ScenarioCatalog wide_int_catalog()
{
    ScenarioCatalog cat = catalog(10ms, 10ms);
    control::VariableInfo wide;
    wide.name = "wide";
    wide.type = control::ValueType::Integer;
    wide.causality = control::Causality::Input;
    cat[0].variables.push_back(std::move(wide));
    return cat;
}

ScenarioCatalog joystick_catalog()
{
    ScenarioCatalog cat = catalog(10ms, 10ms);
    CatalogParticipant joy;
    joy.name = "Joystick";
    joy.step = 10ms;
    control::VariableInfo x;
    x.name = "X";
    x.type = control::ValueType::Real;
    x.causality = control::Causality::Input;
    x.min = 0.0;
    x.max = 100.0;
    control::VariableInfo y = x;
    y.name = "Y";
    joy.variables = {x, y};
    cat.push_back(std::move(joy));

    control::VariableInfo sw;
    sw.name = "switch";
    sw.type = control::ValueType::Bool;
    sw.causality = control::Causality::Input;
    control::VariableInfo complete = sw;
    complete.name = "complete";
    cat[0].variables.push_back(sw);
    cat[0].variables.push_back(complete);
    return cat;
}

} // namespace

TEST_CASE(scenario_parallel_basic_leaves_groups_and_start_order)
{
    // Design §1 combined operation example.
    const std::string text =
        "vehicle_sil_scenario: 2\n"
        "name: combined parallel\n"
        "end_ms: 3100\n"
        "steps:\n"
        "  - name: boom and arm\n"
        "    parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - ramp:\n"
        "                Joystick.X: { from: 0, to: 100, over_ms: 1000 }\n"
        "                Joystick.Y: { from: 0, to: 80, over_ms: 3000 }\n"
        "        - steps:\n"
        "            - after_ms: 500\n"
        "              set: { Body.switch: true }\n"
        "            - after_ms: 1000\n"
        "              set: { Joystick.X: 0 }\n"
        "  - after_ms: 100\n"
        "    set: { Body.complete: true }\n";

    const ScenarioRead r = read_scenario(text, joystick_catalog());
    check_text(lines(r.findings), "");
    CHECK(r.scenario.has_value());
    const Scenario& s = *r.scenario;

    // Leaves appended directly in source order; NO virtual parent step in Scenario::steps.
    CHECK_EQ(r.steps, std::size_t{4});
    CHECK_EQ(s.steps.size(), std::size_t{4});
    CHECK(s.steps[0].kind == StepKind::Ramp);
    CHECK(s.steps[1].kind == StepKind::Set);
    CHECK(s.steps[2].kind == StepKind::Set);
    CHECK(s.steps[3].kind == StepKind::Set);
    CHECK(!s.steps[0].at_ms.has_value());
    CHECK_EQ(s.steps[0].after_ms, std::int64_t{0});
    CHECK_EQ(s.steps[1].after_ms, std::int64_t{500});
    CHECK_EQ(s.steps[2].after_ms, std::int64_t{1000});
    CHECK_EQ(s.steps[3].after_ms, std::int64_t{100});

    // One ScenarioParallelGroup spanning leaves [0, 3) with length_ms = max(3000, 1500) = 3000.
    CHECK_EQ(s.parallel_groups.size(), std::size_t{1});
    const ScenarioParallelGroup& grp = s.parallel_groups[0];
    check_text(grp.name, "boom and arm");
    CHECK_EQ(grp.line, std::size_t{5});
    CHECK(!grp.at_ms.has_value());
    CHECK_EQ(grp.after_ms, std::int64_t{0});
    CHECK_EQ(grp.first_step, std::size_t{0});
    CHECK_EQ(grp.step_count, std::size_t{3});
    CHECK_EQ(grp.length_ms, std::int64_t{3000});
    CHECK_EQ(grp.branch_first_steps.size(), std::size_t{2});
    CHECK_EQ(grp.branch_first_steps[0], std::size_t{0});
    CHECK_EQ(grp.branch_first_steps[1], std::size_t{1});
    CHECK_EQ(grp.start_order.size(), std::size_t{3});
    CHECK((grp.start_order[0] == ParallelStartEntry{0, 0}));
    CHECK((grp.start_order[1] == ParallelStartEntry{500, 1}));
    CHECK((grp.start_order[2] == ParallelStartEntry{1500, 2}));

    // 1-based (group, branch, leaf) coordinates and sequential step outside group.
    CHECK((s.parallel_leaf_ref(0) == ParallelLeafRef{1, 1, 1}));
    CHECK((s.parallel_leaf_ref(1) == ParallelLeafRef{1, 2, 1}));
    CHECK((s.parallel_leaf_ref(2) == ParallelLeafRef{1, 2, 2}));
    CHECK(!s.parallel_leaf_ref(3).active());
    CHECK((s.execution_step_order() == std::vector<std::size_t>{0, 1, 2, 3}));

    // Swapping branches reverses source leaf indices while sorting start_order identically by offset.
    const std::string swapped =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - after_ms: 500\n"
        "              set: { Body.switch: true }\n"
        "            - after_ms: 1000\n"
        "              set: { Joystick.X: 0 }\n"
        "        - steps:\n"
        "            - ramp:\n"
        "                Joystick.X: { from: 0, to: 100, over_ms: 1000 }\n"
        "                Joystick.Y: { from: 0, to: 80, over_ms: 3000 }\n"
        "  - after_ms: 100\n"
        "    set: { Body.complete: true }\n";
    const ScenarioRead rSwap = read_scenario(swapped, joystick_catalog());
    check_text(lines(rSwap.findings), "");
    CHECK(rSwap.scenario.has_value());
    CHECK_EQ(rSwap.scenario->parallel_groups[0].length_ms, std::int64_t{3000});
    CHECK((rSwap.scenario->parallel_groups[0].start_order ==
           std::vector<ParallelStartEntry>{{0, 2}, {500, 0}, {1500, 1}}));
    CHECK((rSwap.scenario->execution_step_order() == std::vector<std::size_t>{2, 0, 1, 3}));

    // Single-branch parallel is allowed.
    const ScenarioRead rOne = read_scenario(
        kHead + "  - at_ms: 20\n    parallel:\n      branches:\n        - steps:\n            - set: { Body.level: 5 }\n",
        catalog());
    check_text(lines(rOne.findings), "");
    CHECK(rOne.scenario.has_value());
    CHECK_EQ(rOne.scenario->parallel_groups.size(), std::size_t{1});
    CHECK(rOne.scenario->parallel_groups[0].at_ms == std::optional<std::int64_t>{20});
    CHECK_EQ(rOne.scenario->parallel_groups[0].length_ms, std::int64_t{0});

    // Sequential-only scenarios leave parallel_groups EMPTY.
    const ScenarioRead rSeq = read_scenario(kHead + "  - set: { Body.level: 5 }\n", catalog());
    CHECK(rSeq.scenario.has_value());
    CHECK(rSeq.scenario->parallel_groups.empty());

    // end_ms earlier than planned parallel end (3100 ms) is rejected.
    const ScenarioRead rShortEnd =
        read_scenario("vehicle_sil_scenario: 2\nend_ms: 3099\nsteps:\n" + text.substr(text.find("  - name:")),
                      joystick_catalog());
    CHECK(!rShortEnd.scenario.has_value());
    CHECK(has_finding(rShortEnd.findings, Severity::Error, "scenario-time", "3100 ms"));
}

TEST_CASE(scenario_parallel_syntax_validation_and_forbidden_branch_actions)
{
    const auto expect_rejected = [](const std::string& yaml, const std::string& code, const std::string& needle = {},
                                    const ScenarioContext& ctx = {}) {
        const ScenarioRead r = read_scenario(yaml, catalog(), ctx);
        CHECK(!r.scenario.has_value());
        CHECK(has_finding(r.findings, Severity::Error, code, needle));
    };

    // Parent structure & key validation.
    expect_rejected(kHead + "  - parallel: 123\n", "value", "mapping with branches");
    expect_rejected(kHead + "  - parallel: {}\n", "missing-key", "needs branches");
    expect_rejected(kHead + "  - parallel: { branches: [] }\n", "value", "empty list");
    expect_rejected(kHead + "  - parallel: { branches: {}, extra: 1 }\n", "unknown-key", "extra");
    expect_rejected(kHead + "  - parallel: { branches: [123] }\n", "value", "mapping with steps");
    expect_rejected(kHead + "  - parallel: { branches: [{}] }\n", "missing-key", "needs steps");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [] }] }\n", "value", "empty list");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ set: { Body.level: 1 } }], name: b0 }] }\n",
                    "unknown-key", "name");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ set: { Body.level: 1 } }] }], branches: [{ steps: [{ set: { Body.level: 2 } }] }] }\n",
                    "yaml-duplicate-key");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ set: { Body.level: 1 } }], steps: [{ set: { Body.level: 2 } }] }] }\n",
                    "yaml-duplicate-key");

    // Disallowed keys on parallel parent.
    expect_rejected(kHead + "  - after_steps: 1\n    parallel: { branches: [{ steps: [{ set: { Body.level: 1 } }] }] }\n",
                    "value", "goes with set, ramp and wave, not with parallel");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ set: { Body.level: 1 } }] }] }\n    expect: { Body.level: 1 }\n",
                    "value", "a step does one thing");
    expect_rejected(kHead + "  - at_ms: 10\n    after_ms: 5\n    parallel: { branches: [{ steps: [{ set: { Body.level: 1 } }] }] }\n",
                    "value", "at_ms and after_ms");

    // Forbidden branch actions & keys directly inside a branch.
    expect_rejected(kHead + "  - parallel:\n      branches:\n        - steps:\n            - parallel: { branches: [{ steps: [{ set: { Body.level: 1 } }] }] }\n",
                    "value", "cannot be nested");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ at_ms: 0, set: { Body.level: 1 } }] }] }\n",
                    "scenario-time", "at_ms cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ wait_until: { Body.level: 1 }, timeout_ms: 50 }] }] }\n",
                    "value", "wait_until cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ expect: { Body.level: 1 } }] }] }\n",
                    "value", "expect cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ expect: { Body.level: 1 }, within_ms: 50 }] }] }\n",
                    "value", "expect cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ expect: { Body.level: 1 }, hold_for_ms: 50 }] }] }\n",
                    "value", "expect cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ ramp: { Body.level: { to: 10, over_ms: 50 } }, expect: { Body.level: { ge: 0 } } }] }] }\n",
                    "value", "expect cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ wave: { Body.level: { pulse: { value: 10, width_ms: 20 } } }, expect: { Body.level: { ge: 0 } } }] }] }\n",
                    "value", "expect cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ dither: { Body.level: none } }] }] }\n",
                    "value", "dither cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ within_ms: 50, expect_can: { network: CAN1, j1939: { pgn: 0xEF00 }, match: first } }] }] }\n",
                    "value", "expect_can cannot be used inside a parallel branch");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ set: { Body.level: 1 }, timeout_ms: 10 }] }] }\n",
                    "value", "timeout_ms goes with wait_until");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ set: { Body.level: 1 }, within_ms: 10 }] }] }\n",
                    "value", "within_ms goes with expect and expect_can");
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ set: { Body.level: 1 }, hold_for_ms: 10 }] }] }\n",
                    "value", "hold_for_ms goes with expect");

    // Forbidden branch actions & keys AFTER template expansion inside a branch!
    const ScenarioContext badTplCtx = with_files({
        {"templates/nested.yaml",
         "vehicle_sil_scenario_template: 2\nsteps:\n  - parallel: { branches: [{ steps: [{ set: { Body.level: 1 } }] }] }\n"},
        {"templates/with_at.yaml",
         "vehicle_sil_scenario_template: 2\nsteps:\n  - at_ms: 10\n    set: { Body.level: 1 }\n"},
        {"templates/with_wait.yaml",
         "vehicle_sil_scenario_template: 2\nsteps:\n  - wait_until: { Body.level: 1 }\n    timeout_ms: 100\n"},
        {"templates/with_expect.yaml",
         "vehicle_sil_scenario_template: 2\nsteps:\n  - expect: { Body.level: 1 }\n"},
        {"templates/with_beside.yaml",
         "vehicle_sil_scenario_template: 2\nsteps:\n  - ramp: { Body.level: { to: 10, over_ms: 20 } }\n    expect: { Body.level: { ge: 0 } }\n"},
        {"templates/with_dither.yaml",
         "vehicle_sil_scenario_template: 2\nsteps:\n  - dither: { Body.level: none }\n"},
    });
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ template: templates/nested.yaml }] }] }\n",
                    "value", "cannot be nested", badTplCtx);
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ template: templates/with_at.yaml }] }] }\n",
                    "scenario-time", "at_ms cannot be used inside a parallel branch", badTplCtx);
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ template: templates/with_wait.yaml }] }] }\n",
                    "value", "wait_until cannot be used inside a parallel branch", badTplCtx);
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ template: templates/with_expect.yaml }] }] }\n",
                    "value", "expect cannot be used inside a parallel branch", badTplCtx);
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ template: templates/with_beside.yaml }] }] }\n",
                    "value", "expect cannot be used inside a parallel branch", badTplCtx);
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ template: templates/with_dither.yaml }] }] }\n",
                    "value", "dither cannot be used inside a parallel branch", badTplCtx);
    expect_rejected(kHead + "  - parallel: { branches: [{ steps: [{ after_steps: 1, template: templates/with_expect.yaml }] }] }\n",
                    "value", "goes with set, ramp and wave, not with template", badTplCtx);

    // ScopeGuard recovery: after an error in parallel, a following sequential expect is NOT rejected as "inside a parallel branch".
    const ScenarioRead rRecover = read_scenario(
        kHead + "  - parallel: { branches: [{ steps: [{ expect: { Body.level: 1 } }] }] }\n"
                "  - expect: { Body.level: 1 }\n",
        catalog());
    CHECK(!rRecover.scenario.has_value());
    CHECK_EQ(count_findings(rRecover.findings, Severity::Error, "value"), std::size_t{1});
}

TEST_CASE(scenario_parallel_templates_params_ast_csv_and_limits)
{
    // 1. Template containing a parallel block: InheritedTiming composed ONCE at parent entry, call stack preserved.
    const std::string parTpl =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  target: { type: integer }\n"
        "  tag: { type: string, default: run }\n"
        "steps:\n"
        "  - name: \"par-${tag}\"\n"
        "    after_ms: 20\n"
        "    parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - name: \"b1-${tag}\"\n"
        "              ramp: { Body.level: { from: 0, to: \"${target}\", over_ms: 100 } }\n"
        "        - steps:\n"
        "            - after_ms: 50\n"
        "              template: sub/leaf.yaml\n"
        "              params: { col: \"${tag}\", val: 5 }\n";
    const std::string leafTpl =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  col: { type: string }\n"
        "  val: { type: integer }\n"
        "steps:\n"
        "  - wave:\n"
        "      Door.level:\n"
        "        points: { file: ../traces/drive.csv, value: \"${col}\" }\n"
        "  - after_ms: 10\n"
        "    set: { Door.level: \"${val}\" }\n";
    const std::string csvData = "time,drive\n0,0\n40,20\n";

    const ScenarioContext ctx = with_files({
        {"templates/par.yaml", parTpl},
        {"templates/sub/leaf.yaml", leafTpl},
        {"templates/traces/drive.csv", csvData},
    });
    const std::string rootText =
        "vehicle_sil_scenario: 2\n"
        "params: { tgt: 40, col_name: drive }\n"
        "steps:\n"
        "  - at_ms: 100\n"
        "    template: templates/par.yaml\n"
        "    params: { target: \"${tgt}\", tag: \"${col_name}\" }\n"
        "  - after_ms: 30\n"
        "    set: { Body.level: 0 }\n";

    const ScenarioRead r = read_scenario(rootText, catalog(), ctx);
    check_text(lines(r.findings), "");
    CHECK(r.scenario.has_value());
    const Scenario& s = *r.scenario;
    CHECK_EQ(s.parallel_groups.size(), std::size_t{1});
    const ScenarioParallelGroup& grp = s.parallel_groups[0];
    // at_ms: 100 + own after_ms: 20 = at_ms: 120 composed ONCE at parent entry!
    CHECK(grp.at_ms == std::optional<std::int64_t>{120});
    check_text(grp.name, "par-drive");
    check_text(grp.file, "templates/par.yaml");
    CHECK_EQ(grp.call_stack.size(), std::size_t{1});
    // Branch 0: ramp 0..100 (end 100). Branch 1: 50 + csv wave 40 (=90) + 10 (=100). Parent length = 100!
    CHECK_EQ(grp.length_ms, std::int64_t{100});
    CHECK_EQ(s.steps.size(), std::size_t{4});
    check_text(s.steps[0].name, "b1-drive");
    check_text(s.steps[1].file, "templates/sub/leaf.yaml");
    CHECK_EQ(s.steps[1].call_stack.size(), std::size_t{2});
    CHECK((grp.start_order == std::vector<ParallelStartEntry>{{0, 0}, {50, 1}, {100, 2}}));

    // 2. AST walk: inspect_scenario, missing_params, param_meta, and CLI string inference inside parallel branches!
    const std::string strTpl =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  mode_name: { type: string, values: [\"off\", \"on\"], description: mode label }\n"
        "steps:\n"
        "  - name: \"mode ${mode_name}\"\n"
        "    set: { Body.mode: \"${mode_name}\" }\n";
    ScenarioContext metaCtx = with_files({{"templates/mode.yaml", strTpl}});
    const std::string metaScenario =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - after_ms: \"${delay_ms}\"\n"
        "              template: templates/mode.yaml\n"
        "              params: { mode_name: \"${m}\" }\n";
    const ScenarioRead standMeta = check_scenario_standalone(metaScenario, metaCtx);
    CHECK(std::find(standMeta.missing_params.begin(), standMeta.missing_params.end(), "delay_ms") !=
          standMeta.missing_params.end());
    CHECK(std::find(standMeta.missing_params.begin(), standMeta.missing_params.end(), "m") !=
          standMeta.missing_params.end());
    bool foundModeMeta = false;
    for (const ScenarioParamMeta& pm : standMeta.param_meta)
    {
        if (pm.name == "m")
        {
            foundModeMeta = true;
            check_text(pm.type, "string");
            check_text(pm.description, "mode label");
        }
    }
    CHECK(foundModeMeta);

    // CLI string inference when --param passes a word/digit to a string template param inside a parallel branch.
    ScenarioContext cliCtx = metaCtx;
    cliCtx.params = {
        param("delay_ms", "10", ParamSource::CommandLine),
        param("m", "on", ParamSource::CommandLine),
    };
    const ScenarioInspection insp = inspect_scenario(metaScenario, cliCtx);
    CHECK(std::find(insp.param_names.begin(), insp.param_names.end(), "delay_ms") != insp.param_names.end());
    CHECK(std::find(insp.param_names.begin(), insp.param_names.end(), "m") != insp.param_names.end());

    const ScenarioRead rCli = read_scenario(metaScenario, catalog(), cliCtx);
    check_text(lines(rCli.findings), "");
    CHECK(rCli.scenario.has_value());

    // 3. Shared kMaxExpandedSteps (10,000) across parallel branches.
    std::string hundred = "vehicle_sil_scenario_template: 2\nsteps:\n";
    for (int i = 0; i < 100; ++i)
    {
        hundred += "  - set: { Body.level: 1 }\n";
    }
    std::string sixThousand = "vehicle_sil_scenario_template: 2\nsteps:\n";
    for (int i = 0; i < 60; ++i)
    {
        sixThousand += "  - template: hundred.yaml\n";
    }
    const ScenarioContext limitCtx = with_files({
        {"hundred.yaml", hundred},
        {"six_k.yaml", sixThousand},
    });
    const std::string exceedText =
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - template: six_k.yaml\n"
                "        - steps:\n"
                "            - template: six_k.yaml\n";
    const ScenarioRead rExceed = read_scenario(exceedText, catalog(), limitCtx);
    CHECK(!rExceed.scenario.has_value());
    CHECK(has_finding(rExceed.findings, Severity::Error, "scenario-template-steps"));
}

TEST_CASE(scenario_parallel_b3_after_steps_and_b1_known_length_skip)
{
    // 1. B3 after_steps inside branches + New S08 after_steps: 1 after parallel.
    const std::string b3Text =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - ramp: { Body.level: { from: 0, to: 10, over_ms: 100 } }\n"
        "            - after_steps: 2\n"
        "              set: { Body.level: 0 }\n"
        "        - steps:\n"
        "            - after_steps: 3\n"
        "              set: { Door.level: 5 }\n"
        "            - after_steps: 1\n"
        "              wave: { Door.level: { pulse: { value: 9, width_ms: 40 } } }\n"
        "  - after_steps: 1\n"
        "    set: { Body.level: 1 }\n";
    // Body = 10 ms, Door = 20 ms:
    // Branch 0: ramp [0..100], set at 100 + 2*10 = 120 -> end 120.
    // Branch 1: set at 3*20 = 60, wave at 60 + 1*20 = 80..120 -> end 120.
    // Follow-up: after_steps: 1 (Body = 10 ms) -> after_ms = 10 -> starts at 130.
    const ScenarioRead rB3 = read_scenario(b3Text, catalog(10ms, 20ms));
    check_text(lines(rB3.findings), "");
    CHECK(rB3.scenario.has_value());
    const Scenario& sB3 = *rB3.scenario;
    CHECK_EQ(sB3.parallel_groups[0].length_ms, std::int64_t{120});
    CHECK_EQ(sB3.steps[1].after_ms, std::int64_t{20});
    CHECK_EQ(sB3.steps[2].after_ms, std::int64_t{60});
    CHECK_EQ(sB3.steps[3].after_ms, std::int64_t{20});
    CHECK_EQ(sB3.steps[4].after_ms, std::int64_t{10});
    CHECK((sB3.parallel_groups[0].start_order ==
           std::vector<ParallelStartEntry>{{0, 0}, {60, 2}, {80, 3}, {120, 1}}));

    // Mixed periods in a single branch leaf step -> rejected by B3!
    const ScenarioRead rMixed = read_scenario(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_steps: 1\n"
                "              set: { Body.level: 1, Door.level: 2 }\n",
        catalog(10ms, 20ms));
    CHECK(!rMixed.scenario.has_value());
    CHECK(has_finding(rMixed.findings, Severity::Error, "scenario-time", "different periods"));

    // Sub-millisecond non-whole after_steps in branch -> rejected without rounding.
    const ScenarioRead rSub = read_scenario(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_steps: 1\n"
                "              set: { Body.level: 1 }\n",
        catalog(500us, 500us));
    CHECK(!rSub.scenario.has_value());
    CHECK(has_finding(rSub.findings, Severity::Error, "scenario-time", "whole number of milliseconds"));

    // 2. B1 absent / skip inside branches: known length preserved, mixed absent skips whole leaf!
    ScenarioContext variantCtx;
    variantCtx.variant = "small";
    const std::string skipText =
        "vehicle_sil_scenario: 2\n"
        "end_ms: 150\n"
        "steps:\n"
        "  - parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - after_ms: 10\n"
        "              ramp: { Body.boost: { to: 5, over_ms: 100 } }\n"
        "            - after_ms: 20\n"
        "              set: { Body.level: 3 }\n"
        "        - steps:\n"
        "            - ramp:\n"
        "                Body.boost: { to: 5, over_ms: 140 }\n"
        "                Door.level: { to: 20, over_ms: 50 }\n"
        "  - after_ms: 10\n"
        "    set: { Door.level: 0 }\n";
    const ScenarioRead rSkip = read_scenario(skipText, catalog_without_boost(), variantCtx);
    CHECK(rSkip.scenario.has_value());
    CHECK(errors_only(rSkip.findings).empty());
    CHECK_EQ(rSkip.skipped, std::size_t{2});
    CHECK(has_finding(rSkip.findings, Severity::Note, "scenario-step-skipped"));
    CHECK(has_finding(rSkip.findings, Severity::Warning, "scenario-mixed-absent"));

    const Scenario& sSkip = *rSkip.scenario;
    // Branch 0: 10 + skipped 100 + 20 = 130. Branch 1 (mixed absent): skipped 140 (whole leaf skipped, Door.level NOT run!).
    // Parent L = max(130, 140) = 140. Follow-up at 140 + 10 = 150 == end_ms!
    CHECK_EQ(sSkip.parallel_groups[0].length_ms, std::int64_t{140});
    CHECK(!sSkip.steps[0].skipped.empty());
    CHECK_EQ(sSkip.steps[0].skipped_ms, std::int64_t{100});
    CHECK(sSkip.steps[0].motions.empty());
    CHECK(sSkip.steps[1].skipped.empty());
    CHECK(!sSkip.steps[2].skipped.empty());
    CHECK_EQ(sSkip.steps[2].skipped_ms, std::int64_t{140});
    CHECK(sSkip.steps[2].motions.empty()); // present axis Door.level did NOT run!
    CHECK((sSkip.parallel_groups[0].start_order ==
           std::vector<ParallelStartEntry>{{0, 2}, {10, 0}, {130, 1}}));
}

TEST_CASE(scenario_parallel_parameter_causality_and_overflow_checks)
{
    // Causality::Parameter (Body.gain) allowed ONLY at static Run absolute 0.
    const std::string paramAt0 =
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - set: { Body.gain: 7 }\n"
                "        - steps:\n"
                "            - after_ms: 10\n"
                "              set: { Door.level: 5 }\n";
    const ScenarioRead rOk = read_scenario(paramAt0, catalog());
    check_text(lines(rOk.findings), "");
    CHECK(rOk.scenario.has_value());

    // Rejected in dynamic mode even at offset 0.
    ScenarioContext dynCtx;
    dynCtx.dynamic = true;
    const ScenarioRead rDyn = read_scenario(paramAt0, catalog(), dynCtx);
    CHECK(!rDyn.scenario.has_value());
    CHECK(has_finding(rDyn.findings, Severity::Error, "scenario-not-writable", "dynamic scenario"));

    // Rejected when parent starts at non-zero time.
    const ScenarioRead rNonZeroParent = read_scenario(
        kHead + "  - at_ms: 10\n"
                "    parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - set: { Body.gain: 7 }\n",
        catalog());
    CHECK(!rNonZeroParent.scenario.has_value());
    CHECK(has_finding(rNonZeroParent.findings, Severity::Error, "scenario-not-writable", "not at 10 ms"));

    // Rejected when leaf has non-zero branch offset.
    const ScenarioRead rNonZeroLeaf = read_scenario(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_ms: 5\n"
                "              set: { Body.gain: 7 }\n",
        catalog());
    CHECK(!rNonZeroLeaf.scenario.has_value());
    CHECK(has_finding(rNonZeroLeaf.findings, Severity::Error, "scenario-not-writable", "not at 5 ms"));

    // Rejected after a wait step (even at branch offset 0).
    const ScenarioRead rPostWait = read_scenario(
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 100\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - set: { Body.gain: 7 }\n",
        catalog());
    CHECK(!rPostWait.scenario.has_value());
    CHECK(has_finding(rPostWait.findings, Severity::Error, "scenario-not-writable", "after a step that waits"));

    // Rejected in a step after a parallel parent with length > 0.
    const ScenarioRead rAfterPar = read_scenario(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - ramp: { Body.level: { to: 10, over_ms: 20 } }\n"
                "  - set: { Body.gain: 7 }\n",
        catalog());
    CHECK(!rAfterPar.scenario.has_value());
    CHECK(has_finding(rAfterPar.findings, Severity::Error, "scenario-not-writable", "not at 20 ms"));

    // Rejected after a skipped wait_until (end_known is false even when wait is skipped).
    ScenarioContext skipWaitCtx;
    skipWaitCtx.variant = "small";
    const ScenarioRead rSkippedWaitParam = read_scenario(
        kHead + "  - wait_until: { Body.boost: { ge: 1 } }\n"
                "    timeout_ms: 100\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - set: { Body.gain: 7 }\n",
        catalog_without_boost(), skipWaitCtx);
    CHECK(!rSkippedWaitParam.scenario.has_value());
    CHECK(has_finding(rSkippedWaitParam.findings, Severity::Error, "scenario-not-writable", "after a step that waits"));

    // Template containing parallel Parameter write: allowed at at_ms: 0, rejected at at_ms: 10.
    const ScenarioContext paramTplCtx = with_files({
        {"templates/p0.yaml",
         "vehicle_sil_scenario_template: 2\nsteps:\n  - parallel:\n      branches:\n        - steps:\n            - set: { Body.gain: 7 }\n"},
    });
    const ScenarioRead rTplParam0 =
        read_scenario(kHead + "  - at_ms: 0\n    template: templates/p0.yaml\n", catalog(), paramTplCtx);
    check_text(lines(rTplParam0.findings), "");
    CHECK(rTplParam0.scenario.has_value());
    const ScenarioRead rTplParam10 =
        read_scenario(kHead + "  - at_ms: 10\n    template: templates/p0.yaml\n", catalog(), paramTplCtx);
    CHECK(!rTplParam10.scenario.has_value());
    CHECK(has_finding(rTplParam10.findings, Severity::Error, "scenario-not-writable", "not at 10 ms"));

    // Overflow checks: branch end > kMaxMillis.
    const ScenarioRead rBranchOver = read_scenario(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_ms: 1000000000000\n"
                "              ramp: { Body.level: { to: 10, over_ms: 1 } }\n",
        catalog());
    CHECK(!rBranchOver.scenario.has_value());
    CHECK(has_finding(rBranchOver.findings, Severity::Error, "scenario-time"));

    // Overflow check: reflection at M = 10^12 with P = 3 ms reflects to 10^12 + 2 > kMaxMillis!
    const ScenarioRead rReflectOver = read_scenario(
        kHead + "  - at_ms: 1000000000000\n"
                "    parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - set: { Body.level: 1 }\n",
        catalog(3ms, 3ms));
    CHECK(!rReflectOver.scenario.has_value());
    CHECK(has_finding(rReflectOver.findings, Severity::Error, "scenario-time", "reflection"));

    // Exact M = 10^12 with P = 10 ms (10^12 is divisible by 10 ms) is ALLOWED!
    const ScenarioRead rReflectOk = read_scenario(
        kHead + "  - at_ms: 1000000000000\n"
                "    parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - set: { Body.level: 1 }\n",
        catalog(10ms, 10ms));
    check_text(lines(rReflectOk.findings), "");
    CHECK(rReflectOk.scenario.has_value());
}

TEST_CASE(scenario_parallel_execution_order_passes_and_same_time_warnings)
{
    // 1. participants_read uses execution_step_order():
    //    Branch 0 (t=20): ramp Body.level (omitted from); Branch 1 (t=0): set Body.level=5 -> Body is NOT read!
    const Scenario sPutBefore = read(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_ms: 20\n"
                "              ramp: { Body.level: { to: 50, over_ms: 100 } }\n"
                "        - steps:\n"
                "            - set: { Body.level: 5 }\n",
        catalog());
    const std::vector<bool> readBefore = participants_read(sPutBefore);
    CHECK_EQ(readBefore.size(), std::size_t{1});
    CHECK(!readBefore[0]);

    //    Reverse: Branch 0 (t=100): set Body.level=5; Branch 1 (t=0): ramp Body.level (omitted from) -> Body IS read!
    const Scenario sPutAfter = read(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_ms: 100\n"
                "              set: { Body.level: 5 }\n"
                "        - steps:\n"
                "            - ramp: { Body.level: { to: 50, over_ms: 50 } }\n",
        catalog());
    const std::vector<bool> readAfter = participants_read(sPutAfter);
    CHECK_EQ(readAfter.size(), std::size_t{1});
    CHECK(readAfter[0]);

    // 2. X4 check_wide_set_inheritance uses execution_step_order():
    //    Future wide int64 set in Branch 0 at t=100 must NOT reject an earlier ramp in Branch 1 at t=0.
    const ScenarioRead rWideFuture = read_scenario(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_ms: 100\n"
                "              set: { Body.wide: 5000000000 }\n"
                "        - steps:\n"
                "            - ramp: { Body.wide: { to: 10, over_ms: 50 } }\n",
        wide_int_catalog());
    check_text(lines(rWideFuture.findings), "");
    CHECK(rWideFuture.scenario.has_value());

    //    Earlier wide int64 set in Branch 1 at t=0 MUST reject a later ramp in Branch 0 at t=20!
    const ScenarioRead rWideEarlier = read_scenario(
        kHead + "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_ms: 20\n"
                "              ramp: { Body.wide: { to: 10, over_ms: 50 } }\n"
                "        - steps:\n"
                "            - set: { Body.wide: 5000000000 }\n",
        wide_int_catalog());
    CHECK(!rWideEarlier.scenario.has_value());
    CHECK(has_finding(rWideEarlier.findings, Severity::Error, "scenario-value", "inherits a set outside"));

    // 3. check_dithers uses execution_step_order() and note_lines uses actual leaf planned times:
    //    Branch 0 writes edge value 100 at t=100; Branch 1 writes safe 50 at t=0; subsequent dither MUST warn on 100!
    const std::string ditherOrder =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - after_ms: 100\n"
        "              set: { Body.level: 100 }\n"
        "        - steps:\n"
        "            - set: { Body.level: 50 }\n"
        "  - after_ms: 10\n"
        "    dither: { Body.level: { triangle: { amplitude: 5, period_ms: 40 } } }\n";
    const ScenarioRead rDither = read_scenario(ditherOrder, catalog());
    CHECK(rDither.scenario.has_value());
    CHECK(has_finding(rDither.findings, Severity::Warning, "scenario-dither-range", "on the 100"));
    // Verify note_lines planned times: leaf 0 (step 1) at 10 + 100 = 110, leaf 1 (step 2) at 10 + 0 = 10.
    CHECK(rDither.scenario->has_dither);
    CHECK_EQ(rDither.scenario->lines.size(), std::size_t{3});
    CHECK(rDither.scenario->lines[0].step == std::optional<std::size_t>{1});
    CHECK(rDither.scenario->lines[0].from_ms == std::optional<std::int64_t>{110});
    CHECK(rDither.scenario->lines[0].to_ms == std::optional<std::int64_t>{110});
    CHECK(rDither.scenario->lines[1].step == std::optional<std::size_t>{2});
    CHECK(rDither.scenario->lines[1].from_ms == std::optional<std::int64_t>{10});
    CHECK(rDither.scenario->lines[1].to_ms == std::optional<std::int64_t>{10});

    // 4. Strict same-virtual-time read/write warning:
    //    expect Body.level@0, then parallel with Branch 0 Door.level@100 and Branch 1 Body.level@0 -> MUST warn!
    const ScenarioRead rSameTime = read_scenario(
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_ms: 100\n"
                "              set: { Door.level: 5 }\n"
                "        - steps:\n"
                "            - set: { Body.level: 2 }\n",
        catalog());
    CHECK(rSameTime.scenario.has_value());
    CHECK(has_finding(rSameTime.findings, Severity::Warning, "scenario-same-time-order", "(0 ms)"));

    //    Same after wait_until -> MUST warn (without "(0 ms)").
    const ScenarioRead rSameTimeWait = read_scenario(
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 1 }\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_ms: 100\n"
                "              set: { Door.level: 5 }\n"
                "        - steps:\n"
                "            - set: { Body.level: 2 }\n",
        catalog());
    CHECK(rSameTimeWait.scenario.has_value());
    CHECK(has_finding(rSameTimeWait.findings, Severity::Warning, "scenario-same-time-order"));
    CHECK(!has_finding(rSameTimeWait.findings, Severity::Warning, "scenario-same-time-order", "(0 ms)"));

    //    Length-0 parallel keeps same_time_reads alive for a following after_ms: 0 write.
    const ScenarioRead rZeroLenKeep = read_scenario(
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - set: { Door.level: 5 }\n"
                "  - set: { Body.level: 2 }\n",
        catalog());
    CHECK(rZeroLenKeep.scenario.has_value());
    CHECK(has_finding(rZeroLenKeep.findings, Severity::Warning, "scenario-same-time-order", "(0 ms)"));

    //    Omitted-from ramp at offset 0 preserves start value (no warning); explicit-from ramp warns.
    const ScenarioRead rRampNoFrom = read_scenario(
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - ramp: { Body.level: { to: 50, over_ms: 50 } }\n",
        catalog());
    CHECK(rRampNoFrom.scenario.has_value());
    CHECK(!has_finding(rRampNoFrom.findings, Severity::Warning, "scenario-same-time-order"));

    const ScenarioRead rRampWithFrom = read_scenario(
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - ramp: { Body.level: { from: 10, to: 50, over_ms: 50 } }\n",
        catalog());
    CHECK(rRampWithFrom.scenario.has_value());
    CHECK(has_finding(rRampWithFrom.findings, Severity::Warning, "scenario-same-time-order", "(0 ms)"));

    //    Top-level inputs: dither + parallel + post-wait note_lines TimeSource::AfterWait.
    const ScenarioRead rInputsAfterWait = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "inputs:\n"
        "  Body.level: { dither: { triangle: { amplitude: 5, period_ms: 40 } } }\n"
        "steps:\n"
        "  - wait_until: { Body.pulse: true }\n"
        "    timeout_ms: 100\n"
        "  - parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - after_ms: 10\n"
        "              set: { Body.level: 100 }\n"
        "        - steps:\n"
        "            - set: { Body.level: 50 }\n",
        catalog());
    CHECK(rInputsAfterWait.scenario.has_value());
    CHECK(has_finding(rInputsAfterWait.findings, Severity::Warning, "scenario-dither-range", "on the 100"));
    CHECK(!has_finding(rInputsAfterWait.findings, Severity::Warning, "scenario-dither-unused"));
    CHECK_EQ(rInputsAfterWait.scenario->lines.size(), std::size_t{3});
    CHECK(rInputsAfterWait.scenario->lines[1].time_source == ScenarioLineText::TimeSource::AfterWait);
    CHECK(!rInputsAfterWait.scenario->lines[1].from_ms.has_value());
    CHECK_EQ(rInputsAfterWait.scenario->lines[1].after_wait, std::size_t{5});
    CHECK(rInputsAfterWait.scenario->lines[2].time_source == ScenarioLineText::TimeSource::AfterWait);
    CHECK(rInputsAfterWait.scenario->lines[2].step == std::optional<std::size_t>{3});
}

TEST_CASE(scenario_parallel_standalone_unverified_and_post_wait_phase_wiring)
{
    // 1. Standalone emits scenario-parallel-unverified Note (not Error), still validates syntax & lengths.
    const std::string standYaml =
        "vehicle_sil_scenario: 2\n"
        "end_ms: 100\n"
        "steps:\n"
        "  - parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - ramp: { Engine.engine.throttle: { from: 0, to: 50, over_ms: 100 } }\n"
        "        - steps:\n"
        "            - after_ms: 20\n"
        "              set: { Engine.ecu.connected: true }\n";
    const ScenarioRead rStand = check_scenario_standalone(standYaml);
    CHECK(rStand.scenario.has_value());
    CHECK(errors_only(rStand.findings).empty());
    CHECK(has_finding(rStand.findings, Severity::Note, "scenario-parallel-unverified"));

    // Standalone still rejects forbidden branch actions and short end_ms.
    const ScenarioRead rStandBad = check_scenario_standalone(
        "vehicle_sil_scenario: 2\nend_ms: 50\nsteps:\n"
        "  - parallel:\n"
        "      branches:\n"
        "        - steps:\n"
        "            - ramp: { Engine.engine.throttle: { from: 0, to: 50, over_ms: 100 } }\n");
    CHECK(!rStandBad.scenario.has_value());
    CHECK(has_finding(rStandBad.findings, Severity::Error, "scenario-time", "100 ms"));

    // Standalone after_steps: 1 inside branch must NOT emit false scenario-same-time-order warning;
    // after_steps: 0 inside branch MUST match after_ms: 0 warning.
    const ScenarioRead rStandAfterSteps1 = check_scenario_standalone(
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_steps: 1\n"
                "              set: { Body.level: 2 }\n");
    CHECK(rStandAfterSteps1.scenario.has_value());
    CHECK(has_finding(rStandAfterSteps1.findings, Severity::Note, "scenario-after-steps-unverified"));
    CHECK(has_finding(rStandAfterSteps1.findings, Severity::Note, "scenario-parallel-unverified"));
    CHECK(!has_finding(rStandAfterSteps1.findings, Severity::Warning, "scenario-same-time-order"));

    const ScenarioRead rStandAfterSteps0 = check_scenario_standalone(
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - after_steps: 0\n"
                "              set: { Body.level: 2 }\n");
    CHECK(rStandAfterSteps0.scenario.has_value());
    CHECK(has_finding(rStandAfterSteps0.findings, Severity::Warning, "scenario-same-time-order", "(0 ms)"));

    // 2. Bound post-wait parallel with controller_step and skipped-wait lattice preservation.
    ScenarioContext postWaitCtx;
    postWaitCtx.controller_step = 5ms;
    const ScenarioRead rPostWait = read_scenario(
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 200\n"
                "  - after_ms: 10\n"
                "    parallel:\n"
                "      branches:\n"
                "        - steps:\n"
                "            - set: { Body.level: 1 }\n"
                "        - steps:\n"
                "            - after_ms: 10\n"
                "              set: { Door.level: 2 }\n",
        catalog(10ms, 10ms), postWaitCtx);
    check_text(lines(rPostWait.findings), "");
    CHECK(rPostWait.scenario.has_value());
    CHECK_EQ(rPostWait.scenario->parallel_groups.size(), std::size_t{1});
    CHECK_EQ(rPostWait.scenario->parallel_groups[0].length_ms, std::int64_t{10});
}
