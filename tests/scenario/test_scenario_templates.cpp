// SPDX-License-Identifier: MIT
//
// Scenario template expansion, lexical scoping, type checks, caching, path normalization,
// multiple-call isolation, nested templates, and provenance.
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <variant>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

TEST_CASE(scenario_templates_expand_with_lexical_scoping_quoting_and_provenance)
{
    auto files = std::map<std::string, std::string>{
        {"templates/power_on.yaml",
         "vehicle_sil_scenario_template: 2\n"
         "name: power on\n"
         "parameters:\n"
         "  lvl:\n"
         "    type: integer\n"
         "    default: 10\n"
         "  gear_mode:\n"
         "    type: string\n"
         "    default: off\n"
         "  flag:\n"
         "    type: boolean\n"
         "    default: true\n"
         "  gain:\n"
         "    type: number\n"
         "    default: 0.5\n"
         "  label:\n"
         "    type: string\n"
         "    default: default_lbl\n"
         "steps:\n"
         "  - name: \"${label}: set\"\n"
         "    set: { Body.level: \"${lvl}\", Door.mode: \"${gear_mode}\", Door.lamp: \"${flag}\", Body.ratio: \"${gain}\" }\n"
         "  - after_ms: 20\n"
         "    expect: { Body.level: \"${lvl}\" }\n"},
        {"templates/nested_outer.yaml",
         "vehicle_sil_scenario_template: 2\n"
         "parameters:\n"
         "  inner_lvl: { type: integer }\n"
         "  outer_tag: { type: string }\n"
         "  csv_path: { type: string, default: ../traces/curve.csv }\n"
         "steps:\n"
         "  - name: \"outer ${outer_tag}\"\n"
         "    after_ms: 10\n"
         "    template: ../common/inner.yaml\n"
         "    params:\n"
         "      lvl: \"${inner_lvl}\"\n"
         "      gear_mode: \"${outer_tag}\"\n"
         "      label: \"nested_${outer_tag}\"\n"
         "  - after_ms: 5\n"
         "    wave: { Body.level: { points: { file: \"${csv_path}\", value: level } } }\n"},
        {"common/inner.yaml",
         "vehicle_sil_scenario_template: 2\n"
         "parameters:\n"
         "  lvl: { type: integer }\n"
         "  gear_mode: { type: string }\n"
         "  label: { type: string }\n"
         "steps:\n"
         "  - name: \"${label}\"\n"
         "    after_ms: 15\n"
         "    set: { Body.level: \"${lvl}\", Door.mode: \"${gear_mode}\" }\n"},
        {"traces/curve.csv", "time,level\n0,10\n30,20\n"},
    };
    ScenarioCatalog cat = catalog();
    // Add an enum item named "1" (with numeric value 99) to Door.mode to verify from_cli -> quoted normalization.
    cat[1].variables[2].items.push_back(control::EnumItem{"1", 99});

    ScenarioContext ctx;
    ctx.scenario_file = "scenarios/main.yaml";
    ctx.read_template = [&](const std::string& p, std::string& prob) -> std::optional<std::string> {
        if (const auto it = files.find(p); it != files.end())
        {
            return it->second;
        }
        prob = "does not exist";
        return std::nullopt;
    };
    ctx.read_file = ctx.read_template;
    ctx.params = {
        ParamValue{"cli_hex", "0x10", false, ParamSource::CommandLine, 0, true},
        ParamValue{"cli_enum_name", "1", false, ParamSource::CommandLine, 0, true},
        ParamValue{"cli_tag", "007", false, ParamSource::CommandLine, 0, true},
    };

    const std::string yaml =
        "vehicle_sil_scenario: 2\n"
        "params: { outer_lvl: 25, gain_val: 0.25 }\n"
        "steps:\n"
        "  - name: call one\n"
        "    at_ms: 0\n"
        "    template: templates/power_on.yaml\n"
        "    params:\n"
        "      lvl: \"${cli_hex}\"\n"
        "      gear_mode: \"${cli_enum_name}\"\n"
        "      gain: \"${gain_val}\"\n"
        "      label: \"tag_${cli_tag}\"\n"
        "  - name: call nested\n"
        "    after_ms: 50\n"
        "    template: templates/nested_outer.yaml\n"
        "    params:\n"
        "      inner_lvl: \"${outer_lvl}\"\n"
        "      outer_tag: on\n";
    const ScenarioRead r = read_scenario(yaml, cat, ctx);
    check_text(lines(r.findings), "");
    CHECK(r.usage_errors.empty());
    CHECK(r.scenario.has_value());
    const Scenario& s = *r.scenario;
    CHECK_EQ(s.steps.size(), std::size_t{4});

    // Step 0: from templates/power_on.yaml, at_ms = 0 inherited, cli_hex=0x10 -> 16, cli_enum_name="1" -> item 99!
    CHECK(s.steps[0].file == "scenarios/templates/power_on.yaml");
    CHECK_EQ(s.steps[0].line, std::size_t{20});
    CHECK(s.steps[0].name == "tag_007: set");
    CHECK(s.steps[0].at_ms == std::optional<std::int64_t>{0});
    CHECK(s.steps[0].text == "set Body.level = 16; Door.mode = 1 (99); Door.lamp = true; Body.ratio = 0.25");
    CHECK_EQ(s.steps[0].call_stack.size(), std::size_t{1});
    CHECK(s.steps[0].call_stack[0].file == "scenarios/main.yaml");
    CHECK_EQ(s.steps[0].call_stack[0].line, std::size_t{4});
    CHECK(s.steps[0].call_stack[0].name == "call one");
    CHECK_EQ(s.steps[0].call_stack[0].params.size(), std::size_t{5});
    // cli_enum_name passed via from_cli to type: string normalized quoted=true.
    CHECK(s.steps[0].call_stack[0].params[1].name == "gear_mode");
    CHECK(s.steps[0].call_stack[0].params[1].quoted == true);
    // flag used TemplateDefault.
    CHECK(s.steps[0].call_stack[0].params[2].name == "flag");
    CHECK(s.steps[0].call_stack[0].params[2].source == ParamSource::TemplateDefault);

    // Step 1: after_ms = 20 inside power_on.yaml
    CHECK(s.steps[1].after_ms == 20);
    CHECK(s.steps[1].at_ms == std::nullopt);

    // Step 2: nested 2-deep call: caller after_ms 50 + outer after_ms 10 + inner after_ms 15 = 75!
    CHECK(s.steps[2].file == "scenarios/common/inner.yaml");
    CHECK(s.steps[2].name == "nested_on");
    CHECK_EQ(s.steps[2].after_ms, std::int64_t{75});
    CHECK_EQ(s.steps[2].call_stack.size(), std::size_t{2});
    CHECK(s.steps[2].call_stack[0].file == "scenarios/main.yaml");
    CHECK(s.steps[2].call_stack[0].name == "call nested");
    CHECK(s.steps[2].call_stack[1].file == "scenarios/templates/nested_outer.yaml");
    CHECK(s.steps[2].call_stack[1].name == "outer on");

    // Step 3: wave points file inside template resolved ../traces/curve.csv relative to templates/.
    CHECK(s.steps[3].file == "scenarios/templates/nested_outer.yaml");
    CHECK_EQ(s.steps[3].motions.size(), std::size_t{1});
}

TEST_CASE(scenario_template_scoping_type_checks_and_errors)
{
    std::map<std::string, std::string> files;
    ScenarioContext ctx;
    ctx.scenario_file = "scenarios/s.yaml";
    ctx.read_template = [&](const std::string& p, std::string& prob) -> std::optional<std::string> {
        if (const auto it = files.find(p); it != files.end())
        {
            return it->second;
        }
        prob = "does not exist";
        return std::nullopt;
    };
    ctx.read_file = ctx.read_template;
    const auto run_check = [&](const std::string& yaml) { return read_scenario(yaml, catalog(), ctx); };

    // 1. Lexical isolation: outer scenario/CLI params do NOT leak into templates.
    files["templates/leak.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - set: { Body.level: \"${outer_val}\" }\n";
    {
        ScenarioContext c2 = ctx;
        c2.params = {ParamValue{"outer_val", "10", false, ParamSource::CommandLine, 0, true}};
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/leak.yaml\n", catalog(), c2);
        CHECK(lines(r.findings).find("E 3 scenario-param: ${outer_val} has no value") != std::string::npos);
        CHECK(lines(r.findings).find("parameters") != std::string::npos);
        CHECK(!r.params_incomplete);
        CHECK(!r.usage_errors.empty()); // outer_val was never used in caller scope!
    }

    // 2. Template passed as root scenario -> not-a-scenario; scenario passed as template -> not-a-template.
    CHECK(lines(run_check("vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: 1 }\n").findings)
              .find("not-a-scenario") != std::string::npos);
    files["templates/is_scenario.yaml"] = "vehicle_sil_scenario: 2\nsteps:\n  - set: { Body.level: 1 }\n";
    CHECK(lines(run_check(kHead + "  - template: templates/is_scenario.yaml\n").findings)
              .find("not-a-template") != std::string::npos);

    // 3. Call-site errors: ${...} in template path, parameters: typo hint, params: on non-template step.
    CHECK(lines(run_check(kHead + "  - template: \"templates/${x}.yaml\"\n").findings).find("scenario-param") != std::string::npos);
    CHECK(lines(run_check(kHead + "  - template: templates/leak.yaml\n    parameters: { a: 1 }\n").findings)
              .find("unknown key 'parameters': pass template arguments with 'params:'") != std::string::npos);
    CHECK(lines(run_check(kHead + "  - set: { Body.level: 1 }\n    params: { a: 1 }\n").findings)
              .find("params goes with template, not with set") != std::string::npos);

    // 4. ParameterDef errors: missing type, empty {}, null, default/values mismatch.
    files["templates/bad_defs.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  a: {}\n"
        "  b:\n"
        "  c: { default: 1 }\n"
        "  d: { type: integer, default: 1.5 }\n"
        "  e: { type: integer, values: [1, 2], default: 3 }\n"
        "steps:\n  - set: { Body.level: 1 }\n";
    {
        const std::string errs = lines(run_check(kHead + "  - template: templates/bad_defs.yaml\n").findings);
        CHECK(errs.find("an empty mapping") != std::string::npos);
        CHECK(errs.find("not empty") != std::string::npos);
        CHECK(errs.find("needs type") != std::string::npos);
        CHECK(errs.find("type: integer") != std::string::npos);
        CHECK(errs.find("not one of its allowed values") != std::string::npos);
    }

    // 5. type: string rejects YAML 1.2 non-string literals unless quoted or from_cli; millis rejects 0x10.
    files["templates/typed.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  s: { type: string }\n"
        "  ms: { type: integer, default: 0x10 }\n"
        "steps:\n"
        "  - name: \"${s}\"\n"
        "    after_ms: \"${ms}\"\n"
        "    set: { Body.level: 1 }\n";
    for (const char* badLit : {"123", "0x10", "+1", "true", "True", "TRUE", "false", "False", "FALSE"})
    {
        const std::string errs = lines(run_check(
            std::string("vehicle_sil_scenario: 2\nsteps:\n  - template: templates/typed.yaml\n    params: { s: ") + badLit + ", ms: 10 }\n").findings);
        CHECK(errs.find("scenario-param") != std::string::npos);
    }
    for (const char* forbiddenLit : {"0o7", ".inf", ".nan"})
    {
        const std::string errs = lines(run_check(
            std::string("vehicle_sil_scenario: 2\nsteps:\n  - template: templates/typed.yaml\n    params: { s: ") + forbiddenLit + ", ms: 10 }\n").findings);
        CHECK(errs.find("yaml-number-spelling") != std::string::npos);
    }
    for (const char* nullLit : {"~", "null"})
    {
        const std::string errs = lines(run_check(
            std::string("vehicle_sil_scenario: 2\nsteps:\n  - template: templates/typed.yaml\n    params: { s: ") + nullLit + ", ms: 10 }\n").findings);
        CHECK(errs.find(std::string("not '") + nullLit + "'") != std::string::npos);
    }
    // Hex default 0x10 accepted by type: integer and by millis() (after_ms) under YAML 1.2 Core.
    {
        const ScenarioRead hexOk = run_check("vehicle_sil_scenario: 2\nsteps:\n  - template: templates/typed.yaml\n    params: { s: ok }\n");
        CHECK(hexOk.scenario.has_value());
        CHECK_EQ(hexOk.scenario->steps[0].after_ms, std::int64_t{16});
    }

    // 6. Template syntax error attributed to template file:line with Finding::detail call_stack.
    files["templates/bad_syntax.yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: [1 }\n";
    {
        const ScenarioRead r = run_check(kHead + "  - name: bad call\n    template: templates/bad_syntax.yaml\n");
        CHECK(!r.findings.empty());
        CHECK(r.findings[0].code == "yaml-syntax");
        CHECK(r.findings[0].file == "scenarios/templates/bad_syntax.yaml");
        CHECK(r.findings[0].detail.find("called from: scenarios/s.yaml:3 (step 'bad call')") != std::string::npos);
    }

    // 7. InheritedTiming at_ms inside template & end_known_ = false on expansion failure.
    files["templates/abs.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - at_ms: 50\n"
        "    set: { Body.level: 1 }\n";
    {
        const std::string errs = lines(run_check(kHead + "  - at_ms: 100\n    template: templates/abs.yaml\n").findings);
        CHECK(errs.find("before the template call's at_ms (100 ms)") != std::string::npos);
        CHECK(errs.find("inside a template, at_ms is still the scenario's absolute time") != std::string::npos);
    }

    // 8. Cycle, depth (> 16), step count (> 10,000), and sandboxed .. path escape.
    files["templates/cyc_a.yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n  - template: cyc_b.yaml\n";
    files["templates/cyc_b.yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n  - template: cyc_a.yaml\n";
    CHECK(lines(run_check(kHead + "  - template: templates/cyc_a.yaml\n").findings).find("scenario-template-cycle") != std::string::npos);

    files["templates/escape.yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n  - template: ../../secret.yaml\n";
    CHECK(lines(run_check(kHead + "  - template: templates/escape.yaml\n").findings).find("scenario-template-file") != std::string::npos);

    files["templates/root_csv_escape.yaml"] =
        "vehicle_sil_scenario_template: 2\nsteps:\n  - wave: { Body.level: { points: { file: ../../secret.csv, value: level } } }\n";
    CHECK(lines(run_check(kHead + "  - template: templates/root_csv_escape.yaml\n").findings).find("scenario-points-file") != std::string::npos);

    // Depth 17 triggers scenario-template-depth.
    for (int d = 1; d <= 17; ++d)
    {
        const std::string next = d < 17 ? "  - template: d" + std::to_string(d + 1) + ".yaml\n" : "  - set: { Body.level: 1 }\n";
        files["templates/d" + std::to_string(d) + ".yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n" + next;
    }
    CHECK(lines(run_check(kHead + "  - template: templates/d1.yaml\n").findings).find("scenario-template-depth") != std::string::npos);

    // Binary tree depth 14 (> 10,000 steps) triggers scenario-template-steps.
    files["templates/leaf.yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: 1 }\n";
    for (int d = 1; d <= 14; ++d)
    {
        const std::string child = d == 14 ? "leaf.yaml" : "b" + std::to_string(d + 1) + ".yaml";
        files["templates/b" + std::to_string(d) + ".yaml"] =
            "vehicle_sil_scenario_template: 2\nsteps:\n  - template: " + child + "\n  - template: " + child + "\n";
    }
    CHECK(lines(run_check(kHead + "  - template: templates/b1.yaml\n").findings).find("scenario-template-steps") != std::string::npos);

    // 9. Dithers inside templates carry Finding::detail call_stack and ScenarioOverlay::file.
    files["templates/dither.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - name: add dither\n"
        "    dither: { Body.level: { square: { amplitude: 5, period_ms: 80 } } }\n"
        "  - set: { Body.level: 98 }\n";
    {
        const ScenarioRead r = run_check(kDitherHead + "steps:\n  - name: call dither\n    template: templates/dither.yaml\n");
        const auto dIt = std::find_if(r.findings.begin(), r.findings.end(),
                                      [](const Finding& f) { return f.code == "scenario-dither-range"; });
        CHECK(dIt != r.findings.end());
        CHECK(dIt->file == "scenarios/templates/dither.yaml");
        CHECK(dIt->detail.find("called from: scenarios/s.yaml:3 (step 'call dither')") != std::string::npos);
    }

    // 10. --param passed to a failing template call surfaces the template error, not a false usage error.
    {
        ScenarioContext c2 = ctx;
        c2.params = {ParamValue{"cli_param", "50", false, ParamSource::CommandLine, 0, true}};

        const ScenarioRead missing = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/missing.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(missing.params_incomplete);
        CHECK(missing.usage_errors.empty());
        CHECK(lines(missing.findings).find("scenario-template-file") != std::string::npos);

        files["templates/cyc_param_a.yaml"] =
            "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer }\nsteps:\n  - template: cyc_param_b.yaml\n";
        files["templates/cyc_param_b.yaml"] =
            "vehicle_sil_scenario_template: 2\nsteps:\n  - template: cyc_param_a.yaml\n    params: { throttle: 10 }\n";
        const ScenarioRead cyclic = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/cyc_param_a.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(cyclic.params_incomplete);
        CHECK(cyclic.usage_errors.empty());
        CHECK(lines(cyclic.findings).find("scenario-template-cycle") != std::string::npos);

        // Also when cyc_a.yaml declares no params and caller passes unknown param referencing ${cli_param},
        // scenario-param is surfaced instead of a false usage error.
        const ScenarioRead unknownArg = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/cyc_a.yaml\n    params: { unknown_arg: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(unknownArg.params_incomplete);
        CHECK(unknownArg.usage_errors.empty());
        CHECK(lines(unknownArg.findings).find("scenario-param") != std::string::npos);

        const ScenarioRead badSyntax = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/bad_syntax.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(badSyntax.params_incomplete);
        CHECK(badSyntax.usage_errors.empty());
        CHECK(lines(badSyntax.findings).find("syntax:") != std::string::npos);

        const ScenarioRead tooManySteps = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/b1.yaml\n  - template: templates/leaf.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(tooManySteps.params_incomplete);
        CHECK(tooManySteps.usage_errors.empty());
        CHECK(lines(tooManySteps.findings).find("scenario-template-steps") != std::string::npos);

        const ScenarioRead mixedAction = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/leaf.yaml\n    set: { Body.level: 1 }\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(mixedAction.params_incomplete);
        CHECK(mixedAction.usage_errors.empty());
        CHECK(lines(mixedAction.findings).find("a step does one thing") != std::string::npos);

        files["templates/empty_steps.yaml"] =
            "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer }\nsteps: []\n";
        const ScenarioRead emptyTplSteps = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/empty_steps.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(emptyTplSteps.params_incomplete);
        CHECK(emptyTplSteps.usage_errors.empty());
        CHECK(lines(emptyTplSteps.findings).find("an empty list") != std::string::npos);

        files["templates/bad_desc_val.yaml"] =
            "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer, description: 123 }\nsteps:\n  - set: { Body.level: 1 }\n";
        const ScenarioRead badTplDesc = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/bad_desc_val.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(badTplDesc.params_incomplete);
        CHECK(badTplDesc.usage_errors.empty());
        CHECK(lines(badTplDesc.findings).find("description of parameter 'throttle' must be a text") != std::string::npos);

        files["templates/missing_type.yaml"] =
            "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { default: 1 }\nsteps:\n  - set: { Body.level: 1 }\n";
        const ScenarioRead missingTplType = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/missing_type.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(missingTplType.params_incomplete);
        CHECK(missingTplType.usage_errors.empty());
        CHECK(lines(missingTplType.findings).find("missing-key:") != std::string::npos);

        files["templates/unknown_tpl_key.yaml"] =
            "vehicle_sil_scenario_template: 2\nonly: [small]\nsteps:\n  - set: { Body.level: 1 }\n";
        const ScenarioRead unknownTplKey = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/unknown_tpl_key.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(unknownTplKey.params_incomplete);
        CHECK(unknownTplKey.usage_errors.empty());
        CHECK(lines(unknownTplKey.findings).find("unknown-key:") != std::string::npos);

        files["templates/dup_tpl_key.yaml"] =
            "vehicle_sil_scenario_template: 2\nname: a\nname: b\nsteps:\n  - set: { Body.level: 1 }\n";
        const ScenarioRead dupTplKey = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/dup_tpl_key.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(dupTplKey.params_incomplete);
        CHECK(dupTplKey.usage_errors.empty());
        CHECK(lines(dupTplKey.findings).find("duplicate-key:") != std::string::npos);

        const ScenarioRead nullTpl = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: null\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(nullTpl.params_incomplete);
        CHECK(nullTpl.usage_errors.empty());
        CHECK(lines(nullTpl.findings).find("template must be a template file path") != std::string::npos);

        const ScenarioRead paramsOnSet = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Body.level: 1 }\n    params: { throttle: \"${cli_param}\" }\n",
            catalog(), c2);
        CHECK(paramsOnSet.params_incomplete);
        CHECK(paramsOnSet.usage_errors.empty());
        CHECK(lines(paramsOnSet.findings).find("params goes with template") != std::string::npos);

        const ScenarioRead rootSyntax = read_scenario("vehicle_sil_scenario: 2\nsteps:\n  - set: [1\n", catalog(), c2);
        CHECK(rootSyntax.params_incomplete);
        CHECK(rootSyntax.usage_errors.empty());
        CHECK(lines(rootSyntax.findings).find("syntax:") != std::string::npos);

        const ScenarioRead utf16 = read_scenario(std::string("\xFF\xFEvehicle_sil_scenario: 2\n", 26), catalog(), c2);
        CHECK(utf16.params_incomplete);
        CHECK(utf16.usage_errors.empty());
        CHECK(lines(utf16.findings).find("encoding:") != std::string::npos);

        // When load_template() and read_template_call_params() succeed, an error inside the template body
        // or on a non-template step keeps params_incomplete == false so genuinely unused --param is caught.
        files["templates/body_bad_time.yaml"] =
            "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer }\nsteps:\n"
            "  - at_ms: \"bad\"\n    set: { Body.level: \"${throttle}\" }\n";
        const ScenarioRead bodyBadTime = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/body_bad_time.yaml\n    params: { throttle: 10 }\n",
            catalog(), c2);
        CHECK(!bodyBadTime.params_incomplete);
        CHECK(!bodyBadTime.usage_errors.empty());

        const ScenarioRead badTime = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: \"bad\"\n    set: { Body.level: 1 }\n", catalog(), c2);
        CHECK(!badTime.params_incomplete);
        CHECK(!badTime.usage_errors.empty());

        files["templates/healthy_param.yaml"] =
            "vehicle_sil_scenario_template: 2\nparameters:\n  throttle: { type: integer }\nsteps:\n"
            "  - set: { Body.level: \"${throttle}\" }\n";
        const ScenarioRead healthyUnused = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/healthy_param.yaml\n    params: { throttle: 10 }\n",
            catalog(), c2);
        CHECK(!healthyUnused.params_incomplete);
        CHECK(!healthyUnused.usage_errors.empty());
    }

    // 11. ParameterDef.description accepts quoted/unquoted text and rejects unquoted YAML 1.2 non-string literals.
    files["templates/desc_ok.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  a: { type: integer, default: 1, description: \"123\" }\n"
        "  b: { type: integer, default: 2, description: hello world }\n"
        "steps:\n  - set: { Body.level: 1 }\n";
    CHECK(lines(run_check(kHead + "  - template: templates/desc_ok.yaml\n").findings).empty());

    for (const char* badDesc : {"123", "true", "0x10", "null", "[]"})
    {
        files["templates/desc_bad.yaml"] =
            std::string("vehicle_sil_scenario_template: 2\nparameters:\n  a: { type: integer, default: 1, description: ") +
            badDesc + " }\nsteps:\n  - set: { Body.level: 1 }\n";
        const std::string errs = lines(run_check(kHead + "  - template: templates/desc_bad.yaml\n").findings);
        CHECK(errs.find("description of parameter 'a' must be a text") != std::string::npos);
    }
    {
        files["templates/desc_bad.yaml"] =
            "vehicle_sil_scenario_template: 2\nparameters:\n  a: { type: integer, default: 1, description: .inf }\n"
            "steps:\n  - set: { Body.level: 1 }\n";
        const std::string errs = lines(run_check(kHead + "  - template: templates/desc_bad.yaml\n").findings);
        CHECK(errs.find("yaml-number-spelling") != std::string::npos);
    }
}

TEST_CASE(scenario_tier5_adversarial_template_boundaries_and_dithers)
{
    std::map<std::string, std::string> files;
    ScenarioContext ctx;
    ctx.scenario_file = "scenarios/s.yaml";
    ctx.read_template = [&](const std::string& p, std::string& prob) -> std::optional<std::string> {
        if (const auto it = files.find(p); it != files.end())
        {
            return it->second;
        }
        prob = "does not exist";
        return std::nullopt;
    };
    ctx.read_file = ctx.read_template;
    const auto run_check = [&](const std::string& yaml, ScenarioContext custom) { return read_scenario(yaml, catalog(), custom); };

    // Gap 1: Repeated broken template call emits 1 syntax finding (no duplicate/crash) and keeps params_incomplete == true;
    // plus malformed template AST variants (NUL, UTF-16 BOM, comment-only, sequence root, anchor/alias, multi-doc ---).
    files["templates/bad_syntax.yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: [1 }\n";
    {
        ScenarioContext c2 = ctx;
        c2.params = {ParamValue{"cli_param", "50", false, ParamSource::CommandLine, 0, true}};
        const ScenarioRead rep = run_check(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - template: templates/bad_syntax.yaml\n    params: { throttle: \"${cli_param}\" }\n"
            "  - template: templates/bad_syntax.yaml\n    params: { throttle: \"${cli_param}\" }\n",
            c2);
        CHECK(rep.params_incomplete);
        CHECK(rep.usage_errors.empty());
        const auto syntaxCount = std::count_if(rep.findings.begin(), rep.findings.end(),
                                               [](const Finding& f) { return f.code == "yaml-syntax"; });
        CHECK_EQ(syntaxCount, 1);
    }
    files["templates/nul.yaml"] = std::string("vehicle_sil_scenario_template: 2\nsteps:\0\n", 42);
    CHECK(lines(run_check(kHead + "  - template: templates/nul.yaml\n", ctx).findings).find("encoding:") != std::string::npos);

    files["templates/utf16.yaml"] = std::string("\xFF\xFEvehicle_sil_scenario_template: 2\n", 35);
    CHECK(lines(run_check(kHead + "  - template: templates/utf16.yaml\n", ctx).findings).find("encoding:") != std::string::npos);

    files["templates/comment_only.yaml"] = "# just a comment\n";
    CHECK(lines(run_check(kHead + "  - template: templates/comment_only.yaml\n", ctx).findings).find("not-a-template:") !=
          std::string::npos);

    files["templates/list_root.yaml"] = "- set: { Body.level: 1 }\n";
    CHECK(lines(run_check(kHead + "  - template: templates/list_root.yaml\n", ctx).findings).find("not-a-template:") !=
          std::string::npos);

    files["templates/anchor.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - set: &a { Body.level: 1 }\n"
        "  - set: *a\n";
    CHECK(lines(run_check(kHead + "  - template: templates/anchor.yaml\n", ctx).findings).find("yaml-syntax:") !=
          std::string::npos);

    files["templates/multi_doc.yaml"] =
        "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: 1 }\n---\nvehicle_sil_scenario_template: 2\n";
    CHECK(lines(run_check(kHead + "  - template: templates/multi_doc.yaml\n", ctx).findings).find("yaml-syntax:") !=
          std::string::npos);

    // Gap 2: Exact boundaries kMaxTemplateDepth (16 pass vs 17 fail), kMaxExpandedSteps (10,000 pass vs 10,001 fail),
    // ./self.yaml cycle normalization, and root templates/../templates/leaf.yaml rejection.
    for (int d = 1; d <= 17; ++d)
    {
        const std::string next = d < 17 ? "  - template: depth_" + std::to_string(d + 1) + ".yaml\n" : "  - set: { Body.level: 1 }\n";
        files["templates/depth_" + std::to_string(d) + ".yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n" + next;
    }
    {
        const ScenarioRead depth16 = run_check(kHead + "  - template: templates/depth_2.yaml\n", ctx);
        CHECK(depth16.scenario.has_value());
        CHECK(lines(depth16.findings).empty());
        CHECK_EQ(depth16.scenario->steps.size(), std::size_t{1});

        const ScenarioRead depth17 = run_check(kHead + "  - template: templates/depth_1.yaml\n", ctx);
        CHECK(!depth17.scenario.has_value());
        CHECK(lines(depth17.findings).find("scenario-template-depth:") != std::string::npos);
    }
    {
        std::string hundredSteps = "vehicle_sil_scenario_template: 2\nsteps:\n";
        for (int s = 0; s < 100; ++s)
        {
            hundredSteps += "  - set: { Body.level: 1 }\n";
        }
        files["templates/hundred.yaml"] = hundredSteps;
        files["templates/one.yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: 1 }\n";
        std::string tenK = kHead;
        for (int c = 0; c < 100; ++c)
        {
            tenK += "  - template: templates/hundred.yaml\n";
        }
        const ScenarioRead pass10k = run_check(tenK, ctx);
        CHECK(pass10k.scenario.has_value());
        CHECK_EQ(pass10k.scenario->steps.size(), std::size_t{10000});

        const ScenarioRead fail10001 = run_check(tenK + "  - template: templates/one.yaml\n", ctx);
        CHECK(!fail10001.scenario.has_value());
        CHECK(lines(fail10001.findings).find("scenario-template-steps:") != std::string::npos);
    }
    files["templates/self_dot.yaml"] = "vehicle_sil_scenario_template: 2\nsteps:\n  - template: ./self_dot.yaml\n";
    CHECK(lines(run_check(kHead + "  - template: templates/self_dot.yaml\n", ctx).findings).find("scenario-template-cycle:") !=
          std::string::npos);
    CHECK(lines(run_check(kHead + "  - template: templates/../templates/one.yaml\n", ctx).findings)
              .find("scenario-template-file:") != std::string::npos);

    // Gap 3: InheritedTiming mixed at_ms: 100 -> after_ms: 20 -> at_ms: 110 rejection,
    // and nested wait_until wait_file_ attribution.
    files["templates/mixed_time.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - after_ms: 20\n"
        "    set: { Body.level: 1 }\n"
        "  - at_ms: 110\n"
        "    set: { Body.level: 2 }\n";
    {
        const std::string errs = lines(run_check(kHead + "  - at_ms: 100\n    template: templates/mixed_time.yaml\n", ctx).findings);
        CHECK(errs.find("scenario-time:") != std::string::npos);
        CHECK(errs.find("at_ms is 110, before the end of the step before it (120 ms)") != std::string::npos);
        CHECK(errs.find("inside a template, at_ms is still the scenario's absolute time") != std::string::npos);
    }
    files["templates/wait_outer.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - wait_until: { Engine.speed: 50 }\n"
        "    timeout_ms: 100\n"
        "  - template: wait_inner.yaml\n";
    files["templates/wait_inner.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    set: { Body.level: 1 }\n";
    {
        const std::string errs = lines(run_check(kHead + "  - template: templates/wait_outer.yaml\n", ctx).findings);
        CHECK(errs.find("scenario-time:") != std::string::npos);
        CHECK(errs.find("scenarios/templates/wait_outer.yaml:3") != std::string::npos);
    }

    // Gap 4: skipped_wave_ms() with ${param} in points.file inside an absent: true template step + 0-row CSV safe handling.
    files["traces/ok.csv"] = "time,level\n0,10\n50,20\n";
    files["traces/empty_rows.csv"] = "time,level\n";
    files["templates/skip_csv.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  f: { type: string }\n"
        "  end_t: { type: integer }\n"
        "steps:\n"
        "  - wave: { Door.absent: { points: { file: \"${f}\", value: level } } }\n"
        "  - at_ms: \"${end_t}\"\n"
        "    expect: { Body.level: 0 }\n";
    {
        ScenarioCatalog skipCat = catalog();
        skipCat[1].absent.push_back("absent");
        ScenarioContext skipCtx = ctx;
        skipCtx.variant = "small";
        const std::string errs = lines(read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/skip_csv.yaml\n"
            "    params: { f: ../traces/ok.csv, end_t: 40 }\n",
            skipCat, skipCtx).findings);
        CHECK(errs.find("scenario-time:") != std::string::npos);
        CHECK(errs.find("50 ms") != std::string::npos);

        const ScenarioRead okEmpty = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/skip_csv.yaml\n"
            "    params: { f: ../traces/empty_rows.csv, end_t: 40 }\n",
            skipCat, skipCtx);
        CHECK(okEmpty.scenario.has_value());
        CHECK(!okEmpty.scenario->steps[0].skipped.empty());
        CHECK_EQ(okEmpty.scenario->steps[0].skipped_ms, std::int64_t{0});
    }

    // Gap 5: from_cli -> outer type: string -> nested type: integer non-coercion (quoted = true preserved),
    // and param_values_equal() numeric/hex equivalence (1e0 vs values: [1.0], 16 vs values: [0x10]).
    files["templates/need_int.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n  n: { type: integer }\n"
        "steps:\n  - set: { Body.level: \"${n}\" }\n";
    files["templates/str_to_int.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n  s: { type: string }\n"
        "steps:\n"
        "  - template: need_int.yaml\n"
        "    params: { n: \"${s}\" }\n";
    {
        ScenarioContext cliCtx = ctx;
        cliCtx.params = {ParamValue{"cli_num", "1", false, ParamSource::CommandLine, 0, true}};
        const ScenarioRead rejected = run_check(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/str_to_int.yaml\n"
            "    params: { s: \"${cli_num}\" }\n",
            cliCtx);
        CHECK(!rejected.scenario.has_value());
        CHECK(lines(rejected.findings).find("write the integer without quotes") != std::string::npos);
    }
    files["templates/values_eq.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  n: { type: number, values: [1.0, 2.5] }\n"
        "  i: { type: integer, values: [0x10] }\n"
        "steps:\n  - set: { Body.ratio: \"${n}\", Body.level: \"${i}\" }\n";
    {
        const ScenarioRead eqOk = run_check(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/values_eq.yaml\n    params: { n: 1e0, i: 16 }\n",
            ctx);
        CHECK(eqOk.scenario.has_value());
        CHECK(lines(eqOk.findings).empty());
    }

    // Gap 7 + Bug A-3: check_dithers() multi-call template (file, line) formatting.
    files["templates/dither_dup.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n  v: { type: integer }\n"
        "steps:\n  - set: { Body.level: \"${v}\" }\n";
    files["templates/dither_other.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n  v: { type: integer }\n"
        "steps:\n  - set: { Body.level: \"${v}\" }\n";
    {
        const std::string ditherInput =
            "inputs:\n  Body.level: { dither: { square: { amplitude: 5, period_ms: 80 } } }\nsteps:\n";
        const ScenarioRead sameLine = run_check(
            kDitherHead + ditherInput +
                "  - template: templates/dither_dup.yaml\n    params: { v: 98 }\n"
                "  - template: templates/dither_dup.yaml\n    params: { v: 99 }\n",
            ctx);
        const auto it = std::find_if(sameLine.findings.begin(), sameLine.findings.end(),
                                     [](const Finding& f) { return f.code == "scenario-dither-range"; });
        CHECK(it != sameLine.findings.end());
        CHECK(it->message.find("on the 98 of scenarios/templates/dither_dup.yaml:5") != std::string::npos);
        CHECK(it->message.find("; so on 1 other value.") != std::string::npos);
        CHECK(it->message.find("(line scenarios/templates/dither_dup.yaml:5)") == std::string::npos);

        const ScenarioRead diffFile = run_check(
            kDitherHead + ditherInput +
                "  - template: templates/dither_dup.yaml\n    params: { v: 98 }\n"
                "  - template: templates/dither_other.yaml\n    params: { v: 99 }\n",
            ctx);
        const auto it2 = std::find_if(diffFile.findings.begin(), diffFile.findings.end(),
                                      [](const Finding& f) { return f.code == "scenario-dither-range"; });
        CHECK(it2 != diffFile.findings.end());
        CHECK(it2->message.find("; so on 1 other value (scenarios/templates/dither_other.yaml:5).") != std::string::npos);
        CHECK(it2->message.find("(line scenarios/templates/") == std::string::npos);
    }
}

TEST_CASE(scenario_invalid_cached_template_reports_error_at_every_call_site)
{
    std::map<std::string, std::string> files;
    files["templates/bad_syntax.yaml"] = "vehicle_sil_scenario_template: 2\nsteps: [unclosed\n";
    files["templates/bad_schema.yaml"] = "vehicle_sil_scenario_template: 2\nsteps: []\n";
    int readsSyntax = 0;
    int readsSchema = 0;

    ScenarioContext ctx;
    ctx.scenario_file = "scenarios/main.yaml";
    ctx.read_template = [&](const std::string& path, std::string& problem) -> std::optional<std::string> {
        if (path == "templates/bad_syntax.yaml")
        {
            ++readsSyntax;
        }
        else if (path == "templates/bad_schema.yaml")
        {
            ++readsSchema;
        }
        const auto it = files.find(path);
        if (it == files.end())
        {
            problem = "not found";
            return std::nullopt;
        }
        return it->second;
    };

    const std::string syntaxScenario =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - template: templates/bad_syntax.yaml\n"
        "  - template: templates/bad_syntax.yaml\n";
    const ScenarioRead r1 = read_scenario(syntaxScenario, catalog(), ctx);
    CHECK(!r1.scenario.has_value());
    CHECK_EQ(readsSyntax, 1);
    CHECK_EQ(r1.findings.size(), std::size_t{2});
    CHECK(r1.findings[0].code == "yaml-syntax");
    CHECK(r1.findings[0].file == "scenarios/templates/bad_syntax.yaml");
    CHECK(r1.findings[1].code == "scenario-template-file");
    CHECK(r1.findings[1].file.empty());
    CHECK_EQ(r1.findings[1].line, std::size_t{4});
    CHECK(r1.findings[1].message.find("templates/bad_syntax.yaml") != std::string::npos);
    CHECK(r1.findings[1].message.find("syntax") != std::string::npos);

    const std::string schemaScenario =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - template: templates/bad_schema.yaml\n"
        "  - template: templates/bad_schema.yaml\n"
        "  - template: templates/bad_schema.yaml\n";
    const ScenarioRead r2 = read_scenario(schemaScenario, catalog(), ctx);
    CHECK(!r2.scenario.has_value());
    CHECK_EQ(readsSchema, 1);
    CHECK_EQ(r2.findings.size(), std::size_t{3});
    CHECK(r2.findings[0].code == "value");
    CHECK(r2.findings[0].file == "scenarios/templates/bad_schema.yaml");
    CHECK(r2.findings[1].code == "scenario-template-file");
    CHECK_EQ(r2.findings[1].line, std::size_t{4});
    CHECK(r2.findings[2].code == "scenario-template-file");
    CHECK_EQ(r2.findings[2].line, std::size_t{5});
}

TEST_CASE(scenario_template_paths_normalize_windows_backslashes)
{
    ScenarioContext ctx;
    ctx.scenario_file = "scenarios\\nested\\main.yaml";
    ctx.read_template = [](const std::string& path, std::string& problem) -> std::optional<std::string> {
        if (path == "templates/step.yaml")
        {
            return "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: 10 }\n";
        }
        problem = "missing";
        return std::nullopt;
    };
    const ScenarioRead r = read_scenario(
        "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/step.yaml\n", catalog(), ctx);
    CHECK(r.scenario.has_value());
    CHECK_EQ(r.scenario->steps.size(), std::size_t{1});
    CHECK(r.scenario->steps[0].file == "scenarios/nested/templates/step.yaml");
    CHECK(r.scenario->steps[0].file.find('\\') == std::string::npos);
}

TEST_CASE(scenario_template_multiple_calls_isolation_timing_hex_and_quoting)
{
    std::map<std::string, std::string> files;
    files["templates/set_lvl.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  target: { type: integer }\n"
        "steps:\n"
        "  - set: { Body.level: \"${target}\" }\n";
    files["templates/timed.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - set: { Body.level: 40 }\n"
        "  - after_ms: 20\n"
        "    set: { Body.level: 60 }\n";
    files["templates/default_wait.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  timeout_ms: { type: integer, default: 200 }\n"
        "steps:\n"
        "  - wait_until: { Body.body.speed: { ge: 100 } }\n"
        "    timeout_ms: \"${timeout_ms}\"\n";
    files["templates/bad_wave.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - wave:\n"
        "      Body.level: { square: { low: 0, high: 999, period_ms: 40 }, for_ms: 80 }\n";
    files["templates/typed_args.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  i: { type: integer }\n"
        "  n: { type: number }\n"
        "  b: { type: boolean }\n"
        "steps:\n"
        "  - set: { Body.level: \"${i}\", Body.ratio: \"${n}\", Door.lamp: \"${b}\" }\n";

    ScenarioContext ctx;
    ctx.scenario_file = "scenarios/main.yaml";
    ctx.read_template = [&](const std::string& path, std::string& problem) -> std::optional<std::string> {
        const auto it = files.find(path);
        if (it == files.end())
        {
            problem = "missing";
            return std::nullopt;
        }
        return it->second;
    };

    // 1. Multiple invocations of the same template with different arguments do not interfere.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - template: templates/set_lvl.yaml\n"
            "    params: { target: 30 }\n"
            "  - after_ms: 20\n"
            "    template: templates/set_lvl.yaml\n"
            "    params: { target: 70 }\n",
            catalog(), ctx);
        CHECK(r.scenario.has_value());
        CHECK_EQ(r.scenario->steps.size(), std::size_t{2});
        CHECK(std::get<std::int64_t>(r.scenario->steps[0].writes[0].value) == 30);
        CHECK(std::get<std::int64_t>(r.scenario->steps[1].writes[0].value) == 70);
    }

    // 2. Inherited timing equivalence between template call with at_ms and inline steps.
    {
        const ScenarioRead tplRead = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 100\n"
            "    template: templates/timed.yaml\n"
            "  - after_ms: 30\n"
            "    set: { Body.level: 80 }\n",
            catalog(), ctx);
        const ScenarioRead inlineRead = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 100\n"
            "    set: { Body.level: 40 }\n"
            "  - after_ms: 20\n"
            "    set: { Body.level: 60 }\n"
            "  - after_ms: 30\n"
            "    set: { Body.level: 80 }\n",
            catalog(), ctx);
        CHECK(tplRead.scenario.has_value() && inlineRead.scenario.has_value());
        World w1, w2;
        const ScenarioRun runTpl = w1.run(*tplRead.scenario);
        const ScenarioRun runInline = w2.run(*inlineRead.scenario);
        CHECK(runTpl.over_at == runInline.over_at);
        CHECK_EQ(runTpl.steps.size(), runInline.steps.size());
        for (std::size_t i = 0; i < runTpl.steps.size(); ++i)
        {
            CHECK(runTpl.steps[i].start == runInline.steps[i].start);
            CHECK(runTpl.steps[i].at == runInline.steps[i].at);
            CHECK(runTpl.steps[i].end == runInline.steps[i].end);
        }
    }

    // 3. Strict lexical isolation: outer params do not override template default unless passed explicitly.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { timeout_ms: 999 }\n"
            "steps:\n"
            "  - template: templates/default_wait.yaml\n"
            "  - template: templates/default_wait.yaml\n"
            "    params: { timeout_ms: \"${timeout_ms}\" }\n",
            catalog(), ctx);
        CHECK(r.scenario.has_value());
        CHECK_EQ(r.scenario->steps.size(), std::size_t{2});
        CHECK(r.scenario->steps[0].within_ms == std::optional<std::int64_t>(200));
        CHECK(r.scenario->steps[1].within_ms == std::optional<std::int64_t>(999));
    }

    // 4. Mixed direct -> template -> direct steps keep provenance and cumulative times (10, 40, 60).
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    set: { Body.level: 10 }\n"
            "  - after_ms: 30\n"
            "    template: templates/set_lvl.yaml\n"
            "    params: { target: 40 }\n"
            "  - after_ms: 20\n"
            "    set: { Body.level: 60 }\n",
            catalog(), ctx);
        CHECK(r.scenario.has_value());
        CHECK_EQ(r.scenario->steps.size(), std::size_t{3});
        CHECK(r.scenario->steps[0].file.empty() && r.scenario->steps[0].call_stack.empty());
        CHECK(!r.scenario->steps[1].file.empty() && r.scenario->steps[1].call_stack.size() == 1);
        CHECK(r.scenario->steps[2].file.empty() && r.scenario->steps[2].call_stack.empty());
        World w;
        const ScenarioRun run = w.run(*r.scenario);
        CHECK(run.steps[0].start == std::optional<SimTime>(SimTime{10ms}));
        CHECK(run.steps[1].start == std::optional<SimTime>(SimTime{40ms}));
        CHECK(run.steps[2].start == std::optional<SimTime>(SimTime{60ms}));
    }

    // 5. Wave range error inside template attributes Finding::file and line to template.
    {
        ScenarioContext noPrefix = ctx;
        noPrefix.scenario_file = "main.yaml";
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/bad_wave.yaml\n", catalog(), noPrefix);
        CHECK(!r.scenario.has_value());
        CHECK_EQ(r.findings.size(), std::size_t{1});
        CHECK(r.findings[0].file == "templates/bad_wave.yaml");
        CHECK_EQ(r.findings[0].line, std::size_t{4});
        CHECK(r.findings[0].code == "scenario-value");
    }

    // 6. Hex integer param accepted across all integer fields (including after_ms, timeout_ms, seed);
    //    real literals (1e1, 1.0) remain rejected for integer fields.
    {
        const ScenarioRead okHex = read_scenario(
            "vehicle_sil_scenario: 2\nparams: { h: 0x10 }\nsteps:\n"
            "  - after_ms: \"${h}\"\n    set: { Body.level: \"${h}\" }\n"
            "  - wait_until: { Body.body.speed: 10 }\n    timeout_ms: \"${h}\"\n"
            "  - dither: { Body.level: { noise: { amplitude: 1, hold_ms: 10, seed: \"${h}\" } } }\n",
            catalog(), ctx);
        CHECK(okHex.scenario.has_value());
        CHECK(std::get<std::int64_t>(okHex.scenario->steps[0].writes[0].value) == 16);

        const ScenarioRead badAfter = read_scenario(
            "vehicle_sil_scenario: 2\nparams: { f: 1e1 }\nsteps:\n  - after_ms: \"${f}\"\n    set: { Body.level: 1 }\n",
            catalog(), ctx);
        CHECK(!badAfter.scenario.has_value());
        CHECK(lines(badAfter.findings).find("after_ms must be a whole number") != std::string::npos);

        const ScenarioRead badTimeout = read_scenario(
            "vehicle_sil_scenario: 2\nparams: { f: 1.0 }\nsteps:\n  - wait_until: { Body.body.speed: 10 }\n    timeout_ms: \"${f}\"\n",
            catalog(), ctx);
        CHECK(!badTimeout.scenario.has_value());
        CHECK(lines(badTimeout.findings).find("timeout_ms must be a whole number") != std::string::npos);

        const ScenarioRead badSeed = read_scenario(
            "vehicle_sil_scenario: 2\nparams: { f: 1e2 }\nsteps:\n"
            "  - dither: { Body.level: { noise: { amplitude: 1, hold_ms: 10, seed: \"${f}\" } } }\n",
            catalog(), ctx);
        CHECK(!badSeed.scenario.has_value());
        CHECK(lines(badSeed.findings).find("must be a whole number from 0") != std::string::npos);
    }

    // 7. Numeric and boolean template parameters reject quoted literals while accepting "${ref}" forwarding.
    {
        const ScenarioRead badQuoted = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - template: templates/typed_args.yaml\n"
            "    params: { i: \"30\", n: \"0.5\", b: \"false\" }\n",
            catalog(), ctx);
        CHECK(!badQuoted.scenario.has_value());
        CHECK(lines(badQuoted.findings).find("write the integer without quotes") != std::string::npos);
        CHECK(lines(badQuoted.findings).find("write the number without quotes") != std::string::npos);
        CHECK(lines(badQuoted.findings).find("write true or false without quotes") != std::string::npos);

        const ScenarioRead okRef = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { ri: 30, rn: 0.5, rb: false }\n"
            "steps:\n"
            "  - template: templates/typed_args.yaml\n"
            "    params: { i: \"${ri}\", n: \"${rn}\", b: \"${rb}\" }\n",
            catalog(), ctx);
        CHECK(okRef.scenario.has_value());
        CHECK(std::get<std::int64_t>(okRef.scenario->steps[0].writes[0].value) == 30);
    }
}

TEST_CASE(scenario_nested_template_second_condition_failure_and_paren_filename)
{
    const std::string innerTpl =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  min_speed: { type: integer }\n"
        "steps:\n"
        "  - at_ms: 20\n"
        "    name: check pair\n"
        "    expect:\n"
        "      Body.level: 5\n"
        "      Body.body.speed: { ge: \"${min_speed}\" }\n";
    const std::string outerTpl =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  target: { type: integer }\n"
        "steps:\n"
        "  - name: call inner\n"
        "    template: inner.yaml\n"
        "    params: { min_speed: \"${target}\" }\n";
    const std::string scenText =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - set: { Body.level: 5 }\n"
        "  - name: call outer\n"
        "    template: \"templates/outer (stage 1).yaml\"\n"
        "    params: { target: 999 }\n";

    ScenarioContext ctx;
    ctx.scenario_file = "scenarios/test (cold).yaml";
    ctx.read_template = [&](const std::string& p, std::string& err) -> std::optional<std::string> {
        if (p == "templates/outer (stage 1).yaml")
        {
            return outerTpl;
        }
        if (p == "templates/inner.yaml")
        {
            return innerTpl;
        }
        err = "missing " + p;
        return std::nullopt;
    };
    const ScenarioRead r = read_scenario(scenText, catalog(), ctx);
    CHECK(r.scenario.has_value());
    CHECK(r.findings.empty());

    World world;
    const ScenarioRun run = world.run(*r.scenario);
    CHECK(run.status == ScenarioStatus::Failed);
    CHECK_EQ(run.steps.size(), std::size_t{2});
    CHECK(run.steps[1].file == "scenarios/templates/inner.yaml");
    CHECK_EQ(run.steps[1].line, std::size_t{5});
    CHECK_EQ(run.steps[1].failed_line, std::size_t{9});
    CHECK(run.steps[1].at == std::optional<SimTime>(SimTime{20ms}));
    CHECK_EQ(run.steps[1].call_stack.size(), std::size_t{2});
    CHECK(run.steps[1].call_stack[0].file == "scenarios/test (cold).yaml");
    CHECK_EQ(run.steps[1].call_stack[0].line, std::size_t{4});
    CHECK(run.steps[1].call_stack[1].file == "scenarios/templates/outer (stage 1).yaml");
    CHECK_EQ(run.steps[1].call_stack[1].line, std::size_t{5});

    // Check-time template error also populates structured Finding::call_stack without truncating " (".
    ctx.read_template = [&](const std::string& p, std::string& err) -> std::optional<std::string> {
        if (p == "templates/outer (stage 1).yaml")
        {
            return outerTpl;
        }
        if (p == "templates/inner.yaml")
        {
            return "vehicle_sil_scenario_template: 2\nparameters:\n  min_speed: { type: integer }\nsteps:\n  - bogus_key: 1\n";
        }
        err = "missing";
        return std::nullopt;
    };
    const ScenarioRead bad = read_scenario(scenText, catalog(), ctx);
    CHECK(!bad.scenario);
    const auto errIt = std::find_if(bad.findings.begin(), bad.findings.end(),
                                    [](const config::Finding& f) { return f.code == "unknown-key"; });
    CHECK(errIt != bad.findings.end());
    if (errIt != bad.findings.end())
    {
        CHECK(errIt->file == "scenarios/templates/inner.yaml");
        CHECK_EQ(errIt->call_stack.size(), std::size_t{2});
        CHECK(errIt->call_stack[0].file == "scenarios/test (cold).yaml");
        CHECK(errIt->call_stack[1].file == "scenarios/templates/outer (stage 1).yaml");
        CHECK(config::format_call_site_inline(errIt->call_stack) ==
              "called from scenarios/templates/outer (stage 1).yaml:5, scenarios/test (cold).yaml:4");
    }

    // Caller-site scenario-template-file errors must NOT include a self-referencing caller frame:
    // direct missing/cached-missing/cached-broken/no-reader -> empty call_stack;
    // 1-level nested missing template -> 1-frame call_stack (root only, not outer twice).
    {
        ScenarioContext directCtx;
        directCtx.scenario_file = "scenarios/direct_missing (cold).yaml";
        directCtx.read_template = [](const std::string& p, std::string& err) -> std::optional<std::string> {
            if (p == "templates/broken.yaml")
            {
                return "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: [1 }\n";
            }
            err = "does not exist";
            return std::nullopt;
        };
        const ScenarioRead directRead = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - template: templates/missing.yaml\n"
            "  - template: templates/missing.yaml\n"
            "  - template: templates/broken.yaml\n"
            "  - template: templates/broken.yaml\n",
            catalog(), directCtx);
        CHECK(!directRead.scenario);
        std::size_t templateFileErrors = 0;
        std::size_t syntaxErrors = 0;
        for (const config::Finding& f : directRead.findings)
        {
            if (f.code == "scenario-template-file")
            {
                ++templateFileErrors;
                CHECK(f.file.empty());
                CHECK(f.call_stack.empty());
                CHECK(f.detail.empty());
            }
            else if (f.code == "yaml-syntax")
            {
                ++syntaxErrors;
                CHECK(f.file == "scenarios/templates/broken.yaml");
                CHECK_EQ(f.call_stack.size(), std::size_t{1});
                CHECK(f.call_stack[0].file == "scenarios/direct_missing (cold).yaml");
                CHECK_EQ(f.call_stack[0].line, std::size_t{5});
            }
        }
        CHECK_EQ(templateFileErrors, std::size_t{3}); // missing #1, cached missing #2, cached broken #2
        CHECK_EQ(syntaxErrors, std::size_t{1});       // broken #1 inside template file

        // No-reader path: caller-site scenario-template-file also has empty call_stack.
        ScenarioContext noReaderCtx;
        noReaderCtx.scenario_file = "scenarios/no_reader.yaml";
        const ScenarioRead noReaderRead = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/missing.yaml\n", catalog(), noReaderCtx);
        CHECK(!noReaderRead.scenario);
        CHECK_EQ(noReaderRead.findings.size(), std::size_t{1});
        CHECK(noReaderRead.findings[0].code == "scenario-template-file");
        CHECK(noReaderRead.findings[0].call_stack.empty());
        CHECK(noReaderRead.findings[0].detail.empty());

        // 1-level nested missing template: outer_missing (v1).yaml:3 reports with 1-frame call_stack
        // pointing only at root scenarios/test_nested_missing (cold).yaml:4 (never self-referencing outer).
        ScenarioContext nestedCtx;
        nestedCtx.scenario_file = "scenarios/test_nested_missing (cold).yaml";
        nestedCtx.read_template = [](const std::string& p, std::string& err) -> std::optional<std::string> {
            if (p == "templates/outer_missing (v1).yaml")
            {
                return "vehicle_sil_scenario_template: 2\nsteps:\n  - template: missing_inner.yaml\n";
            }
            err = "does not exist";
            return std::nullopt;
        };
        const ScenarioRead nestedRead = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - set: { Body.level: 1 }\n"
            "  - name: call outer\n"
            "    template: \"templates/outer_missing (v1).yaml\"\n",
            catalog(), nestedCtx);
        CHECK(!nestedRead.scenario);
        const auto missIt = std::find_if(nestedRead.findings.begin(), nestedRead.findings.end(),
                                         [](const config::Finding& f) { return f.code == "scenario-template-file"; });
        CHECK(missIt != nestedRead.findings.end());
        if (missIt != nestedRead.findings.end())
        {
            CHECK(missIt->file == "scenarios/templates/outer_missing (v1).yaml");
            CHECK_EQ(missIt->line, std::size_t{3});
            CHECK_EQ(missIt->call_stack.size(), std::size_t{1});
            CHECK(missIt->call_stack[0].file == "scenarios/test_nested_missing (cold).yaml");
            CHECK_EQ(missIt->call_stack[0].line, std::size_t{4});
            CHECK(config::format_call_site_inline(missIt->call_stack) ==
                  "called from scenarios/test_nested_missing (cold).yaml:4");
        }
    }
}

TEST_CASE(scenario_template_shown_paths_use_consistent_forward_slashes)
{
    const std::string tpl =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - set: { Body.level: 1 }\n";
    const auto reader = [&tpl](const std::string& p, std::string& err) -> std::optional<std::string> {
        if (p == "templates/init.yaml")
        {
            return tpl;
        }
        err = "does not exist";
        return std::nullopt;
    };
    const std::string scen =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - template: templates/init.yaml\n";

    // Windows-style backslash scenario path produces forward-slash template path with no mixed separators.
    {
        ScenarioContext ctx;
        ctx.scenario_file = "C:\\work\\scenarios\\main.yaml";
        ctx.read_template = reader;
        const ScenarioRead r = read_scenario(scen, catalog(), ctx);
        CHECK(r.scenario.has_value());
        check_text(r.scenario->steps[0].file, "C:/work/scenarios/templates/init.yaml");
        CHECK(r.scenario->steps[0].file.find('\\') == std::string::npos);
    }
    // Windows drive-root scenario path.
    {
        ScenarioContext ctx;
        ctx.scenario_file = "C:\\main.yaml";
        ctx.read_template = reader;
        const ScenarioRead r = read_scenario(scen, catalog(), ctx);
        CHECK(r.scenario.has_value());
        check_text(r.scenario->steps[0].file, "C:/templates/init.yaml");
    }
    // POSIX root and Windows drive-root-relative scenario paths preserve leading '/'.
    for (const std::string& rootPath : {std::string("/main.yaml"), std::string("\\main.yaml")})
    {
        ScenarioContext ctx;
        ctx.scenario_file = rootPath;
        ctx.read_template = reader;
        const ScenarioRead r = read_scenario(scen, catalog(), ctx);
        CHECK(r.scenario.has_value());
        check_text(r.scenario->steps[0].file, "/templates/init.yaml");
    }
}
