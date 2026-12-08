// SPDX-License-Identifier: MIT
//
// Contract tests for YAML 1.2 Core enforcement across scenario v2, template v2, and C++ codec YAML v1.
#include "scenario_test_support.hpp"

#include "vehicle_sil/config/codec_loader.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace {

using namespace vehicle_sil::scenario;
using namespace vehicle_sil::scenario::test;
using vehicle_sil::config::ConfigInputFormat;
using vehicle_sil::config::Finding;
using vehicle_sil::config::ParamSource;
using vehicle_sil::config::ParamValue;
using vehicle_sil::config::ParamValueKind;
using vehicle_sil::config::parse_codec_yaml_to_document;
using vehicle_sil::config::Severity;
using vehicle_sil::config::test::lines;
using vehicle_sil::scenario::test::scenario_model::catalog;

ScenarioCatalog catalog_with_tricky_enum()
{
    ScenarioCatalog cat = catalog();
    for (auto& participant : cat)
    {
        if (participant.name == "Door")
        {
            vehicle_sil::control::VariableInfo v;
            v.name = "tricky";
            v.type = vehicle_sil::control::ValueType::Enum;
            v.causality = vehicle_sil::control::Causality::Input;
            v.items = {
                {"off", 0},
                {"on", 1},
                {"five", 5},
                {"+5", 7},
                {"0X1F", 8},
                {"thirtyone", 31},
            };
            participant.variables.push_back(std::move(v));
        }
    }
    return cat;
}

TEST_CASE(scenario_yaml_v2_version_and_json_mode_boundaries)
{
    // 1. YAML v1 rejected with format-version + migration tool hint.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 1\nsteps:\n  - set: { Body.level: 1 }\n", catalog());
        CHECK(!r.scenario.has_value());
        CHECK(!r.findings.empty());
        CHECK(r.findings[0].code == "format-version");
        CHECK(r.findings[0].message.find("python3 -m vehicle_sil_control migrate-check") != std::string::npos);
        CHECK(r.findings[0].message.find("PYTHONPATH=<tools>/python") != std::string::npos);
    }

    // 2. Non-integer format versions rejected in YAML.
    for (const char* badVer : {"2.0", "\"2\"", "true", "3"})
    {
        const ScenarioRead r = read_scenario(
            std::string("vehicle_sil_scenario: ") + badVer + "\nsteps:\n  - set: { Body.level: 1 }\n", catalog());
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(),
                          [](const Finding& f) { return f.code == "format-version"; }));
    }

    // 3. Explicit .json accepts legacy v1 and v2.
    {
        ScenarioContext ctx;
        ctx.scenario_file = "legacy.json";
        const ScenarioRead v1 = read_scenario(
            R"({"vehicle_sil_scenario": 1, "steps": [{"set": {"Body.level": 7}}]})", catalog(), ctx);
        CHECK(v1.scenario.has_value());
        CHECK(std::get<std::int64_t>(v1.scenario->steps[0].writes[0].value) == 7);

        const ScenarioRead v2 = read_scenario(
            R"({"vehicle_sil_scenario": 2, "steps": [{"set": {"Body.level": 9}}]})", catalog(), ctx);
        CHECK(v2.scenario.has_value());
        CHECK(std::get<std::int64_t>(v2.scenario->steps[0].writes[0].value) == 9);
    }

    // 4. .yaml and inline YAML root flow maps stay in YAML mode (never misclassified as JSON).
    for (const std::string& file : {std::string("flow.yaml"), std::string("")})
    {
        ScenarioContext ctx;
        ctx.scenario_file = file;
        ctx.input_format = ConfigInputFormat::Yaml;

        const ScenarioRead v1Flow = read_scenario(
            "{ vehicle_sil_scenario: 1, steps: [{ set: { Body.level: 1 } }] }", catalog(), ctx);
        CHECK(!v1Flow.scenario.has_value());
        CHECK(std::any_of(v1Flow.findings.begin(), v1Flow.findings.end(), [](const Finding& f) {
            return f.code == "format-version" &&
                   f.message.find("python3 -m vehicle_sil_control migrate-check") != std::string::npos &&
                   f.message.find("PYTHONPATH=<tools>/python") != std::string::npos;
        }));

        const ScenarioRead v2Flow = read_scenario(
            "{ vehicle_sil_scenario: 2, steps: [{ set: { Body.level: +5 } }] }", catalog(), ctx);
        CHECK(v2Flow.scenario.has_value());
        CHECK(std::get<std::int64_t>(v2Flow.scenario->steps[0].writes[0].value) == 5);

        const ScenarioRead badNumFlow = read_scenario(
            "{ vehicle_sil_scenario: 2, steps: [{ set: { Body.level: 010 } }] }", catalog(), ctx);
        CHECK(!badNumFlow.scenario.has_value());
        CHECK(std::any_of(badNumFlow.findings.begin(), badNumFlow.findings.end(),
                          [](const Finding& f) { return f.code == "yaml-number-spelling"; }));
    }

    // 5. Template YAML v1 rejected with migration hint; legacy JSON template v1 accepted via .json path.
    {
        std::map<std::string, std::string> files;
        files["templates/old.yaml"] =
            "vehicle_sil_scenario_template: 1\nsteps:\n  - set: { Body.level: 1 }\n";
        files["templates/float_ver.yaml"] =
            "vehicle_sil_scenario_template: 2.0\nsteps:\n  - set: { Body.level: 1 }\n";
        files["templates/legacy.json"] =
            R"({"vehicle_sil_scenario_template": 1, "steps": [{"set": {"Body.level": 4}}]})";
        ScenarioContext ctx;
        ctx.scenario_file = "scenarios/s.yaml";
        ctx.read_template = [&](const std::string& p, std::string& prob) -> std::optional<std::string> {
            const auto it = files.find(p);
            if (it == files.end())
            {
                prob = "not found";
                return std::nullopt;
            }
            return it->second;
        };

        const ScenarioRead rOld = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/old.yaml\n", catalog(), ctx);
        CHECK(!rOld.scenario.has_value());
        CHECK(std::any_of(rOld.findings.begin(), rOld.findings.end(), [](const Finding& f) {
            return f.code == "format-version" &&
                   f.message.find("python3 -m vehicle_sil_control migrate-check") != std::string::npos &&
                   f.message.find("PYTHONPATH=<tools>/python") != std::string::npos;
        }));

        const ScenarioRead rFloat = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/float_ver.yaml\n", catalog(), ctx);
        CHECK(!rFloat.scenario.has_value());
        CHECK(std::any_of(rFloat.findings.begin(), rFloat.findings.end(),
                          [](const Finding& f) { return f.code == "format-version"; }));

        const ScenarioRead rJson = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: templates/legacy.json\n", catalog(), ctx);
        CHECK(rJson.scenario.has_value());
        CHECK(std::get<std::int64_t>(rJson.scenario->steps[0].writes[0].value) == 4);
    }
}

TEST_CASE(scenario_yaml_v2_core_scalars_enums_and_forbidden_spellings)
{
    // 1. Core scalars: on/off/yes/no as String, True/FALSE as Bool, +5/0x0A as Int, .5/1./1e3/1.0 as Real.
    {
        const ScenarioRead ok = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "name: on\n"
            "params:\n"
            "  b_true: True\n"
            "  b_false: FALSE\n"
            "  i_plus: +5\n"
            "  i_hex: 0x000A\n"
            "  r_dot: .5\n"
            "  r_trail: 1.\n"
            "  r_exp: 1e2\n"
            "  s_word: yes\n"
            "  s_id: Engine_1\n"
            "  s_port: 010_port\n"
            "  s_date: 2026-12-07\n"
            "  s_ratio: 1:10\n"
            "steps:\n"
            "  - name: off\n"
            "    after_ms: +5\n"
            "    set:\n"
            "      Body.level: 0x0A\n"
            "      Door.level: \"${i_plus}\"\n"
            "      Door.lamp: \"${b_true}\"\n"
            "      Body.lamp: \"${b_false}\"\n"
            "      Body.ratio: \"${r_dot}\"\n"
            "      Door.ratio: 1.\n"
            "  - name: \"${s_word} ${s_id} ${s_port} ${s_date} ${s_ratio}\"\n"
            "    after_ms: 0x0A\n"
            "    expect:\n"
            "      Body.body.speed: { le: \"${r_exp}\" }\n"
            "      Body.level: \"${i_hex}\"\n",
            catalog());
        CHECK(lines(ok.findings).empty());
        CHECK(ok.scenario.has_value());
        CHECK(ok.scenario->name == "on");
        CHECK(ok.scenario->steps[0].name == "off");
        CHECK_EQ(ok.scenario->steps[0].after_ms, std::int64_t{5});
        CHECK_EQ(ok.scenario->steps[1].after_ms, std::int64_t{10});
        CHECK(ok.scenario->steps[1].name == "yes Engine_1 010_port 2026-12-07 1:10");

        // Verify authoritative ParamValue::kind preservation for root params.
        const auto find_param = [&](std::string_view n) -> const ParamValue* {
            for (const ParamValue& p : ok.params)
            {
                if (p.name == n)
                {
                    return &p;
                }
            }
            return nullptr;
        };
        CHECK(find_param("b_true") && find_param("b_true")->kind == ParamValueKind::Bool &&
              find_param("b_true")->bool_value);
        CHECK(find_param("b_false") && find_param("b_false")->kind == ParamValueKind::Bool &&
              !find_param("b_false")->bool_value);
        CHECK(find_param("i_plus") && find_param("i_plus")->kind == ParamValueKind::Int &&
              find_param("i_plus")->int_value == 5);
        CHECK(find_param("i_hex") && find_param("i_hex")->kind == ParamValueKind::Int &&
              find_param("i_hex")->int_value == 10);
        CHECK(find_param("r_dot") && find_param("r_dot")->kind == ParamValueKind::Real &&
              std::fabs(find_param("r_dot")->real_value - 0.5) < 1e-12);
        CHECK(find_param("s_word") && find_param("s_word")->kind == ParamValueKind::String);
    }

    // 2. Integer fields reject Real (1e3, 1.0); bool fields reject on/off/yes/no/tRuE.
    for (const char* realLit : {"1e3", "1.0", ".5"})
    {
        const ScenarioRead r = read_scenario(
            std::string("vehicle_sil_scenario: 2\nsteps:\n  - set: { Body.level: ") + realLit + " }\n", catalog());
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(),
                          [](const Finding& f) { return f.code == "scenario-value"; }));
    }
    for (const char* nonBool : {"on", "off", "yes", "no", "tRuE"})
    {
        const ScenarioRead r = read_scenario(
            std::string("vehicle_sil_scenario: 2\nsteps:\n  - set: { Door.lamp: ") + nonBool + " }\n", catalog());
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(),
                          [](const Finding& f) { return f.code == "scenario-value"; }));
    }

    // 3. Forbidden number spellings trigger yaml-number-spelling even in string/param contexts.
    for (const char* bad : {"010", "0o10", "0b1010", "1_000", "0X1F", "-0x10", ".nan", ".inf", "-.inf"})
    {
        const ScenarioRead r = read_scenario(
            std::string("vehicle_sil_scenario: 2\nname: ") + bad + "\nsteps:\n  - set: { Body.level: 1 }\n",
            catalog());
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(),
                          [](const Finding& f) { return f.code == "yaml-number-spelling"; }));
    }

    // 4. Enum name vs raw value disambiguation: 0X1F errors, 0x1F->31, "0X1F"->8, +5->5, "+5"->7, off->0, on->1.
    {
        const ScenarioCatalog cat = catalog_with_tricky_enum();
        const ScenarioRead ok = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - set: { Door.tricky: 0x1F }\n"
            "  - set: { Door.tricky: \"0X1F\" }\n"
            "  - set: { Door.tricky: +5 }\n"
            "  - set: { Door.tricky: \"+5\" }\n"
            "  - set: { Door.tricky: off }\n"
            "  - set: { Door.tricky: on }\n",
            cat);
        CHECK(lines(ok.findings).empty());
        CHECK(ok.scenario.has_value());
        CHECK_EQ(std::get<std::int64_t>(ok.scenario->steps[0].writes[0].value), std::int64_t{31});
        CHECK_EQ(std::get<std::int64_t>(ok.scenario->steps[1].writes[0].value), std::int64_t{8});
        CHECK_EQ(std::get<std::int64_t>(ok.scenario->steps[2].writes[0].value), std::int64_t{5});
        CHECK_EQ(std::get<std::int64_t>(ok.scenario->steps[3].writes[0].value), std::int64_t{7});
        CHECK_EQ(std::get<std::int64_t>(ok.scenario->steps[4].writes[0].value), std::int64_t{0});
        CHECK_EQ(std::get<std::int64_t>(ok.scenario->steps[5].writes[0].value), std::int64_t{1});

        const ScenarioRead badHex = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Door.tricky: 0X1F }\n", cat);
        CHECK(!badHex.scenario.has_value());
        CHECK(std::any_of(badHex.findings.begin(), badHex.findings.end(),
                          [](const Finding& f) { return f.code == "yaml-number-spelling"; }));
    }
}

TEST_CASE(scenario_yaml_v2_template_forwarding_and_unicode_columns)
{
    std::map<std::string, std::string> files;
    files["templates/typed_forward.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  label: { type: string }\n"
        "  flag: { type: boolean, values: [true] }\n"
        "  lvl: { type: integer }\n"
        "steps:\n"
        "  - name: \"${label}\"\n"
        "    set: { Door.lamp: \"${flag}\", Body.level: \"${lvl}\" }\n";
    files["templates/unicode_err.yaml"] =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - { name: \"🚗テスト\", set: { Body.level: 101 } }\n";

    ScenarioContext ctx;
    ctx.scenario_file = "scenarios/main.yaml";
    ctx.read_template = [&](const std::string& p, std::string& prob) -> std::optional<std::string> {
        const auto it = files.find(p);
        if (it == files.end())
        {
            prob = "not found";
            return std::nullopt;
        }
        return it->second;
    };

    // 1. Typed forwarding without YAML re-parse: "True" stays String, True matches values:[true], +5 stays Int.
    {
        const ScenarioRead ok = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params: { s: \"True\", b: True, n: +5 }\n"
            "steps:\n"
            "  - template: templates/typed_forward.yaml\n"
            "    params: { label: \"${s}\", flag: \"${b}\", lvl: \"${n}\" }\n",
            catalog(), ctx);
        CHECK(lines(ok.findings).empty());
        CHECK(ok.scenario.has_value());
        CHECK(ok.scenario->steps[0].name == "True");
        CHECK(std::get<bool>(ok.scenario->steps[0].writes[0].value));
        CHECK_EQ(std::get<std::int64_t>(ok.scenario->steps[0].writes[1].value), std::int64_t{5});
    }

    // 2. Template error reports template file, 1-based Unicode scalar column (not UTF-8 byte offset),
    //    and keeps caller location separate in call_stack.
    {
        const ScenarioRead err = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - name: 呼び出し\n"
            "    template: templates/unicode_err.yaml\n",
            catalog(), ctx);
        CHECK(!err.scenario.has_value());
        CHECK_EQ(err.findings.size(), std::size_t{1});
        const Finding& f = err.findings[0];
        CHECK(f.code == "scenario-value");
        CHECK(f.file == "scenarios/templates/unicode_err.yaml");
        CHECK_EQ(f.line, std::size_t{3});
        // Line 3: `  - { name: "🚗テスト", set: { Body.level: 101 } }`
        // Unicode scalar positions (1-based): `101` starts at column 40 (UTF-8 byte offset is 49, UTF-16 is 41).
        CHECK_EQ(f.column, std::size_t{40});
        CHECK_EQ(f.call_stack.size(), std::size_t{1});
        CHECK(f.call_stack[0].file == "scenarios/main.yaml");
        CHECK_EQ(f.call_stack[0].line, std::size_t{3});
    }

    // 3. Duplicate keys across quoting/escape variants emit yaml-duplicate-key with first & second locations.
    {
        const ScenarioRead dup = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "params:\n"
            "  \"a\": 1\n"
            "  \"\\x61\": 2\n"
            "steps:\n"
            "  - set: { Body.level: 1 }\n",
            catalog());
        CHECK(!dup.scenario.has_value());
        CHECK(std::any_of(dup.findings.begin(), dup.findings.end(), [](const Finding& f) {
            return f.code == "yaml-duplicate-key" && f.line == 4 && f.column == 3 &&
                   f.message.find("line 3, column 3") != std::string::npos;
        }));
    }
}

TEST_CASE(codec_yaml_v1_contract_headers_nullability_and_exact_rationals)
{
    // 1. Missing or invalid vehicle_sil_codec header rejected with [yaml-format-version].
    {
        const auto missing = parse_codec_yaml_to_document(
            "messages:\n"
            "  - name: M\n"
            "    pgn: 0xFF10\n"
            "    length: 8\n"
            "    signals: [{ name: s, start_bit: 0, length: 8 }]\n",
            "legacy.yaml");
        CHECK(!missing.document.has_value());
        CHECK(missing.error.find("[yaml-format-version]") != std::string::npos);
        CHECK(missing.error.find("python3 -m vehicle_sil_control migrate-check") != std::string::npos);
        CHECK(missing.error.find("PYTHONPATH=<tools>/python") != std::string::npos);
    }
    for (const char* badVer : {"2", "1.0", "\"1\"", "true", "null"})
    {
        const auto res = parse_codec_yaml_to_document(
            std::string("vehicle_sil_codec: ") + badVer +
                "\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n"
                "    signals: [{ name: s, start_bit: 0, length: 8 }]\n",
            "badver.yaml");
        CHECK(!res.document.has_value());
        CHECK(res.error.find("[yaml-format-version]") != std::string::npos);
    }

    // 2. Forbidden YAML constructs and number spellings rejected.
    const std::vector<std::string> badInputs = {
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 0b100\n    signals: []\n",
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0XFF10\n    length: 8\n    signals: []\n",
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n"
        "    signals: [{ name: s, start_bit: 010, length: 8 }]\n",
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n"
        "    signals: [{ name: s, start_bit: 0, length: 8, values: { y: 1_0 } }]\n",
        "%YAML 1.1\n---\nvehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n    signals: []\n",
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: !!int 010\n    length: 8\n    signals: []\n",
        "vehicle_sil_codec: 1\nbase: &b { length: 8 }\nmessages:\n  - name: M\n    pgn: 0xFF10\n    <<: *b\n    signals: []\n",
    };
    for (const std::string& input : badInputs)
    {
        const auto res = parse_codec_yaml_to_document(input, "bad.yaml");
        CHECK(!res.document.has_value());
    }

    // 3. Strict nullability: proprietary_a: null allowed (PGN 0xEF00); other optional keys reject null with omit hint.
    {
        const auto propNull = parse_codec_yaml_to_document(
            "vehicle_sil_codec: 1\n"
            "messages:\n"
            "  - name: PropA\n"
            "    proprietary_a: null\n"
            "    length: 8\n"
            "    signals: [{ name: s, start_bit: 0, length: 8, values: { off: 0, on: 1 } }]\n",
            "prop_a.yaml");
        CHECK(propNull.document.has_value());
        CHECK_EQ(propNull.document->messages.size(), std::size_t{1});
        CHECK_EQ(propNull.document->messages[0].pgn, std::uint32_t{0xEF00});
    }
    const std::vector<std::string> nullRejects = {
        "vehicle_sil_codec: 1\nnamespace: null\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n    signals: []\n",
        "vehicle_sil_codec: 1\nindicator_profiles: null\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n    signals: []\n",
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n    selector: null\n    signals: []\n",
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    sa: null\n    length: 8\n    signals: []\n",
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    proprietary_a: { data_page: null }\n    length: 8\n    signals: []\n",
        "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n"
        "    signals: [{ name: s, start_bit: 0, length: 8, unit: null }]\n",
    };
    for (const std::string& input : nullRejects)
    {
        const auto res = parse_codec_yaml_to_document(input, "null_bad.yaml");
        CHECK(!res.document.has_value());
        CHECK(res.error.find("omit") != std::string::npos);
    }

    // 4. Exact rational math: fractions, decimal strings, strict syntax rejection, and exact min/max rounding.
    {
        const auto exact = parse_codec_yaml_to_document(
            "vehicle_sil_codec: 1\n"
            "messages:\n"
            "  - name: Exact\n"
            "    pgn: 0xFF20\n"
            "    length: 8\n"
            "    signals:\n"
            "      - name: frac_unquoted\n"
            "        start_bit: 0\n"
            "        length: 16\n"
            "        scale: 1/8\n"
            "        offset: \"-10\"\n"
            "      - name: frac_quoted\n"
            "        start_bit: 16\n"
            "        length: 16\n"
            "        scale: \"1/8\"\n"
            "      - name: exp_str\n"
            "        start_bit: 32\n"
            "        length: 16\n"
            "        scale: \"1e-3\"\n"
            "      - name: tight_min\n"
            "        start_bit: 48\n"
            "        length: 8\n"
            "        scale: 1\n"
            "        offset: 0\n"
            "        min: 1.00000000000000001\n",
            "exact.yaml");
        CHECK(exact.document.has_value());
        const auto& sigs = exact.document->messages[0].signals;
        CHECK_EQ(sigs.size(), std::size_t{4});
        CHECK(std::fabs(sigs[0].layout.scale - 0.125) < 1e-15);
        CHECK(std::fabs(sigs[0].layout.offset - (-10.0)) < 1e-15);
        CHECK(std::fabs(sigs[1].layout.scale - 0.125) < 1e-15);
        CHECK(std::fabs(sigs[2].layout.scale - 0.001) < 1e-15);
        // Exact decimal 1.00000000000000001 > 1, so ceil(min) = 2 (not 1 from double rounding).
        CHECK_EQ(sigs[3].layout.raw_min, std::uint64_t{2});

        // Zero with large exponent and trailing fractional zeros stay exact in 128-bit arithmetic.
        const auto zeroAndTrailing = parse_codec_yaml_to_document(
            "vehicle_sil_codec: 1\n"
            "messages:\n"
            "  - name: ExactEdge\n"
            "    pgn: 0xFF21\n"
            "    length: 8\n"
            "    signals:\n"
            "      - name: zero_exp_offset\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            "        scale: 1\n"
            "        offset: \"0e500\"\n"
            "        min: 1.00000000000000001\n"
            "      - name: trailing_zeros_min\n"
            "        start_bit: 8\n"
            "        length: 8\n"
            "        scale: 1\n"
            "        offset: 0\n"
            "        min: \"1.000000000000000010000000000000000000000\"\n",
            "exact_edge.yaml");
        CHECK(zeroAndTrailing.document.has_value());
        CHECK_EQ(zeroAndTrailing.document->messages[0].signals[0].layout.raw_min, std::uint64_t{2});
        CHECK_EQ(zeroAndTrailing.document->messages[0].signals[1].layout.raw_min, std::uint64_t{2});
    }
    for (const char* badScale : {"\"010\"", "\" 1/8 \"", "\"1/0\"", "\"0x10\""})
    {
        const auto res = parse_codec_yaml_to_document(
            std::string("vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n"
                        "    signals: [{ name: s, start_bit: 0, length: 8, scale: ") +
                badScale + " }]\n",
            "bad_scale.yaml");
        CHECK(!res.document.has_value());
    }

    // Undocumented raw_min/raw_max keys are rejected as unknown keys (matching Python/GUI/codegen/schema),
    // while min/max remain accepted as the documented physical-bounds control.
    for (const char* badKey : {"raw_min", "raw_max"})
    {
        const auto res = parse_codec_yaml_to_document(
            std::string("vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n"
                        "    signals: [{ name: s, start_bit: 0, length: 8, ") +
                badKey + ": 10 }]\n",
            "raw_bounds.yaml");
        CHECK(!res.document.has_value());
        CHECK(res.error.find(std::string("unknown key '") + badKey + "'") != std::string::npos);
    }
    {
        const auto ctrl = parse_codec_yaml_to_document(
            "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    pgn: 0xFF10\n    length: 8\n"
            "    signals: [{ name: s, start_bit: 0, length: 8, min: 10, max: 100 }]\n",
            "phys_bounds.yaml");
        CHECK(ctrl.document.has_value());
        CHECK_EQ(ctrl.document->messages[0].signals[0].layout.raw_min, std::uint64_t{10});
        CHECK_EQ(ctrl.document->messages[0].signals[0].layout.raw_max, std::uint64_t{100});
    }
}

} // namespace
