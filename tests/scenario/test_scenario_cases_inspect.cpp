// SPDX-License-Identifier: MIT
//
// Scenario cases parsing, precedence, only intersection, parameter type lattice/metadata
// conflicts, declaration-only inspection, and inspect cache behavior.
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/detail/read_counters.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <utility>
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

TEST_CASE(scenario_inspection_accepts_literal_peer_actions_without_a_catalog)
{
    const std::string head = "vehicle_sil_scenario: 2\n";
    const std::string steps = "steps:\n  - at_ms: 20\n    stop: A\n  - start: A\n"
                              "  - after_ms: 50\n    expect: { A.level: ";
    CHECK(inspect_scenario(head + steps + "0 }\n").findings.empty());
    const auto cycle = inspect_scenario(head + "cases:\n  one: {params: {target: 0}}\n" + steps + "\"${target}\" }\n");
    CHECK(cycle.findings.empty());
    CHECK(cycle.cases == std::vector<std::string>{"one"});
    CHECK(cycle.param_names == std::vector<std::string>{"target"});
}

TEST_CASE(scenario_cases_parsing_precedence_only_intersection_and_inspect)
{
    CHECK(std::string(param_source_name(ParamSource::Case)) == "case");
    CHECK(std::string(param_source_text(ParamSource::Case)) == "the case's params");

    // 1. Parsing valid cases (Unicode, -10C, a--b, empty {}, JSON), preserving file order.
    const std::string multi =
        "vehicle_sil_scenario: 2\n"
        "params: { lvl: 10, ms: 50 }\n"
        "cases:\n"
        "  無負荷: { params: { lvl: 0 } }\n"
        "  定格: {}\n"
        "  \"-10C\": { params: { lvl: 20, ms: 80 } }\n"
        "  \"a--b\": { params: { lvl: 30 } }\n"
        "steps:\n"
        "  - after_ms: ${ms}\n"
        "    set: { Body.level: \"${lvl}\" }\n";
    {
        ScenarioContext ctx;
        ctx.case_name = "無負荷";
        const ScenarioRead r = read_scenario(multi, catalog(), ctx);
        CHECK(r.scenario.has_value());
        CHECK(r.case_name == "無負荷");
        CHECK(r.cases == std::vector<std::string>({"無負荷", "定格", "-10C", "a--b"}));
        CHECK(r.scenario->case_name == "無負荷");
        CHECK(r.scenario->cases == r.cases);
        CHECK(r.params.size() == 2);
        CHECK(r.params[0].text == "0");
        CHECK(r.params[0].source == ParamSource::Case);
        CHECK(r.params[1].text == "50");
        CHECK(r.params[1].source == ParamSource::Scenario);
        CHECK(r.scenario->params == r.params);

        const ScenarioRun notRun = scenario_not_run(*r.scenario);
        CHECK(notRun.case_name == "無負荷");
        CHECK(notRun.params == r.params);
    }
    {
        ScenarioContext ctx;
        ctx.case_name = "-10C";
        const ScenarioRead r = read_scenario(multi, catalog(), ctx);
        CHECK(r.scenario.has_value());
        CHECK(r.case_name == "-10C");
        CHECK(r.params[0].text == "20");
        CHECK(r.params[1].text == "80");
    }
    {
        const std::string json =
            R"({"vehicle_sil_scenario": 1, "params": {"lvl": 1}, "cases": {"first": {}, "second": {"params": {"lvl": 2}}}, "steps": [{"set": {"Body.level": "${lvl}"}}]})";
        ScenarioContext ctx;
        ctx.case_name = "second";
        const ScenarioRead r = read_scenario(json, catalog(), ctx);
        CHECK(r.scenario.has_value());
        CHECK(r.cases == std::vector<std::string>({"first", "second"}));
        CHECK(r.params[0].text == "2");
        CHECK(r.params[0].source == ParamSource::Case);
    }

    // 2. Rejecting malformed cases: empty, non-map, duplicate, ^--, control chars (incl. trailing \n), invalid UTF-8, null CaseDef, unknown key, ${...}.
    const auto err = [](const std::string& text, const std::optional<std::string>& c = std::nullopt) {
        ScenarioContext ctx;
        ctx.case_name = c;
        return lines(read_scenario(text, catalog(), ctx).findings);
    };
    CHECK(err("vehicle_sil_scenario: 2\ncases: {}\nsteps:\n  - set: { Body.level: 1 }\n").find("non-empty mapping") !=
          std::string::npos);
    CHECK(err("vehicle_sil_scenario: 2\ncases: 1\nsteps:\n  - set: { Body.level: 1 }\n").find("non-empty mapping") !=
          std::string::npos);
    CHECK(err("vehicle_sil_scenario: 2\ncases:\n  a: {}\n  a: {}\nsteps:\n  - set: { Body.level: 1 }\n", "a").find("duplicate-key") !=
          std::string::npos);
    CHECK(err("vehicle_sil_scenario: 2\ncases:\n  \"--bad\": {}\nsteps:\n  - set: { Body.level: 1 }\n").find("does not start with '--'") !=
          std::string::npos);
    CHECK(err("vehicle_sil_scenario: 2\ncases:\n  \"\": {}\nsteps:\n  - set: { Body.level: 1 }\n").find("non-empty UTF-8") !=
          std::string::npos);
    CHECK(err("vehicle_sil_scenario: 2\ncases:\n  \"a\\n\": {}\nsteps:\n  - set: { Body.level: 1 }\n").find("on one line") !=
          std::string::npos);
    CHECK(err(std::string("vehicle_sil_scenario: 2\ncases:\n  \"\xFF\": {}\nsteps:\n  - set: { Body.level: 1 }\n"))
              .find("UTF-8") != std::string::npos);
    CHECK(err("vehicle_sil_scenario: 2\ncases:\n  a:\nsteps:\n  - set: { Body.level: 1 }\n", "a").find("must be a mapping") !=
          std::string::npos);
    CHECK(err("vehicle_sil_scenario: 2\ncases:\n  a: { steps: [] }\nsteps:\n  - set: { Body.level: 1 }\n", "a")
              .find("unknown key 'steps'") != std::string::npos);
    CHECK(err("vehicle_sil_scenario: 2\nparams: { y: 1 }\ncases:\n  a: { params: { x: \"${y}\" } }\nsteps:\n  - set: { Body.level: \"${y}\" }\n",
              "a")
              .find("cannot use another parameter") != std::string::npos);

    // 3. Case selection usage errors.
    {
        const ScenarioRead missing = read_scenario(multi, catalog());
        CHECK(!missing.scenario.has_value());
        CHECK(missing.params_incomplete);
        CHECK(!missing.usage_errors.empty());
        CHECK(missing.usage_errors[0].message.find("give --case <name> with one of 無負荷, 定格, -10C, a--b") != std::string::npos);

        ScenarioContext badCtx;
        badCtx.case_name = "定格X";
        const ScenarioRead typo = read_scenario(multi, catalog(), badCtx);
        CHECK(typo.params_incomplete);
        CHECK(!typo.usage_errors.empty());
        CHECK(typo.usage_errors[0].message.find("did you mean '定格'?") != std::string::npos);

        ScenarioContext caselessCtx;
        caselessCtx.case_name = "any";
        const ScenarioRead caseless = read_scenario(kHead + "  - set: { Body.level: 1 }\n", catalog(), caselessCtx);
        CHECK(caseless.params_incomplete);
        CHECK(!caseless.usage_errors.empty());
        CHECK(caseless.usage_errors[0].message.find("the scenario has no cases") != std::string::npos);
    }

    // 4. Rank-merged 6-level outer precedence independent of context.params vector order.
    {
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "params: { p_scn: 1, p_cfg: 1, p_var: 1, p_case: 1, p_req: 1, p_cli: 1 }\n"
            "cases:\n"
            "  c1:\n"
            "    params: { p_case: 4, p_req: 4, p_cli: 4 }\n"
            "steps:\n"
            "  - set: { Body.level: \"${p_scn}\" }\n"
            "  - set: { Body.level: \"${p_cfg}\" }\n"
            "  - set: { Body.level: \"${p_var}\" }\n"
            "  - set: { Body.level: \"${p_case}\" }\n"
            "  - set: { Body.level: \"${p_req}\" }\n"
            "  - set: { Body.level: \"${p_cli}\" }\n";
        ScenarioContext ctx;
        ctx.case_name = "c1";
        // Intentionally scramble order: CommandLine before RequestFile before Variant before Configuration.
        ctx.params = {
            ParamValue{"p_cli", "6", false, ParamSource::CommandLine, 0, true},
            ParamValue{"p_req", "5", false, ParamSource::RequestFile, 2, false},
            ParamValue{"p_var", "3", false, ParamSource::Variant, 3, false},
            ParamValue{"p_cfg", "2", false, ParamSource::Configuration, 4, false},
            ParamValue{"p_case", "2", false, ParamSource::Variant, 5, false},
            ParamValue{"p_req", "3", false, ParamSource::Variant, 6, false},
            ParamValue{"p_cli", "2", false, ParamSource::Configuration, 7, false},
        };
        const ScenarioRead r = read_scenario(text, catalog(), ctx);
        CHECK(r.scenario.has_value());
        const auto get = [&](const std::string& name) -> const ParamValue* {
            const auto it = std::find_if(r.params.begin(), r.params.end(), [&](const ParamValue& p) { return p.name == name; });
            return it == r.params.end() ? nullptr : &*it;
        };
        CHECK(get("p_scn")->text == "1" && get("p_scn")->source == ParamSource::Scenario);
        CHECK(get("p_cfg")->text == "2" && get("p_cfg")->source == ParamSource::Configuration);
        CHECK(get("p_var")->text == "3" && get("p_var")->source == ParamSource::Variant);
        CHECK(get("p_case")->text == "4" && get("p_case")->source == ParamSource::Case);
        CHECK(get("p_req")->text == "5" && get("p_req")->source == ParamSource::RequestFile);
        CHECK(get("p_cli")->text == "6" && get("p_cli")->source == ParamSource::CommandLine);
    }

    // 5. Template lexical isolation with Case params, and cases.*.params undeclared/unused validation (even with params_for_many).
    {
        std::map<std::string, std::string> files;
        files["templates/t.yaml"] =
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n  x: { type: integer }\n"
            "steps:\n  - set: { Body.level: \"${x}\" }\n";
        const std::string badCaseParam =
            "vehicle_sil_scenario: 2\n"
            "params: { val: 1 }\n"
            "cases:\n"
            "  ok_case: { params: { val: 5 } }\n"
            "  bad_case: { params: { vl: 9 } }\n"
            "steps:\n"
            "  - template: templates/t.yaml\n"
            "    params: { x: \"${val}\" }\n";
        ScenarioContext ctx;
        ctx.case_name = "ok_case";
        ctx.params_for_many = true;
        ctx.read_template = [&](const std::string& p, std::string& prob) -> std::optional<std::string> {
            const auto it = files.find(p);
            if (it != files.end()) return it->second;
            prob = "missing";
            return std::nullopt;
        };
        const ScenarioRead r = read_scenario(badCaseParam, catalog(), ctx);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("case 'bad_case': parameter 'vl' is not declared in params or used in steps (did you mean 'val'?)") !=
              std::string::npos);

        // Template lexical isolation: case param cannot leak into template without explicit params:.
        files["templates/leak.yaml"] =
            "vehicle_sil_scenario_template: 2\n"
            "steps:\n  - set: { Body.level: \"${val}\" }\n";
        const std::string leakText =
            "vehicle_sil_scenario: 2\n"
            "params: { val: 1 }\n"
            "cases: { c: { params: { val: 7 } } }\n"
            "steps:\n  - template: templates/leak.yaml\n";
        ctx.case_name = "c";
        const ScenarioRead leakRead = read_scenario(leakText, catalog(), ctx);
        CHECK(lines(leakRead.findings).find("${val} has no value") != std::string::npos);
    }

    // 6. only: intersection (Reconciled Contract 4).
    {
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "only: [small, medium]\n"
            "cases:\n"
            "  c_med: { only: [medium, large], params: { unused_typo: 1 } }\n"
            "  c_empty: { only: [large] }\n"
            "steps:\n"
            "  - set: { Body.level: 1 }\n";
        ScenarioContext ctx;
        ctx.variants = {"small", "medium", "large"};
        ctx.variant = "small";
        ctx.case_name = "c_med";
        // effective_only = [medium]; variant is "small" -> skipped cleanly with errors() == 1, and cases.*.params NOT checked when not_for_variant!
        const ScenarioRead skipped = read_scenario(text, catalog(), ctx);
        CHECK(skipped.not_for_variant);
        CHECK(skipped.only == std::vector<std::string>({"medium"}));
        CHECK(skipped.findings.size() == 1);
        CHECK(skipped.findings[0].code == "scenario-variant");

        // Empty intersection when both non-empty -> not_for_variant == false (fails loudly).
        ctx.case_name = "c_empty";
        const ScenarioRead emptyInter = read_scenario(text, catalog(), ctx);
        CHECK(!emptyInter.not_for_variant);
        CHECK(emptyInter.only == std::vector<std::string>({}));
        CHECK(lines(emptyInter.findings).find("have no variant in common") != std::string::npos);

        // Raw variant typo in unselected case -> errors > 1 so test.cpp fails loudly instead of skipping.
        const std::string typoText =
            "vehicle_sil_scenario: 2\n"
            "only: [small, medium]\n"
            "cases:\n"
            "  c_med: { only: [medium] }\n"
            "  c_typo: { only: [medum] }\n"
            "steps:\n  - set: { Body.level: 1 }\n";
        ctx.case_name = "c_med";
        ctx.variant = "small";
        const ScenarioRead typoRead = read_scenario(typoText, catalog(), ctx);
        CHECK(typoRead.not_for_variant);
        CHECK(typoRead.findings.size() == 2);
        CHECK(lines(typoRead.findings).find("did you mean 'medium'?") != std::string::npos);
    }

    // 7. inspect_scenario().
    {
        ScenarioContext inspectCtx;
        inspectCtx.variants = {"small", "medium"};
        const ScenarioInspection inspMulti = inspect_scenario(multi, inspectCtx);
        CHECK(inspMulti.has_cases);
        CHECK(inspMulti.cases == std::vector<std::string>({"無負荷", "定格", "-10C", "a--b"}));
        CHECK(!inspMulti.params_incomplete);
        CHECK(inspMulti.param_names == std::vector<std::string>({"lvl", "ms"}));
        CHECK(std::none_of(inspMulti.findings.begin(), inspMulti.findings.end(),
                           [](const Finding& f) { return f.severity == Severity::Error; }));

        const ScenarioInspection inspCaseless =
            inspect_scenario("vehicle_sil_scenario: 2\nparams: { p: 1 }\nsteps:\n  - set: { Body.level: \"${p}\" }\n", inspectCtx);
        CHECK(!inspCaseless.has_cases);
        CHECK(inspCaseless.cases.empty());
        CHECK(!inspCaseless.params_incomplete);
        CHECK(inspCaseless.param_names == std::vector<std::string>({"p"}));
        CHECK(inspCaseless.findings.empty());

        const ScenarioInspection inspOnlyOk =
            inspect_scenario("vehicle_sil_scenario: 2\nonly: [medium]\nsteps:\n  - set: { Body.level: 1 }\n", inspectCtx);
        CHECK(inspOnlyOk.findings.empty());

        const ScenarioInspection inspOnlyBad =
            inspect_scenario("vehicle_sil_scenario: 2\nonly: [bogus]\nsteps:\n  - set: { Body.level: 1 }\n", inspectCtx);
        CHECK(std::any_of(inspOnlyBad.findings.begin(), inspOnlyBad.findings.end(),
                          [](const Finding& f) { return f.severity == Severity::Error && f.code == "scenario-variant"; }));

        const ScenarioInspection inspBrokenCases =
            inspect_scenario("vehicle_sil_scenario: 2\ncases: {}\nsteps:\n  - set: { Body.level: 1 }\n", inspectCtx);
        CHECK(inspBrokenCases.has_cases);
        CHECK(inspBrokenCases.cases.empty());
        CHECK(inspBrokenCases.params_incomplete);

        const ScenarioInspection inspSyntax = inspect_scenario("vehicle_sil_scenario: 2\nsteps:\n  - set: [1\n", inspectCtx);
        CHECK(!inspSyntax.has_cases);
        CHECK(inspSyntax.params_incomplete);
    }
}

TEST_CASE(scenario_parameter_type_lattice_metadata_conflicts_and_cli_string_quoting)
{
    std::map<std::string, std::string> files;
    files["templates/num.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  x:\n"
        "    type: number\n"
        "    values: [10, 20, 30]\n"
        "    description: Number constraint\n"
        "steps:\n"
        "  - expect: { Body.body.speed: { ge: \"${x}\" } }\n";
    files["templates/int.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  y:\n"
        "    type: integer\n"
        "    values: [0x14, 30, 40]\n"
        "    description: Integer constraint\n"
        "steps:\n"
        "  - set: { Body.level: \"${y}\" }\n";
    files["templates/disjoint.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  z:\n"
        "    type: integer\n"
        "    values: [50, 60]\n"
        "steps:\n"
        "  - set: { Body.level: \"${z}\" }\n";
    files["templates/str.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  tag:\n"
        "    type: string\n"
        "    description: Tag label\n"
        "steps:\n"
        "  - name: \"Tag ${tag}\"\n"
        "    set: { Body.level: 10 }\n";
    files["templates/bool.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  flag:\n"
        "    type: boolean\n"
        "    description: Enable flag\n"
        "steps:\n"
        "  - set: { Door.lamp: \"${flag}\" }\n";
    files["templates/outer_forward.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  p:\n"
        "    type: number\n"
        "    description: Outer description\n"
        "steps:\n"
        "  - template: int.yaml\n"
        "    params: { y: \"${p}\" }\n";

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

    // 1. Direct untyped root step produces no inferred param_meta.
    {
        const ScenarioRead direct = read_scenario(
            "vehicle_sil_scenario: 2\nparams: { lvl: 20 }\nsteps:\n  - set: { Body.level: \"${lvl}\" }\n",
            catalog(), ctx);
        CHECK(direct.scenario.has_value());
        CHECK(direct.param_meta.empty());
    }

    // 2. number + integer narrows to integer, intersects values ([20, 30]), preserves first description,
    //    and string interpolation in step name adds no type constraint.
    {
        const ScenarioRead narrowed = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: 20 }\n"
            "steps:\n"
            "  - name: \"Run ${p}\"\n"
            "    template: templates/num.yaml\n"
            "    params: { x: \"${p}\" }\n"
            "  - template: templates/int.yaml\n"
            "    params: { y: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(narrowed.scenario.has_value());
        CHECK_EQ(narrowed.param_meta.size(), std::size_t{1});
        CHECK(narrowed.param_meta[0].name == "p");
        CHECK(narrowed.param_meta[0].type == "integer");
        CHECK((narrowed.param_meta[0].values == std::vector<std::string>{"20", "30"}));
        CHECK(narrowed.param_meta[0].description == "Number constraint");
    }

    // 3. Transitive narrowing through nested templates (outer number -> inner integer) canonicalizes hex values to decimal.
    {
        const ScenarioRead nested = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: 30 }\n"
            "steps:\n"
            "  - template: templates/outer_forward.yaml\n"
            "    params: { p: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(nested.scenario.has_value());
        CHECK_EQ(nested.param_meta.size(), std::size_t{1});
        CHECK(nested.param_meta[0].type == "integer");
        CHECK((nested.param_meta[0].values == std::vector<std::string>{"20", "30", "40"}));
        CHECK(nested.param_meta[0].description == "Outer description");
    }

    // 4. Empty values intersection is a static scenario-param error.
    {
        const ScenarioRead emptyInter = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: 20 }\n"
            "steps:\n"
            "  - template: templates/int.yaml\n"
            "    params: { y: \"${p}\" }\n"
            "  - template: templates/disjoint.yaml\n"
            "    params: { z: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(!emptyInter.scenario.has_value());
        CHECK(lines(emptyInter.findings).find("scenario-param:") != std::string::npos);
        CHECK(lines(emptyInter.findings).find("intersection is empty") != std::string::npos);
    }

    // 5. Incompatible types: string + numeric (both template+template and template+direct step with from_cli),
    //    and boolean + numeric -> static scenario-param error.
    {
        ScenarioContext cliCtx = ctx;
        cliCtx.params = {ParamValue{"x", "10", false, ParamSource::CommandLine, 0, true}};
        const ScenarioRead strAndDirect = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - set: { Body.level: \"${x}\" }\n"
            "  - template: templates/str.yaml\n"
            "    params: { tag: \"${x}\" }\n",
            catalog(), cliCtx);
        CHECK(!strAndDirect.scenario.has_value());
        CHECK(lines(strAndDirect.findings).find("incompatible types") != std::string::npos);

        const ScenarioRead strAndBool = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - template: templates/bool.yaml\n"
            "    params: { flag: \"${x}\" }\n"
            "  - template: templates/str.yaml\n"
            "    params: { tag: \"${x}\" }\n",
            catalog(), cliCtx);
        CHECK(!strAndBool.scenario.has_value());
        CHECK(lines(strAndBool.findings).find("incompatible types") != std::string::npos);

        const ScenarioRead boolAndInt = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - template: templates/bool.yaml\n"
            "    params: { flag: \"${x}\" }\n"
            "  - template: templates/int.yaml\n"
            "    params: { y: \"${x}\" }\n",
            catalog(), cliCtx);
        CHECK(!boolAndInt.scenario.has_value());
        CHECK(lines(boolAndInt.findings).find("incompatible types") != std::string::npos);
    }

    // 6. CLI --param p=123 bound only to type: string sets quoted = true on out.params and scenario.params.
    {
        ScenarioContext cliCtx = ctx;
        cliCtx.params = {ParamValue{"p", "123", false, ParamSource::CommandLine, 0, true}};
        const ScenarioRead strOnly = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - name: \"Label ${p}\"\n"
            "    template: templates/str.yaml\n"
            "    params: { tag: \"${p}\" }\n",
            catalog(), cliCtx);
        CHECK(strOnly.scenario.has_value());
        CHECK_EQ(strOnly.params.size(), std::size_t{1});
        CHECK(strOnly.params[0].text == "123");
        CHECK(strOnly.params[0].quoted == true);
        CHECK(strOnly.scenario->params[0].quoted == true);
        CHECK_EQ(strOnly.param_meta.size(), std::size_t{1});
        CHECK(strOnly.param_meta[0].type == "string");
    }

    // 7. Narrowing number values containing float/scientific whole numbers (16.0, 1e1) with unconstrained integer
    //    succeeds in both call orders and canonicalizes values to decimal integers.
    {
        files["templates/num_float_whole.yaml"] =
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  y:\n"
            "    type: number\n"
            "    values: [1.5, 16.0, 1e1]\n"
            "steps:\n"
            "  - expect: { Body.body.speed: { ge: \"${y}\" } }\n";
        files["templates/int_plain.yaml"] =
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  x:\n"
            "    type: integer\n"
            "steps:\n"
            "  - set: { Body.level: \"${x}\" }\n";

        const ScenarioRead numFirst = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: 16 }\n"
            "steps:\n"
            "  - template: templates/num_float_whole.yaml\n"
            "    params: { y: \"${p}\" }\n"
            "  - template: templates/int_plain.yaml\n"
            "    params: { x: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(numFirst.scenario.has_value());
        CHECK_EQ(numFirst.param_meta.size(), std::size_t{1});
        CHECK(numFirst.param_meta[0].type == "integer");
        CHECK((numFirst.param_meta[0].values == std::vector<std::string>{"16", "10"}));

        const ScenarioRead intFirst = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: 10 }\n"
            "steps:\n"
            "  - template: templates/int_plain.yaml\n"
            "    params: { x: \"${p}\" }\n"
            "  - template: templates/num_float_whole.yaml\n"
            "    params: { y: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(intFirst.scenario.has_value());
        CHECK_EQ(intFirst.param_meta.size(), std::size_t{1});
        CHECK(intFirst.param_meta[0].type == "integer");
        CHECK((intFirst.param_meta[0].values == std::vector<std::string>{"16", "10"}));
    }

    // 8. Integer hex values combined with type: number canonicalize to decimal regardless of call order,
    //    and every advertised value is accepted when supplied.
    {
        files["templates/num_plain.yaml"] =
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  x: { type: number }\n"
            "steps:\n"
            "  - expect: { Body.body.speed: { ge: \"${x}\" } }\n";

        const ScenarioRead intThenNumVals = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: 20 }\n"
            "steps:\n"
            "  - template: templates/int.yaml\n"
            "    params: { y: \"${p}\" }\n"
            "  - template: templates/num.yaml\n"
            "    params: { x: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(intThenNumVals.scenario.has_value());
        CHECK_EQ(intThenNumVals.param_meta.size(), std::size_t{1});
        CHECK(intThenNumVals.param_meta[0].type == "integer");
        CHECK((intThenNumVals.param_meta[0].values == std::vector<std::string>{"20", "30"}));

        const ScenarioRead intThenNumPlain = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: 20 }\n"
            "steps:\n"
            "  - template: templates/int.yaml\n"
            "    params: { y: \"${p}\" }\n"
            "  - template: templates/num_plain.yaml\n"
            "    params: { x: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(intThenNumPlain.scenario.has_value());
        CHECK_EQ(intThenNumPlain.param_meta.size(), std::size_t{1});
        CHECK((intThenNumPlain.param_meta[0].values == std::vector<std::string>{"20", "30", "40"}));
    }

    // 9. CLI --param p=123 bound to type: string and a numeric-looking enum item ("123") succeeds in both
    //    step orders and preserves quoted string output, matching YAML params: { p: "123" }.
    {
        ScenarioCatalog weirdCat = catalog();
        control::VariableInfo weirdMode;
        weirdMode.name = "weird_mode";
        weirdMode.type = control::ValueType::Enum;
        weirdMode.causality = control::Causality::Input;
        weirdMode.items = {{"off", 0}, {"123", 1}, {"true", 2}};
        weirdCat[0].variables.push_back(std::move(weirdMode));

        ScenarioContext cliCtx = ctx;
        cliCtx.params = {ParamValue{"p", "123", false, ParamSource::CommandLine, 0, true}};

        const ScenarioRead tplFirst = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: \"off\" }\n"
            "steps:\n"
            "  - template: templates/str.yaml\n"
            "    params: { tag: \"${p}\" }\n"
            "  - set: { Body.weird_mode: \"${p}\" }\n",
            weirdCat, cliCtx);
        CHECK(tplFirst.scenario.has_value());
        CHECK_EQ(tplFirst.params.size(), std::size_t{1});
        CHECK(tplFirst.params[0].text == "123" && tplFirst.params[0].quoted == true);
        CHECK_EQ(tplFirst.param_meta.size(), std::size_t{1});
        CHECK(tplFirst.param_meta[0].type == "string");
        CHECK(std::get<std::int64_t>(tplFirst.scenario->steps[1].writes[0].value) == 1);

        const ScenarioRead setFirst = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: \"off\" }\n"
            "steps:\n"
            "  - set: { Body.weird_mode: \"${p}\" }\n"
            "  - template: templates/str.yaml\n"
            "    params: { tag: \"${p}\" }\n",
            weirdCat, cliCtx);
        CHECK(setFirst.scenario.has_value());
        CHECK_EQ(setFirst.params.size(), std::size_t{1});
        CHECK(setFirst.params[0].text == "123" && setFirst.params[0].quoted == true);
        CHECK_EQ(setFirst.param_meta.size(), std::size_t{1});
        CHECK(setFirst.param_meta[0].type == "string");
        CHECK(std::get<std::int64_t>(setFirst.scenario->steps[0].writes[0].value) == 1);
    }

    // 10. Conflicted parameter types omit first-wins type/values metadata in both full check and
    //     unselected-case lightweight metadata scan.
    {
        const ScenarioRead fullConflict = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { p: \"20\" }\n"
            "steps:\n"
            "  - template: templates/str.yaml\n"
            "    params: { tag: \"${p}\" }\n"
            "  - template: templates/int.yaml\n"
            "    params: { y: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(!fullConflict.scenario.has_value());
        CHECK(fullConflict.param_meta.empty());

        const ScenarioRead unselectedConflict = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "cases:\n"
            "  c1: { params: { p: 20 } }\n"
            "steps:\n"
            "  - template: templates/str.yaml\n"
            "    params: { tag: \"${p}\" }\n"
            "  - template: templates/int.yaml\n"
            "    params: { y: \"${p}\" }\n",
            catalog(), ctx);
        CHECK(!unselectedConflict.scenario.has_value());
        CHECK(unselectedConflict.param_meta.empty());
    }
}

TEST_CASE(scenario_unselected_case_metadata_scan_and_shared_inspect_cache)
{
    int templateReads = 0;
    const std::string tplText =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  lvl:\n"
        "    type: integer\n"
        "    values: [10, 50, 80]\n"
        "    description: Target body level\n"
        "  wait_ms:\n"
        "    type: integer\n"
        "    default: 100\n"
        "    description: Optional wait\n"
        "  extra_req:\n"
        "    type: string\n"
        "steps:\n"
        "  - set: { Body.level: \"${lvl}\" }\n"
        "    after_ms: \"${wait_ms}\"\n";

    ScenarioContext ctx;
    ctx.variants = {"small", "medium", "large"};
    ctx.variant = "small";
    ctx.scenario_file = "scenarios/multi.yaml";
    ctx.read_template = [&](const std::string& path, std::string& problem) -> std::optional<std::string> {
        if (path == "templates/step.yaml")
        {
            ++templateReads;
            return tplText;
        }
        problem = "missing";
        return std::nullopt;
    };

    const std::string scenarioText =
        "vehicle_sil_scenario: 2\n"
        "only: [small, medium]\n"
        "params: { base_p: 10 }\n"
        "cases:\n"
        "  c_all: { params: { lvl: 10, extra: \"a\" } }\n"
        "  c_small: { only: [small], params: { lvl: 50, extra: \"b\" } }\n"
        "  c_disjoint: { only: [large], params: { lvl: 80, extra: \"c\" } }\n"
        "steps:\n"
        "  - set: { Body.level: \"${base_p}\" }\n"
        "  - template: templates/step.yaml\n"
        "    params:\n"
        "      lvl: \"${lvl}\"\n"
        "      extra_req: \"${extra}\"\n";

    // Unselected case: lightweight scan collects case_details, root params, param_meta, and missing_params
    // without mixing in any case's defaults and without reporting template default wait_ms as missing.
    {
        const ScenarioRead unselected = read_scenario(scenarioText, catalog(), ctx);
        CHECK(!unselected.scenario.has_value());
        CHECK(!unselected.usage_errors.empty());
        CHECK_EQ(unselected.case_details.size(), std::size_t{3});
        CHECK(unselected.case_details[0].name == "c_all");
        CHECK(unselected.case_details[0].only == std::optional<std::vector<std::string>>({"small", "medium"}));
        CHECK(unselected.case_details[1].name == "c_small");
        CHECK(unselected.case_details[1].only == std::optional<std::vector<std::string>>({"small"}));
        CHECK(unselected.case_details[2].name == "c_disjoint");
        CHECK(unselected.case_details[2].only.has_value() && unselected.case_details[2].only->empty());
        // Only root param base_p is in params (no case params leaked).
        CHECK_EQ(unselected.params.size(), std::size_t{1});
        CHECK(unselected.params[0].name == "base_p");
        // Missing root refs: lvl, extra (not wait_ms which has a template default).
        CHECK((unselected.missing_params == std::vector<std::string>{"lvl", "extra"}));
        // Template param metadata collected even before case selection.
        CHECK_EQ(unselected.param_meta.size(), std::size_t{2});
        CHECK(unselected.param_meta[0].name == "lvl");
        CHECK(unselected.param_meta[0].type == "integer");
        CHECK((unselected.param_meta[0].values == std::vector<std::string>{"10", "50", "80"}));
        CHECK(unselected.param_meta[0].description == "Target body level");
        CHECK(unselected.param_meta[1].name == "extra");
        CHECK(unselected.param_meta[1].type == "string");
    }

    // Selected case: exact effective values for c_small only, no missing_params.
    {
        ScenarioContext selCtx = ctx;
        selCtx.case_name = "c_small";
        const ScenarioRead selected = read_scenario(scenarioText, catalog(), selCtx);
        CHECK(selected.scenario.has_value());
        CHECK(selected.missing_params.empty());
        CHECK_EQ(selected.params.size(), std::size_t{3});
        CHECK(selected.params[1].name == "lvl" && selected.params[1].text == "50");
        CHECK(selected.params[2].name == "extra" && selected.params[2].text == "b");
    }

    // Omitted required template parameter (no default) is reported in missing_params; template default is not.
    {
        const std::string omittedText =
            "vehicle_sil_scenario: 2\n"
            "cases:\n  c1: {}\n"
            "steps:\n"
            "  - template: templates/step.yaml\n"
            "    params: { lvl: 10 }\n";
        const ScenarioRead omitted = read_scenario(omittedText, catalog(), ctx);
        CHECK((omitted.missing_params == std::vector<std::string>{"extra_req"}));
    }

    // inspect_scenario shares template cache across all cases (template read only once across 3 cases)
    // and records per-case param_names in case_inspections.
    templateReads = 0;
    const ScenarioInspection insp = inspect_scenario(scenarioText, ctx);
    CHECK(insp.has_cases);
    CHECK_EQ(templateReads, 1);
    CHECK_EQ(insp.case_inspections.size(), std::size_t{3});
    CHECK(insp.case_inspections[0].name == "c_all");
    CHECK(!insp.case_inspections[0].params_incomplete);
    CHECK(std::find(insp.case_inspections[0].param_names.begin(), insp.case_inspections[0].param_names.end(), "lvl") !=
          insp.case_inspections[0].param_names.end());
}

TEST_CASE(scenario_declaration_only_grammar_and_inspect_separation)
{
    // 1. Declaration-only read extracts cases in exact declaration order and root params without
    //    constructing the execution Reader or loading templates/CSVs, even when steps reference
    //    missing files or invalid step bodies.
    {
        scenario::detail::ReadCounters counters;
        scenario::detail::ScopedReadCounters guard(counters);
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "name: \"Load cases\"\n"
            "params:\n"
            "  base_lvl: 10\n"
            "  tag: \"cold\"\n"
            "cases:\n"
            "  \"無負荷\": { params: { base_lvl: 0 } }\n"
            "  \"-10C\": { only: [small], params: { base_lvl: 25 } }\n"
            "  nominal: {}\n"
            "steps:\n"
            "  - template: templates/does_not_exist.yaml\n"
            "    params: { v: \"${fwd_only}\" }\n"
            "  - wave:\n"
            "      Body.level: { points: { file: traces/does_not_exist.csv, value: v } }\n"
            "  - bogus_step_ignored_by_declaration: [1, 2, 3]\n";
        const ScenarioDeclaration decl = read_scenario_declaration(text);
        CHECK(decl.name == "Load cases");
        CHECK(decl.has_cases);
        CHECK(!decl.incomplete);
        CHECK(decl.findings.empty());
        CHECK((decl.cases == std::vector<std::string>{"無負荷", "-10C", "nominal"}));
        CHECK_EQ(decl.root_params.size(), std::size_t{2});
        CHECK(decl.root_params[0].name == "base_lvl" && decl.root_params[0].text == "10");
        CHECK(decl.root_params[1].name == "tag" && decl.root_params[1].text == "cold" && decl.root_params[1].quoted);
        CHECK_EQ(counters.declaration_reads, std::size_t{1});
        CHECK_EQ(counters.reader_runs, std::size_t{0});
        CHECK_EQ(counters.template_reads, std::size_t{0});
        CHECK_EQ(counters.csv_reads, std::size_t{0});
    }

    // 2. Caseless scenario with root params.
    {
        const ScenarioDeclaration decl = read_scenario_declaration(
            "vehicle_sil_scenario: 2\nparams: { p: 42 }\nsteps:\n  - set: { Body.level: \"${p}\" }\n");
        CHECK(!decl.has_cases);
        CHECK(decl.cases.empty());
        CHECK(!decl.incomplete);
        CHECK(decl.findings.empty());
        CHECK_EQ(decl.root_params.size(), std::size_t{1});
        CHECK(decl.root_params[0].name == "p" && decl.root_params[0].text == "42");
    }

    // 3. Partial recovery from broken cases declarations preserves valid case names in order and
    //    sets incomplete == true.
    {
        const ScenarioDeclaration nonMapBody = read_scenario_declaration(
            "vehicle_sil_scenario: 2\ncases:\n  good: {}\n  bad: 123\n  after: { params: { x: 1 } }\n"
            "steps:\n  - set: { Body.level: 1 }\n");
        CHECK(nonMapBody.has_cases);
        CHECK((nonMapBody.cases == std::vector<std::string>{"good", "bad", "after"}));
        CHECK(nonMapBody.incomplete);
        CHECK(lines(nonMapBody.findings).find("case 'bad' must be a mapping") != std::string::npos);

        const ScenarioDeclaration badName = read_scenario_declaration(
            "vehicle_sil_scenario: 2\ncases:\n  good: {}\n  \"--bad\": {}\n  after: {}\n"
            "steps:\n  - set: { Body.level: 1 }\n");
        CHECK(badName.has_cases);
        CHECK((badName.cases == std::vector<std::string>{"good", "after"}));
        CHECK(badName.incomplete);
        CHECK(lines(badName.findings).find("does not start with '--'") != std::string::npos);

        const ScenarioDeclaration dupCase = read_scenario_declaration(
            "vehicle_sil_scenario: 2\ncases:\n  good: {}\n  good: { params: { x: 2 } }\n  after: {}\n"
            "steps:\n  - set: { Body.level: 1 }\n");
        CHECK(dupCase.has_cases);
        CHECK((dupCase.cases == std::vector<std::string>{"good", "after"}));
        CHECK(dupCase.incomplete);
        CHECK(lines(dupCase.findings).find("duplicate key") != std::string::npos);
    }

    // 4. Malformed headers, encoding, syntax, template files, wrong versions, and bad root params.
    {
        const ScenarioDeclaration emptyCases = read_scenario_declaration(
            "vehicle_sil_scenario: 2\ncases: {}\nsteps:\n  - set: { Body.level: 1 }\n");
        CHECK(emptyCases.has_cases && emptyCases.cases.empty() && emptyCases.incomplete);

        const ScenarioDeclaration tplFile = read_scenario_declaration(
            "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: 1 }\n");
        CHECK(!tplFile.has_cases && tplFile.cases.empty() && tplFile.incomplete);
        CHECK(lines(tplFile.findings).find("not-a-scenario") != std::string::npos);

        const ScenarioDeclaration wrongVerAfterCases = read_scenario_declaration(
            "cases:\n  a: {}\nvehicle_sil_scenario: 99\nsteps:\n  - set: { Body.level: 1 }\n");
        CHECK(wrongVerAfterCases.has_cases && wrongVerAfterCases.cases.empty() && wrongVerAfterCases.incomplete);
        CHECK(lines(wrongVerAfterCases.findings).find("format-version") != std::string::npos);

        const ScenarioDeclaration nulBytes = read_scenario_declaration(std::string_view("a\0b", 3));
        CHECK(!nulBytes.has_cases && nulBytes.incomplete);
        CHECK(lines(nulBytes.findings).find("encoding") != std::string::npos);

        const ScenarioDeclaration syntaxErr = read_scenario_declaration("vehicle_sil_scenario: 2\nsteps: [1\n");
        CHECK(!syntaxErr.has_cases && syntaxErr.incomplete);
        CHECK(lines(syntaxErr.findings).find("syntax") != std::string::npos);

        const ScenarioDeclaration badParams = read_scenario_declaration(
            "vehicle_sil_scenario: 2\nparams: 123\nsteps:\n  - set: { Body.level: 1 }\n");
        CHECK(!badParams.has_cases && !badParams.cases_incomplete && badParams.params_incomplete && badParams.incomplete);
        CHECK(lines(badParams.findings).find("params must be a mapping") != std::string::npos);

        // B1: malformed and duplicate root `params:` set params_incomplete and suppress false unused CLI `--param` errors.
        for (const std::string& badRootParams : std::vector<std::string>{
                 "vehicle_sil_scenario: 2\nparams: 123\nsteps:\n  - set: { Body.level: 1 }\n",
                 "vehicle_sil_scenario: 2\nparams: { a: 1 }\nparams: { b: 2 }\nsteps:\n  - set: { Body.level: 1 }\n",
                 "vehicle_sil_scenario: 2\nparams: { \"1bad\": 1 }\nsteps:\n  - set: { Body.level: 1 }\n"})
        {
            const ScenarioDeclaration d = read_scenario_declaration(badRootParams);
            CHECK(d.params_incomplete && d.incomplete && !d.cases_incomplete);
            ScenarioContext cliCtx;
            cliCtx.params = {ParamValue{"bogus", "1", false, ParamSource::CommandLine, 0, true}};
            const ScenarioRead r = read_scenario(badRootParams, catalog(), cliCtx);
            CHECK(r.params_incomplete);
            CHECK(r.usage_errors.empty());
        }

        // B2: duplicate top-level `cases:`, duplicate per-case `params:`, malformed per-case `only:`,
        // and unknown keys inside a case all mark `cases_incomplete`.
        for (const std::string& badCasesDecl : std::vector<std::string>{
                 "vehicle_sil_scenario: 2\ncases: { a: {} }\ncases: { b: {} }\nsteps:\n  - set: { Body.level: 1 }\n",
                 "vehicle_sil_scenario: 2\ncases:\n  a:\n    params: { x: 1 }\n    params: { y: 2 }\nsteps:\n  - set: { Body.level: 1 }\n",
                 "vehicle_sil_scenario: 2\ncases:\n  a: { only: [] }\nsteps:\n  - set: { Body.level: 1 }\n",
                 "vehicle_sil_scenario: 2\ncases:\n  a: { bogus_key: 1 }\nsteps:\n  - set: { Body.level: 1 }\n"})
        {
            const ScenarioDeclaration d = read_scenario_declaration(badCasesDecl);
            CHECK(d.has_cases && d.cases_incomplete && d.incomplete);
            const ScenarioInspection i = inspect_scenario(badCasesDecl);
            CHECK(i.has_cases && i.cases_incomplete && i.params_incomplete);
        }
    }

    // 5. inspect_scenario() uses the declaration header without a redundant dummy unselected Reader
    //    pass: 2 cases -> exactly 2 Reader runs, 1 shared template read, and `${fwd_only}` discovered.
    {
        const std::string tplText =
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  v: { type: integer }\n"
            "steps:\n"
            "  - set: { Body.level: \"${v}\" }\n";
        const std::string scenarioText =
            "vehicle_sil_scenario: 2\n"
            "cases:\n"
            "  c1: { params: { fwd_only: 10 } }\n"
            "  c2: { params: { fwd_only: 20 } }\n"
            "steps:\n"
            "  - template: templates/fwd.yaml\n"
            "    params: { v: \"${fwd_only}\" }\n";
        ScenarioContext ctx;
        ctx.scenario_file = "scenarios/fwd.yaml";
        ctx.read_template = [&](const std::string& p, std::string& err) -> std::optional<std::string> {
            if (p == "templates/fwd.yaml")
            {
                return tplText;
            }
            err = "missing";
            return std::nullopt;
        };
        scenario::detail::ReadCounters counters;
        scenario::detail::ScopedReadCounters guard(counters);
        const ScenarioInspection insp = inspect_scenario(scenarioText, ctx);
        CHECK(insp.has_cases);
        CHECK(!insp.cases_incomplete);
        CHECK(!insp.params_incomplete);
        CHECK((insp.cases == std::vector<std::string>{"c1", "c2"}));
        CHECK((insp.param_names == std::vector<std::string>{"fwd_only"}));
        CHECK_EQ(counters.reader_runs, std::size_t{2});
        CHECK_EQ(counters.template_reads, std::size_t{1});
        CHECK_EQ(counters.csv_reads, std::size_t{0});
    }

    // 6. inspect_scenario() on partially broken cases aborts before execution Reader / template load.
    {
        ScenarioContext ctx;
        ctx.scenario_file = "scenarios/broken.yaml";
        ctx.read_template = [](const std::string&, std::string&) -> std::optional<std::string> {
            return "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Body.level: 1 }\n";
        };
        scenario::detail::ReadCounters counters;
        scenario::detail::ScopedReadCounters guard(counters);
        const ScenarioInspection insp = inspect_scenario(
            "vehicle_sil_scenario: 2\n"
            "cases:\n  good: {}\n  \"--bad\": {}\n"
            "steps:\n  - template: templates/t.yaml\n",
            ctx);
        CHECK(insp.has_cases);
        CHECK(insp.cases_incomplete);
        CHECK(insp.params_incomplete);
        CHECK((insp.cases == std::vector<std::string>{"good"}));
        CHECK_EQ(counters.reader_runs, std::size_t{0});
        CHECK_EQ(counters.template_reads, std::size_t{0});
        CHECK_EQ(counters.csv_reads, std::size_t{0});
    }
}

TEST_CASE(check_scenario_standalone_validates_all_step_kinds_cases_can_and_errors)
{
    const auto has_error = [](const ScenarioRead& r, std::string_view code = {}) {
        return std::any_of(r.findings.begin(), r.findings.end(), [&](const config::Finding& f) {
            return f.severity == config::Severity::Error && (code.empty() || f.code == code);
        });
    };

    // 1. Rich valid scenario covering inputs, set, ramp, waves (including bool square, pulse, chatter, CSV points),
    //    dither, wait_until, expect (ordered, near, variable compare), beside-expect, faults, only, end_ms, template.
    {
        ScenarioContext ctx;
        ctx.scenario_file = "scenarios/full.yaml";
        ctx.read_file = [](const std::string& rel, std::string& err) -> std::optional<std::string> {
            if (rel == "traces/drive.csv")
            {
                return "time,val\n0,0\n50,25.5\n100,50\n";
            }
            err = "missing";
            return std::nullopt;
        };
        ctx.read_template = [](const std::string& rel, std::string& err) -> std::optional<std::string> {
            if (rel == "templates/step.yaml")
            {
                return "vehicle_sil_scenario_template: 2\n"
                       "parameters:\n"
                       "  v: { type: number }\n"
                       "steps:\n"
                       "  - set: { EcuA.level: \"${v}\" }\n";
            }
            err = "missing";
            return std::nullopt;
        };
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "name: Standalone Full Coverage\n"
            "samples: as_sent\n"
            "only: [hil]\n"
            "end_ms: 5000\n"
            "params:\n"
            "  lvl: 42\n"
            "faults:\n"
            "  - network: CAN1\n"
            "    participant: EcuA\n"
            "    direction: tx\n"
            "    from_ms: 10\n"
            "    until_ms: 100\n"
            "inputs:\n"
            "  EcuA.level:\n"
            "    dither: { triangle: { amplitude: 0.5, period_ms: 40 } }\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { EcuA.level: 10, EcuA.flag: true, EcuA.mode: DRIVE }\n"
            "  - after_ms: 10\n"
            "    ramp: { EcuA.level: { from: 10, to: 50, over_ms: 100 } }\n"
            "    expect: { EcuB.out: { ge: 0, le: 100 } }\n"
            "  - after_ms: 10\n"
            "    wave:\n"
            "      EcuA.flag: { square: { period_ms: 50 }, for_ms: 200 }\n"
            "      EcuA.pulse_in: { pulse: { width_ms: 20 } }\n"
            "      EcuA.btn: { chatter: { to: true, interval_ms: 10, bounces: 2 } }\n"
            "      EcuA.trace: { points: { file: traces/drive.csv, value: val } }\n"
            "  - after_ms: 10\n"
            "    dither: { EcuA.level: none }\n"
            "  - after_ms: 10\n"
            "    template: templates/step.yaml\n"
            "    params: { v: \"${lvl}\" }\n"
            "  - after_ms: 10\n"
            "    expect: { EcuB.out: { near: { variable: EcuA.level }, tolerance: 2.5 } }\n"
            "  - after_ms: 10\n"
            "    wait_until: { EcuB.ready: true }\n"
            "    timeout_ms: 500\n";
        const ScenarioRead r = check_scenario_standalone(text, ctx);
        CHECK(!has_error(r));
        CHECK(r.usage_errors.empty());
        CHECK(r.scenario.has_value());
        CHECK(std::none_of(r.findings.begin(), r.findings.end(), [](const config::Finding& f) {
            return f.code == "scenario-wave-not-checked";
        }));
    }

    // 2. All-cases expansion: disjoint per-case only passes (sharing read cache), contradictory only or per-case bug fails.
    {
        ScenarioContext ctx;
        ctx.scenario_file = "scenarios/cases.yaml";
        ctx.read_template = [](const std::string& rel, std::string& err) -> std::optional<std::string> {
            if (rel == "templates/set.yaml")
            {
                return "vehicle_sil_scenario_template: 2\n"
                       "parameters:\n"
                       "  t: { type: integer }\n"
                       "steps:\n"
                       "  - at_ms: \"${t}\"\n"
                       "    set: { EcuA.x: 1 }\n";
            }
            err = "missing";
            return std::nullopt;
        };
        const std::string disjointOk =
            "vehicle_sil_scenario: 2\n"
            "cases:\n"
            "  case_a: { only: [var_a], params: { t: 10 } }\n"
            "  case_b: { only: [var_b], params: { t: 20 } }\n"
            "steps:\n"
            "  - template: templates/set.yaml\n"
            "    params: { t: \"${t}\" }\n";
        scenario::detail::ReadCounters counters;
        {
            scenario::detail::ScopedReadCounters guard(counters);
            const ScenarioRead r = check_scenario_standalone(disjointOk, ctx);
            CHECK(!has_error(r));
            CHECK(r.scenario.has_value());
            CHECK_EQ(r.cases.size(), std::size_t{2});
        }
        CHECK_EQ(counters.template_reads, std::size_t{1});

        // Contradictory top-level only vs case only -> scenario-variant error.
        const std::string contraOnly =
            "vehicle_sil_scenario: 2\n"
            "only: [var_a]\n"
            "cases:\n"
            "  case_a: { only: [var_a] }\n"
            "  case_b: { only: [var_b] }\n"
            "steps:\n"
            "  - set: { EcuA.x: 1 }\n";
        const ScenarioRead rContra = check_scenario_standalone(contraOnly, ctx);
        CHECK(has_error(rContra, "scenario-variant"));
        CHECK(!rContra.scenario.has_value());

        // Second case has missing param -> caught by all-cases expansion!
        const std::string badSecondCase =
            "vehicle_sil_scenario: 2\n"
            "cases:\n"
            "  case_a: { params: { p: 1 } }\n"
            "  case_b: {}\n"
            "steps:\n"
            "  - set: { EcuA.x: \"${p}\" }\n";
        const ScenarioRead rMissing = check_scenario_standalone(badSecondCase, ctx);
        CHECK(has_error(rMissing, "scenario-param"));

        // Explicit --case on unknown case -> usage_errors.
        ScenarioContext badCaseCtx = ctx;
        badCaseCtx.case_name = "does_not_exist";
        const ScenarioRead rBadCase = check_scenario_standalone(disjointOk, badCaseCtx);
        CHECK(!rBadCase.usage_errors.empty());
    }

    // 3. Condition grammar, self-comparison, timing errors, same-time-order warning, template rejection.
    {
        CHECK(has_error(check_scenario_standalone("vehicle_sil_scenario_template: 2\nsteps:\n  - set: { A.x: 1 }\n"),
                        "not-a-scenario"));
        CHECK(has_error(check_scenario_standalone("vehicle_sil_scenario: 2\nsteps:\n  - set: { badvar: 1 }\n"),
                        "scenario-variable"));
        CHECK(has_error(
            check_scenario_standalone("vehicle_sil_scenario: 2\nsteps:\n  - expect: { A.x: { ge: \"abc\" } }\n"),
            "scenario-value"));
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nsteps:\n  - expect: { A.x: { near: 10, tolerance: -1 } }\n"),
            "value"));
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nsteps:\n  - expect: { A.x: { variable: A.x } }\n"),
            "scenario-value"));
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wait_until: { A.x: 1 }\n    timeout_ms: 100\n"
                "  - at_ms: 200\n    set: { A.y: 1 }\n"),
            "scenario-time"));
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nend_ms: 50\nsteps:\n  - at_ms: 100\n    set: { A.x: 1 }\n"),
            "scenario-time"));

        // Same-time-order warning fires in standalone mode.
        const ScenarioRead rWarn = check_scenario_standalone(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - at_ms: 10\n    expect: { A.x: 1 }\n"
            "  - at_ms: 10\n    set: { A.x: 2 }\n");
        CHECK(!has_error(rWarn));
        CHECK(std::any_of(rWarn.findings.begin(), rWarn.findings.end(), [](const config::Finding& f) {
            return f.severity == config::Severity::Warning && f.code == "scenario-same-time-order";
        }));
    }

    // 4. expect_can: unbound signal grammar & target bounds + scenario-declared codecs validation.
    {
        // Unbound message (assumed in simulation.yaml networks[].codecs): valid expectations pass.
        const std::string okUnboundCan =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - expect_can:\n"
            "      network: CAN1\n"
            "      match: any\n"
            "      j1939: { message: EEC1, sa: 0x00 }\n"
            "      expect:\n"
            "        EngineSpeed: { ge: 800, le: 2000 }\n"
            "        Torque: { near: 50, tolerance: 2.5 }\n"
            "        Mode: { eq: Normal }\n"
            "        Flag: { state: valid }\n"
            "        ErrSig: { special: error_ind }\n"
            "    within_ms: 100\n";
        const ScenarioRead rCanOk = check_scenario_standalone(okUnboundCan);
        CHECK(!has_error(rCanOk));
        CHECK(rCanOk.scenario.has_value());

        // Bad 11-bit raw CAN ID > 0x7FF with extended: false -> scenario-can-target.
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - expect_can: { network: CAN1, match: first, raw: { id: 0x800, extended: false } }\n"
                "    within_ms: 50\n"),
            "scenario-can-target"));

        // Bad unbound expect_can signal operator / state / mutual exclusion / tolerance.
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - expect_can:\n"
                "      network: CAN1\n      match: first\n      j1939: { message: EEC1 }\n"
                "      expect: { Sig: { state: bogus } }\n"
                "    within_ms: 50\n"),
            "scenario-can-value"));
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - expect_can:\n"
                "      network: CAN1\n      match: first\n      j1939: { message: EEC1 }\n"
                "      expect: { Sig: { state: valid, ge: 1 } }\n"
                "    within_ms: 50\n"),
            "scenario-can-value"));
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - expect_can:\n"
                "      network: CAN1\n      match: first\n      j1939: { message: EEC1 }\n"
                "      expect: { Sig: { near: 10 } }\n"
                "    within_ms: 50\n"),
            "missing-key"));
        CHECK(has_error(
            check_scenario_standalone(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - expect_can:\n"
                "      network: CAN1\n      match: first\n      j1939: { message: EEC1 }\n"
                "      expect: { Sig: { gt: \"not_a_number\" } }\n"
                "    within_ms: 50\n"),
            "scenario-can-value"));

        // Scenario-declared codecs: validates signal names against the loaded codec!
        ScenarioContext codecCtx;
        codecCtx.scenario_file = "scenarios/with_codec.yaml";
        codecCtx.read_codec = [](const std::string& rel, std::string& err) -> std::optional<std::string> {
            if (rel == "codecs/bus.yaml")
            {
                return "vehicle_sil_codec: 1\n"
                       "messages:\n"
                       "  - name: EEC1\n"
                       "    pgn: 0xF004\n"
                       "    length: 8\n"
                       "    signals:\n"
                       "      - name: EngineSpeed\n"
                       "        start_bit: 24\n"
                       "        length: 16\n"
                       "        scale: 0.125\n";
            }
            err = "missing";
            return std::nullopt;
        };
        const ScenarioRead rCodecOk = check_scenario_standalone(
            "vehicle_sil_scenario: 2\n"
            "codecs:\n"
            "  - network: CAN1\n"
            "    file: codecs/bus.yaml\n"
            "steps:\n"
            "  - expect_can:\n"
            "      network: CAN1\n"
            "      match: first\n"
            "      j1939: { message: EEC1 }\n"
            "      expect: { EngineSpeed: { ge: 1 } }\n"
            "    within_ms: 50\n",
            codecCtx);
        CHECK(rCodecOk.findings.empty());
        const ScenarioRead rCodecBadSig = check_scenario_standalone(
            "vehicle_sil_scenario: 2\n"
            "codecs:\n"
            "  - network: CAN1\n"
            "    file: codecs/bus.yaml\n"
            "steps:\n"
            "  - expect_can:\n"
            "      network: CAN1\n"
            "      match: first\n"
            "      j1939: { message: EEC1 }\n"
            "      expect: { UnknownSig: { ge: 1 } }\n"
            "    within_ms: 50\n",
            codecCtx);
        CHECK(has_error(rCodecBadSig, "scenario-can-signal"));
    }
}
