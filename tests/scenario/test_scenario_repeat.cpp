// SPDX-License-Identifier: MIT
//
// Scenario repeat pre-expansion: hand-written equivalence, outer timing inheritance,
// absolute at_ms rejection (direct and via template), fail-fast O(1) validation,
// shared expansion budget/depth with templates, parallel branch restrictions, and mid-repeat failure.
#include "scenario_test_support.hpp"

#include <chrono>
#include <cstddef>
#include <map>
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

ScenarioRead read_with_files(std::string_view text, const std::map<std::string, std::string>& files,
                             ScenarioContext ctx = {})
{
    ctx.read_file = [&files](const std::string& path, std::string& problem) -> std::optional<std::string> {
        if (const auto it = files.find(path); it != files.end())
        {
            return it->second;
        }
        problem = "not found";
        return std::nullopt;
    };
    return read_scenario(text, catalog(), ctx);
}

std::string summarize_steps(const Scenario& s)
{
    std::string out;
    for (std::size_t i = 0; i < s.steps.size(); ++i)
    {
        const ScenarioStep& st = s.steps[i];
        out += std::to_string(i + 1) + ":" + step_kind_name(st.kind) + ":";
        if (st.at_ms)
        {
            out += "at=" + std::to_string(*st.at_ms);
        }
        else
        {
            out += "after=" + std::to_string(st.after_ms);
        }
        out += ":" + st.text + "\n";
    }
    return out;
}

} // namespace

TEST_CASE(scenario_repeat_matches_hand_written_expansion_and_execution)
{
    const std::string repeated =
        "vehicle_sil_scenario: 2\n"
        "name: repeated throttle\n"
        "steps:\n"
        "  - repeat: 2\n"
        "    steps:\n"
        "      - set: { Body.level: 50 }\n"
        "      - after_ms: 100\n"
        "        expect: { Body.body.speed: { ge: 0 } }\n"
        "      - set: { Body.level: 0 }\n"
        "      - after_ms: 100\n"
        "        expect: { Body.body.speed: { ge: 0 } }\n";

    const std::string handWritten =
        "vehicle_sil_scenario: 2\n"
        "name: repeated throttle\n"
        "steps:\n"
        "  - set: { Body.level: 50 }\n"
        "  - after_ms: 100\n"
        "    expect: { Body.body.speed: { ge: 0 } }\n"
        "  - set: { Body.level: 0 }\n"
        "  - after_ms: 100\n"
        "    expect: { Body.body.speed: { ge: 0 } }\n"
        "  - set: { Body.level: 50 }\n"
        "  - after_ms: 100\n"
        "    expect: { Body.body.speed: { ge: 0 } }\n"
        "  - set: { Body.level: 0 }\n"
        "  - after_ms: 100\n"
        "    expect: { Body.body.speed: { ge: 0 } }\n";

    const ScenarioRead rRep = read_scenario(repeated, catalog());
    const ScenarioRead rHand = read_scenario(handWritten, catalog());
    CHECK(rRep.scenario.has_value());
    CHECK(rHand.scenario.has_value());
    CHECK(lines(rRep.findings).empty());
    CHECK(lines(rHand.findings).empty());
    CHECK_EQ(rRep.steps, std::size_t{8});
    CHECK_EQ(rRep.scenario->steps.size(), std::size_t{8});
    CHECK(summarize_steps(*rRep.scenario) == summarize_steps(*rHand.scenario));

    // Preserves source YAML line numbers on each repeated step (lines 6, 7, 9, 10).
    CHECK_EQ(rRep.scenario->steps[0].line, std::size_t{6});
    CHECK_EQ(rRep.scenario->steps[1].line, std::size_t{7});
    CHECK_EQ(rRep.scenario->steps[4].line, std::size_t{6});
    CHECK_EQ(rRep.scenario->steps[7].line, std::size_t{10});
    CHECK(rRep.scenario->steps[0].call_stack.empty());

    // Identical execution timestamps, verdicts, and applied writes across all receive orders.
    const auto run_and_capture = [](const Scenario& s, std::string& writesOut) {
        World w;
        const ScenarioRun run = w.run(s);
        writesOut = applied(w, "Body.level");
        return run;
    };
    std::string repWrites, handWrites;
    const ScenarioRun runRep = run_and_capture(*rRep.scenario, repWrites);
    const ScenarioRun runHand = run_and_capture(*rHand.scenario, handWrites);
    CHECK(runRep.status == ScenarioStatus::Passed);
    CHECK(runHand.status == ScenarioStatus::Passed);
    CHECK(repWrites == handWrites);
    CHECK_EQ(runRep.steps.size(), runHand.steps.size());
    for (std::size_t i = 0; i < runRep.steps.size(); ++i)
    {
        CHECK(runRep.steps[i].status == runHand.steps[i].status);
        CHECK(runRep.steps[i].start == runHand.steps[i].start);
        CHECK(runRep.steps[i].at == runHand.steps[i].at);
        CHECK(runRep.steps[i].end == runHand.steps[i].end);
    }
    // Verify policy-invariance (all receive orders produce the same result for repeat).
    (void)one_result(*rRep.scenario);
    (void)one_result(*rHand.scenario);
}

TEST_CASE(scenario_repeat_outer_timing_applies_once_and_rejects_inner_at_ms)
{
    // Outer at_ms + inner after_ms applies once on iteration 0 only.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 100\n"
            "    repeat: 3\n"
            "    steps:\n"
            "      - after_ms: 15\n"
            "        set: { Body.level: 10 }\n"
            "      - after_ms: 25\n"
            "        set: { Body.level: 20 }\n",
            catalog());
        CHECK(r.scenario.has_value());
        CHECK(lines(r.findings).empty());
        CHECK_EQ(r.scenario->steps.size(), std::size_t{6});
        CHECK(r.scenario->steps[0].at_ms.has_value());
        CHECK_EQ(*r.scenario->steps[0].at_ms, 115);
        CHECK(!r.scenario->steps[1].at_ms.has_value());
        CHECK_EQ(r.scenario->steps[1].after_ms, 25);
        CHECK(!r.scenario->steps[2].at_ms.has_value());
        CHECK_EQ(r.scenario->steps[2].after_ms, 15);
        CHECK(!r.scenario->steps[4].at_ms.has_value());
        CHECK_EQ(r.scenario->steps[4].after_ms, 15);
    }

    // Outer after_ms applies once on iteration 0 only.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    set: { Body.level: 1 }\n"
            "  - after_ms: 40\n"
            "    repeat: 2\n"
            "    steps:\n"
            "      - after_ms: 5\n"
            "        set: { Body.level: 2 }\n"
            "      - after_ms: 10\n"
            "        set: { Body.level: 3 }\n",
            catalog());
        CHECK(r.scenario.has_value());
        CHECK(lines(r.findings).empty());
        CHECK_EQ(r.scenario->steps.size(), std::size_t{5});
        CHECK_EQ(r.scenario->steps[1].after_ms, 45);
        CHECK_EQ(r.scenario->steps[2].after_ms, 10);
        CHECK_EQ(r.scenario->steps[3].after_ms, 5);
        CHECK_EQ(r.scenario->steps[4].after_ms, 10);
    }

    // Direct at_ms inside repeat is rejected immediately.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - repeat: 5\n"
            "    steps:\n"
            "      - at_ms: 10\n"
            "        set: { Body.level: 1 }\n",
            catalog());
        CHECK(!r.scenario.has_value());
        CHECK_EQ(r.findings.size(), std::size_t{1});
        CHECK(r.findings[0].code == "scenario-time");
        CHECK_EQ(r.findings[0].line, std::size_t{5});
    }

    // at_ms inside a template called from repeat is rejected (with template provenance).
    {
        const std::map<std::string, std::string> files = {
            {"templates/abs.yaml",
             "vehicle_sil_scenario_template: 2\n"
             "steps:\n"
             "  - at_ms: 20\n"
             "    set: { Body.level: 1 }\n"},
        };
        const ScenarioRead r = read_with_files(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - repeat: 3\n"
            "    steps:\n"
            "      - template: templates/abs.yaml\n",
            files);
        CHECK(!r.scenario.has_value());
        CHECK_EQ(r.findings.size(), std::size_t{1});
        CHECK(r.findings[0].code == "scenario-time");
        CHECK(r.findings[0].file == "templates/abs.yaml");
        CHECK_EQ(r.findings[0].line, std::size_t{3});
        CHECK(!r.findings[0].call_stack.empty());
    }

    // at_ms on a nested repeat or parallel step inside repeat is rejected.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - repeat: 2\n"
            "    steps:\n"
            "      - at_ms: 10\n"
            "        repeat: 2\n"
            "        steps:\n"
            "          - set: { Body.level: 1 }\n",
            catalog());
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("scenario-time:") != std::string::npos);
    }
}

TEST_CASE(scenario_repeat_fail_fast_validation_and_shared_budget_limits)
{
    // Invalid repeat counts: 0, negative, float, bool, string, overflow, null.
    for (const char* bad : {"0", "-1", "-100", "1.5", "2.0", "true", "\"2\"", "null", "99999999999999999999999"})
    {
        const ScenarioRead r = read_scenario(
            std::string("vehicle_sil_scenario: 2\nsteps:\n  - repeat: ") + bad +
                "\n    steps:\n      - set: { Body.level: 1 }\n",
            catalog());
        CHECK(!r.scenario.has_value());
        CHECK(!r.findings.empty());
    }

    // Missing steps, empty steps, non-list steps.
    {
        const ScenarioRead missing = read_scenario("vehicle_sil_scenario: 2\nsteps:\n  - repeat: 2\n", catalog());
        CHECK(!missing.scenario.has_value());
        CHECK(lines(missing.findings).find("missing-key:") != std::string::npos);

        const ScenarioRead empty =
            read_scenario("vehicle_sil_scenario: 2\nsteps:\n  - repeat: 2\n    steps: []\n", catalog());
        CHECK(!empty.scenario.has_value());
        CHECK(lines(empty.findings).find("value:") != std::string::npos);
    }

    // Fail-fast O(1): huge repeat with empty body or valid/invalid body must never iterate.
    {
        const auto t0 = std::chrono::steady_clock::now();
        const ScenarioRead hugeEmpty =
            read_scenario("vehicle_sil_scenario: 2\nsteps:\n  - repeat: 1000000\n    steps: []\n", catalog());
        const ScenarioRead hugeBody = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - repeat: 1000000\n    steps:\n      - set: { Body.level: 1 }\n",
            catalog());
        const ScenarioRead hugeBadBody = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - repeat: 1000000\n    steps:\n      - set: { Unknown.x: 1 }\n",
            catalog());
        const auto elapsed = std::chrono::steady_clock::now() - t0;
        CHECK(!hugeEmpty.scenario.has_value());
        CHECK(!hugeBody.scenario.has_value());
        CHECK(!hugeBadBody.scenario.has_value());
        CHECK(lines(hugeBody.findings).find("scenario-template-steps:") != std::string::npos);
        CHECK(lines(hugeBadBody.findings).find("scenario-template-steps:") != std::string::npos);
        CHECK(elapsed < 2s);
    }

    // Error inside repeat body stops after iteration 0 (single error, never multiplied by count).
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - repeat: 500\n"
            "    steps:\n"
            "      - set: { Body.level: 999999 }\n",
            catalog());
        CHECK(!r.scenario.has_value());
        CHECK_EQ(r.findings.size(), std::size_t{1});
        CHECK(r.findings[0].code == "scenario-value");
    }

    // Exact 10,000 pass vs 10,001 fail at root level (closing the !is_root() gap).
    {
        const ScenarioRead pass10k = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - repeat: 10000\n    steps:\n      - set: { Body.level: 1 }\n",
            catalog());
        CHECK(pass10k.scenario.has_value());
        CHECK(lines(pass10k.findings).empty());
        CHECK_EQ(pass10k.scenario->steps.size(), std::size_t{10000});

        const ScenarioRead fail10001 = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - repeat: 10001\n    steps:\n      - set: { Body.level: 1 }\n",
            catalog());
        CHECK(!fail10001.scenario.has_value());
        CHECK(lines(fail10001.findings).find("scenario-template-steps:") != std::string::npos);
    }

    // Shared budget between template and repeat: 6,000 + 4,000 passes; 6,000 + 4,001 fails.
    {
        std::string hundred = "vehicle_sil_scenario_template: 2\nsteps:\n";
        for (int i = 0; i < 100; ++i)
        {
            hundred += "  - set: { Body.level: 1 }\n";
        }
        const std::map<std::string, std::string> files = {{"templates/hundred.yaml", hundred}};
        std::string base = "vehicle_sil_scenario: 2\nsteps:\n";
        for (int i = 0; i < 60; ++i)
        {
            base += "  - template: templates/hundred.yaml\n";
        }
        const ScenarioRead sharedPass =
            read_with_files(base + "  - repeat: 4000\n    steps:\n      - set: { Body.level: 2 }\n", files);
        CHECK(sharedPass.scenario.has_value());
        CHECK_EQ(sharedPass.scenario->steps.size(), std::size_t{10000});

        const ScenarioRead sharedFail =
            read_with_files(base + "  - repeat: 4001\n    steps:\n      - set: { Body.level: 2 }\n", files);
        CHECK(!sharedFail.scenario.has_value());
        CHECK(lines(sharedFail.findings).find("scenario-template-steps:") != std::string::npos);
    }

    // Shared nesting depth: 16 nested repeats pass, 17 fail; mixed template + repeat 8+8 passes, 8+9 fails.
    {
        auto make_nested_repeat = [](int depth, const std::string& leaf) {
            std::string out = "vehicle_sil_scenario: 2\nsteps:\n";
            for (int d = 0; d < depth; ++d)
            {
                const std::string ind(static_cast<std::size_t>(d * 4 + 2), ' ');
                out += ind + "- repeat: 1\n" + ind + "  steps:\n";
            }
            out += std::string(static_cast<std::size_t>(depth * 4 + 2), ' ') + leaf + "\n";
            return out;
        };
        const ScenarioRead d16 = read_scenario(make_nested_repeat(16, "- set: { Body.level: 1 }"), catalog());
        CHECK(d16.scenario.has_value());
        CHECK_EQ(d16.scenario->steps.size(), std::size_t{1});

        const ScenarioRead d17 = read_scenario(make_nested_repeat(17, "- set: { Body.level: 1 }"), catalog());
        CHECK(!d17.scenario.has_value());
        CHECK(lines(d17.findings).find("scenario-template-depth:") != std::string::npos);

        // Mixed 8 templates + 8 repeats = 16 passes; 8 templates + 9 repeats = 17 fails.
        std::map<std::string, std::string> files;
        for (int i = 1; i <= 7; ++i)
        {
            files["templates/t" + std::to_string(i) + ".yaml"] =
                "vehicle_sil_scenario_template: 2\nsteps:\n  - template: t" + std::to_string(i + 1) + ".yaml\n";
        }
        auto make_nested_repeat_body = [](int depth) {
            std::string out = "vehicle_sil_scenario_template: 2\nsteps:\n";
            for (int d = 0; d < depth; ++d)
            {
                const std::string ind(static_cast<std::size_t>(d * 4 + 2), ' ');
                out += ind + "- repeat: 1\n" + ind + "  steps:\n";
            }
            out += std::string(static_cast<std::size_t>(depth * 4 + 2), ' ') + "- set: { Body.level: 1 }\n";
            return out;
        };
        files["templates/t8.yaml"] = make_nested_repeat_body(8);
        const ScenarioRead mix16 =
            read_with_files("vehicle_sil_scenario: 2\nsteps:\n  - template: templates/t1.yaml\n", files);
        CHECK(mix16.scenario.has_value());
        CHECK_EQ(mix16.scenario->steps.size(), std::size_t{1});

        files["templates/t8.yaml"] = make_nested_repeat_body(9);
        const ScenarioRead mix17 =
            read_with_files("vehicle_sil_scenario: 2\nsteps:\n  - template: templates/t1.yaml\n", files);
        CHECK(!mix17.scenario.has_value());
        CHECK(lines(mix17.findings).find("scenario-template-depth:") != std::string::npos);
    }

    // Non-repeating, non-template scenario with > 10,000 root steps keeps working (no new cap).
    {
        std::string plain = "vehicle_sil_scenario: 2\nsteps:\n";
        plain.reserve(10005 * 28);
        for (int i = 0; i < 10005; ++i)
        {
            plain += "  - set: { Body.level: 1 }\n";
        }
        const ScenarioRead r = read_scenario(plain, catalog());
        CHECK(r.scenario.has_value());
        CHECK_EQ(r.scenario->steps.size(), std::size_t{10005});
    }
}

TEST_CASE(scenario_repeat_parameters_templates_parallel_and_mid_failure)
{
    // Parameterized repeat count + parameter inside body + template inside repeat.
    {
        const std::map<std::string, std::string> files = {
            {"templates/pulse.yaml",
             "vehicle_sil_scenario_template: 2\n"
             "parameters:\n"
             "  lvl: { type: integer }\n"
             "steps:\n"
             "  - set: { Body.level: \"${lvl}\" }\n"
             "  - after_ms: 10\n"
             "    set: { Body.level: 0 }\n"},
        };
        ScenarioContext ctx;
        ctx.params.push_back(param("cycles", "3", ParamSource::CommandLine));
        ctx.params.push_back(param("hi", "40", ParamSource::CommandLine));
        const ScenarioRead r = read_with_files(
            "vehicle_sil_scenario: 2\n"
            "params:\n"
            "  cycles: 2\n"
            "  hi: 20\n"
            "steps:\n"
            "  - repeat: \"${cycles}\"\n"
            "    steps:\n"
            "      - template: templates/pulse.yaml\n"
            "        params: { lvl: \"${hi}\" }\n",
            files, ctx);
        CHECK(r.scenario.has_value());
        CHECK(r.usage_errors.empty());
        CHECK_EQ(r.scenario->steps.size(), std::size_t{6});
        CHECK(r.scenario->steps[0].file == "templates/pulse.yaml");
        CHECK(!r.scenario->steps[0].call_stack.empty());
    }

    // Parallel branch restrictions are NOT bypassed via repeat.
    {
        const ScenarioRead badExpect = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - parallel:\n"
            "      branches:\n"
            "        - steps:\n"
            "            - repeat: 2\n"
            "              steps:\n"
            "                - expect: { Body.level: 0 }\n",
            catalog());
        CHECK(!badExpect.scenario.has_value());
        CHECK(lines(badExpect.findings).find("cannot be used inside a parallel branch") != std::string::npos);

        const ScenarioRead conflict = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - parallel:\n"
            "      branches:\n"
            "        - steps:\n"
            "            - repeat: 2\n"
            "              steps:\n"
            "                - set: { Body.level: 10 }\n"
            "                - after_ms: 20\n"
            "                  set: { Body.level: 20 }\n"
            "        - steps:\n"
            "            - after_ms: 20\n"
            "              set: { Body.level: 30 }\n",
            catalog());
        CHECK(!conflict.scenario.has_value());
        CHECK(lines(conflict.findings).find("scenario-parallel-conflict:") != std::string::npos);

        const ScenarioRead okParallel = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - parallel:\n"
            "      branches:\n"
            "        - steps:\n"
            "            - repeat: 2\n"
            "              steps:\n"
            "                - set: { Body.level: 10 }\n"
            "                - after_ms: 20\n"
            "                  set: { Body.level: 20 }\n"
            "        - steps:\n"
            "            - set: { Door.lamp: true }\n",
            catalog());
        CHECK(okParallel.scenario.has_value());
        CHECK_EQ(okParallel.scenario->steps.size(), std::size_t{5});
        CHECK_EQ(okParallel.scenario->parallel_groups.size(), std::size_t{1});
        CHECK_EQ(okParallel.scenario->parallel_groups[0].length_ms, 40);
    }

    // Mid-repeat failure matches hand-written: exact failed step index, timestamp, and not_run tail.
    // Iteration 1 passes (level_changed_at_ms == 0 at 20 ms); iteration 1 sets level=0 at 40 ms (changed_at=40);
    // iteration 2 sets level=50 at 60 ms (changed_at=60) and fails expect at 80 ms; remaining step of iteration 2
    // (at 100 ms) and all of iteration 3 stay NotRun.
    {
        const std::string repYaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - repeat: 3\n"
            "    steps:\n"
            "      - after_ms: 20\n"
            "        set: { Body.level: 50 }\n"
            "      - after_ms: 20\n"
            "        expect: { Body.level_changed_at_ms: 20 }\n"
            "      - after_ms: 20\n"
            "        set: { Body.level: 0 }\n";
        const std::string handYaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - after_ms: 20\n"
            "    set: { Body.level: 50 }\n"
            "  - after_ms: 20\n"
            "    expect: { Body.level_changed_at_ms: 20 }\n"
            "  - after_ms: 20\n"
            "    set: { Body.level: 0 }\n"
            "  - after_ms: 20\n"
            "    set: { Body.level: 50 }\n"
            "  - after_ms: 20\n"
            "    expect: { Body.level_changed_at_ms: 20 }\n"
            "  - after_ms: 20\n"
            "    set: { Body.level: 0 }\n"
            "  - after_ms: 20\n"
            "    set: { Body.level: 50 }\n"
            "  - after_ms: 20\n"
            "    expect: { Body.level_changed_at_ms: 20 }\n"
            "  - after_ms: 20\n"
            "    set: { Body.level: 0 }\n";

        const ScenarioRead rRep = read_scenario(repYaml, catalog());
        const ScenarioRead rHand = read_scenario(handYaml, catalog());
        CHECK(rRep.scenario.has_value());
        CHECK(rHand.scenario.has_value());

        World wRep;
        World wHand;
        const ScenarioRun runRep = wRep.run(*rRep.scenario);
        const ScenarioRun runHand = wHand.run(*rHand.scenario);
        CHECK(runRep.status == ScenarioStatus::Failed);
        CHECK(runHand.status == ScenarioStatus::Failed);
        CHECK(applied(wRep, "Body.level") == applied(wHand, "Body.level"));
        CHECK_EQ(runRep.steps.size(), std::size_t{9});
        CHECK_EQ(runHand.steps.size(), std::size_t{9});
        for (std::size_t i = 0; i < 9; ++i)
        {
            CHECK(runRep.steps[i].status == runHand.steps[i].status);
            CHECK(runRep.steps[i].start == runHand.steps[i].start);
            CHECK(runRep.steps[i].at == runHand.steps[i].at);
        }
        CHECK(runRep.steps[4].status == StepStatus::Failed);
        CHECK(runRep.steps[5].status == StepStatus::NotRun);
        CHECK(runRep.steps[8].status == StepStatus::NotRun);
    }

    // Standalone check parity.
    {
        const ScenarioRead ok = check_scenario_standalone(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - repeat: 2\n"
            "    steps:\n"
            "      - set: { Engine.engine.throttle: 50 }\n"
            "      - after_ms: 50\n"
            "        expect: { Engine.engine.speed: { ge: 0 } }\n");
        CHECK(ok.scenario.has_value());
        CHECK_EQ(ok.steps, std::size_t{4});

        const ScenarioRead badAt = check_scenario_standalone(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - repeat: 2\n"
            "    steps:\n"
            "      - at_ms: 0\n"
            "        set: { Engine.engine.throttle: 50 }\n");
        CHECK(!badAt.scenario.has_value());
        CHECK(lines(badAt.findings).find("scenario-time:") != std::string::npos);
    }
}
