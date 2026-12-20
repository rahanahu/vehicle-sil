// SPDX-License-Identifier: MIT
//
// Scenario parameters, precedence, hexadecimal integer/enum literals, variant selection
// (only), absent variable/participant step skipping, and timing preservation under skips.
#include "scenario_test_support.hpp"

#include "vehicle_sil/config/check.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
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

TEST_CASE(scenario_parameters_stand_for_values_and_the_later_source_wins)
{
    const std::string text = "vehicle_sil_scenario: 2\n"
                             "params: { level: 5, mode: auto, wait: 100, unused: 1 }\n"
                             "steps:\n"
                             "  - set: { Body.level: \"${level}\", Door.mode: \"${mode}\", Door.lamp: \"${lamp}\" }\n"
                             "  - at_ms: ${wait}\n"
                             "    ramp:\n"
                             "      Body.ratio: { to: \"${ratio}\", over_ms: \"${wait}\" }\n"
                             "  - expect:\n"
                             "      Body.body.speed: { near: \"${level}\", tolerance: \"${ratio}\" }\n"
                             "    within_ms: ${wait}\n";
    ScenarioContext context;
    context.params = {param("level", "7", ParamSource::Configuration), param("lamp", "true", ParamSource::Configuration),
                      param("ratio", "0.25", ParamSource::Configuration), param("elsewhere", "1", ParamSource::Configuration),
                      param("level", "9", ParamSource::Variant), param("wait", "40", ParamSource::CommandLine)};
    const ScenarioRead r = read_scenario(text, catalog(), context);
    check_text(lines(r.findings), "");
    CHECK(r.scenario.has_value());
    std::string texts;
    for (const auto& step : r.scenario->steps)
    {
        texts += std::to_string(step.line) + ": " + step.text + "\n";
    }
    check_text(texts, "4: set Body.level = 9; Door.mode = auto (2); Door.lamp = true\n"
                      "5: ramp Body.ratio to 0.25 over 40 ms\n"
                      "8: expect Body.body.speed near 9 (tolerance 0.25) (within 40 ms)\n");
    CHECK_EQ(*r.scenario->steps[1].at_ms, std::int64_t{40});
    // What the scenario declares, then what it uses besides; not what only the configuration has.
    check_text(params_text(r.params), "level=9 variant\n"
                                      "mode=auto scenario\n"
                                      "wait=40 command_line\n"
                                      "unused=1 scenario\n"
                                      "lamp=true configuration\n"
                                      "ratio=0.25 configuration\n");
    // Without the context the defaults count, and what has none is an error once.
    const ScenarioRead alone = read_scenario(text, catalog());
    CHECK(!alone.scenario.has_value());
    check_text(lines(alone.findings),
               "E 4 scenario-param: ${lamp} has no value: give it a default in the scenario (params: { lamp: <value> }), or a "
               "value in the configuration's params, in a variant's params or with --param lamp=<value>\n"
               "E 7 scenario-param: ${ratio} has no value: give it a default in the scenario (params: { ratio: <value> }), or a "
               "value in the configuration's params, in a variant's params or with --param ratio=<value>\n");
    CHECK_EQ(alone.steps, std::size_t{3});
}

TEST_CASE(scenario_parameter_errors_say_what_to_write)
{
    const auto errors = [](const std::string& text, const ScenarioContext& context = {}) {
        return lines(read_scenario(text, catalog(), context).findings);
    };
    // Only a whole value; not a key, not a part, no expression.
    check_text(errors("vehicle_sil_scenario: 2\n"
                      "params: { n: 5, 2nd: 1, list: [1], other: \"${n}\" }\n"
                      "steps:\n"
                      "  - set: { \"Body.${n}\": 1 }\n"
                      "  - set: { Body.level: \"${n} \" }\n"
                      "  - set: { Body.level: \"${n+1}\" }\n"
                      "  - at_ms: \"${m}\"\n"
                      "    set: { Body.level: \"${m}\" }\n"),
               "E 2 value: params: '2nd' cannot be a parameter's name: use letters, digits and _ (not a digit first), as a "
               "scenario writes it in ${...}\n"
               "E 2 value: params: list must be one value (a number, true or false, or a text), not a list\n"
               "E 2 value: params: other is the text \"${n}\", but a parameter's value cannot use another parameter (${...}): "
               "write the value out\n"
               "E 4 scenario-param: 'Body.${n}': a parameter (${...}) stands for a value, not for a key or for a variable's "
               "name: write the name out\n"
               "E 5 scenario-param: '${n} ': a parameter is written ${name} (letters, digits and _) and is the whole value: it "
               "cannot be a part of a text, and there are no expressions; work the value out and give it as a parameter of "
               "its own\n"
               "E 6 scenario-param: '${n+1}': a parameter is written ${name} (letters, digits and _) and is the whole value: "
               "it cannot be a part of a text, and there are no expressions; work the value out and give it as a parameter "
               "of its own\n"
               "E 7 scenario-param: ${m} has no value (did you mean ${n}?): give it a default in the scenario (params: { m: "
               "<value> }), or a value in the configuration's params, in a variant's params or with --param m=<value>\n");
    // A value that does not fit says where it comes from.
    ScenarioContext context;
    context.params = {param("n", "high", ParamSource::CommandLine), param("t", "10", ParamSource::Variant, true)};
    check_text(errors("vehicle_sil_scenario: 2\n"
                      "params: { n: 5 }\n"
                      "steps:\n"
                      "  - set: { Body.level: \"${n}\" }\n"
                      "  - after_ms: \"${t}\"\n"
                      "    set: { Body.level: 1 }\n",
                      context),
               "E 4 scenario-value: the value of Body.level (integer) must be a whole number, not 'high' (the parameter n, from "
               "--param)\n"
               "E 5 value: after_ms must be a whole number (milliseconds of virtual time from the end of the step before it), "
               "not the text \"10\" (the parameter t, from the variant's params): write the number without quotes\n");
    // A --param that the scenario does not have changes nothing: an error, not silence. It is the
    // command line's (a usage error), not a finding of the file.
    context.params = {param("leve", "1", ParamSource::CommandLine), param("elsewhere", "1", ParamSource::Configuration)};
    const ScenarioRead near = read_scenario("vehicle_sil_scenario: 2\n"
                                            "params: { level: 5 }\n"
                                            "steps:\n"
                                            "  - set: { Body.level: \"${level}\" }\n",
                                            catalog(), context);
    check_text(lines(near.findings), "");
    check_text(lines(near.usage_errors),
               "E 0 usage: --param leve=1: the scenario has no parameter leve (did you mean level?): its parameters "
               "are level; remove the option or correct the name\n");
    const ScenarioRead none = read_scenario(kHead + "  - set: { Body.level: 2 }\n", catalog(), context);
    check_text(lines(none.findings), "");
    check_text(lines(none.usage_errors),
               "E 0 usage: --param leve=1: the scenario has no parameter leve: it uses none (a step uses one as "
               "${name}); remove the option or correct the name\n");
}

TEST_CASE(scenario_values_of_integers_and_enums_may_be_hexadecimal)
{
    // Where a value of an integer, enum, or real stands; the steps' texts stay decimal.
    ScenarioContext context;
    context.params = {param("code", "0x1f", ParamSource::CommandLine)};
    const ScenarioRead r = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "params: { code: 0, top: 0x64 }\n"
        "steps:\n"
        "  - set: { Body.level: 0x0, Body.gain: 0x7FFFFFFFFFFFFFFF, Door.mode: 0x2, Door.level: \"${top}\", Body.ratio: 0x1 }\n"
        "  - ramp: { Body.level: { from: 0x0A, to: 0x64, over_ms: 100 }, Body.ratio: { to: 0x1, over_ms: 10 } }\n"
        "  - expect: { Body.level: 0x64, Door.mode: { ne: 0x0 }, Body.gain: { ge: 0x10, le: 0x7fffffffffffffff, gt: 0xf, lt: 0x7FFFFFFFFFFFFFFF }, Body.body.speed: { le: 0x10 } }\n"
        "  - wait_until: { Body.level: { eq: \"${code}\" } }\n"
        "    timeout_ms: 10\n"
        "  - wave: { Body.level: { square: { low: 0x10, high: 0x20, period_ms: 100 }, for_ms: 200 },\n"
        "            Door.level: { sine: { amplitude: 5, period_ms: 100 }, around: 0x32, for_ms: 100 } }\n"
        "  - wave: { Body.level: { points: [[0, 0x1], [50, 0xa]] }, Door.mode: { points: [[0, 0x1], [10, 0x2]] } }\n",
        catalog(), context);
    check_text(lines(r.findings), "");
    CHECK(r.scenario.has_value());
    if (!r.scenario)
    {
        return;
    }
    std::string texts;
    for (const auto& step : r.scenario->steps)
    {
        texts += step.text + "\n";
    }
    check_text(texts, "set Body.level = 0; Body.gain = 9223372036854775807; Door.mode = auto (2); Door.level = 100; Body.ratio = 1\n"
                      "ramp Body.level from 10 to 100 over 100 ms; Body.ratio to 1 over 10 ms\n"
                      "expect Body.level eq 100; Door.mode ne off (0); Body.gain ge 16, le 9223372036854775807, gt 15, lt "
                      "9223372036854775807; Body.body.speed le 16\n"
                      "wait_until Body.level eq 31 (timeout 10 ms)\n"
                      "wave Body.level square low 16 high 32 period 100 ms for 200 ms; Door.level sine amplitude 5 period 100 ms "
                      "around 50 for 100 ms\n"
                      "wave Body.level points (2, linear) over 50 ms; Door.mode points (2, hold) over 10 ms\n");

    // What is not read, and what to write instead.
    const auto errors = [](const std::string& text) { return lines(read_scenario(text, catalog()).findings); };
    {
        const std::string e = errors(kHead + "  - set: { Body.level: 0x65, Door.level: -0x10, Body.gain: \"0x10\", Door.mode: 0X1F }\n");
        CHECK(e.find("E 3 scenario-value: the value of Body.level (integer) is 0x65 (101), outside its range (from 0 to 100)\n") != std::string::npos);
        CHECK(e.find("E 3 yaml-number-spelling: steps[0].set.Door.level:") != std::string::npos);
        CHECK(e.find("E 3 scenario-value: the value of Body.gain (integer) must be a whole number, not the text \"0x10\": write the number without quotes\n") != std::string::npos);
        CHECK(e.find("E 3 yaml-number-spelling: steps[0].set.Door.mode:") != std::string::npos);
    }
    {
        const std::string e = errors(kHead + "  - set: { Body.gain: 0x8000000000000000, Door.gain: 0x, Body.level: 0x1G, Door.level: 0o17 }\n");
        CHECK(e.find("E 3 scenario-value: the value of Body.gain (integer) must be a whole number, not '0x8000000000000000': it is more than an integer holds (at most 0x7FFFFFFFFFFFFFFF)\n") != std::string::npos);
        CHECK(e.find("E 3 scenario-value: the value of Door.gain (integer) must be a whole number, not '0x'\n") != std::string::npos);
        CHECK(e.find("E 3 scenario-value: the value of Body.level (integer) must be a whole number, not '0x1G'\n") != std::string::npos);
        CHECK(e.find("E 3 yaml-number-spelling: steps[0].set.Door.level:") != std::string::npos);
    }
    {
        const std::string e = errors(kHead + "  - set: { Door.mode: -0x1, Body.mode: 0x5, Door.lamp: 0x1 }\n");
        CHECK(e.find("E 3 yaml-number-spelling: steps[0].set.Door.mode:") != std::string::npos);
        CHECK(e.find("E 3 scenario-value: the value of Body.mode (enum) must be one of its items, by name or by value, not '0x5': the items are off (0), on (1), auto (2)\n") != std::string::npos);
        CHECK(e.find("E 3 scenario-value: the value of Door.lamp (bool) must be true or false, not '0x1'\n") != std::string::npos);
    }
    {
        const std::string e = errors(kHead + "  - ramp: { Body.level: { to: 0x65, over_ms: 10 } }\n"
                                             "  - expect: { Body.level: { ge: -0x1 } }\n"
                                             "  - wave: { Body.level: { pulse: { value: 0x65, width_ms: 10 } } }\n");
        CHECK(e.find("E 3 scenario-value: to of the ramp of Body.level is 0x65 (101), outside its range (from 0 to 100)\n") != std::string::npos);
        CHECK(e.find("E 4 yaml-number-spelling: steps[1].expect.Body.level.ge:") != std::string::npos);
        CHECK(e.find("E 5 scenario-value: value of the pulse of Body.level is 0x65 (101), outside its range (from 0 to 100)\n") != std::string::npos);
    }
}

TEST_CASE(scenario_only_names_the_variants_it_is_for)
{
    const std::string text = "vehicle_sil_scenario: 2\n"
                             "only: [small, medium]\n"
                             "steps:\n"
                             "  - set: { Body.nothing: 1 }\n";
    ScenarioContext context;
    context.variants = {"small", "medium", "large"};
    context.variant = "large";
    // Not for this variant: said, and the steps are not checked (they may not fit it).
    const ScenarioRead other = read_scenario(text, catalog(), context);
    CHECK(other.not_for_variant && !other.scenario.has_value());
    CHECK(other.only == std::vector<std::string>({"small", "medium"}));
    CHECK_EQ(other.steps, std::size_t{1});
    check_text(lines(other.findings),
               "E 2 scenario-variant: the scenario is only for the variants small, medium (its only), not for large: run it "
               "with --variant small or --variant medium, or add large to only\n");
    // For this variant: read as any other.
    context.variant = "medium";
    const ScenarioRead mine = read_scenario(text, catalog(), context);
    CHECK(!mine.not_for_variant);
    CHECK(lines(mine.findings).find("E 4 scenario-variable: 'Body.nothing'") == 0);
    // The names must be variants of the configuration.
    context.variants = {"small", "large"};
    context.variant = "small";
    check_text(lines(read_scenario("vehicle_sil_scenario: 2\nonly: [small, medum, larg]\nsteps:\n  - set: { Body.level: 1 }\n", catalog(), context).findings),
               "E 2 scenario-variant: only names the variant 'medum', which the configuration does not define; its variants are "
               "small, large\n"
               "E 2 scenario-variant: only names the variant 'larg', which the configuration does not define (did you mean "
               "'large'?); its variants are small, large\n");
    check_text(lines(read_scenario("vehicle_sil_scenario: 2\nonly: [small]\nsteps:\n  - set: { Body.level: 1 }\n", catalog()).findings),
               "E 2 scenario-variant: only names small, but the configuration defines no variants: remove only, or add variants "
               "to the configuration (docs/simulation-config.md)\n");
    check_text(lines(read_scenario("vehicle_sil_scenario: 2\nonly: small\nsteps:\n  - set: { Body.level: 1 }\n", catalog(), context).findings),
               "E 2 value: only must be a list of the variants the scenario is for (only: [small, medium]), not 'small'; remove "
               "it for a scenario for every variant\n");
}

TEST_CASE(scenario_steps_that_use_an_absent_variable_are_skipped_and_the_others_run)
{
    ScenarioContext context;
    context.variant = "small";
    const ScenarioRead r = read_scenario(kHead + "  - set: { Body.level: 5 }\n"
                                                 "  - after_ms: 30\n"
                                                 "    set: { Body.boost: 2, Door.level: 7 }\n"
                                                 "  - after_ms: 20\n"
                                                 "    wait_until: { Body.boost: { ge: 1 }, Door.boost: 1 }\n"
                                                 "    timeout_ms: 500\n"
                                                 "  - after_ms: 10\n"
                                                 "    ramp: { Body.boost: { to: 3, over_ms: 100 } }\n"
                                                 "  - after_ms: 10\n"
                                                 "    expect: { Body.level: 5, Door.level: 0 }\n",
                                         catalog_without_boost(), context);
    check_text(lines(r.findings),
               "W 4 scenario-mixed-absent: the step is skipped (set Body.boost; Door.level = 7): Body.boost is absent: participant "
               "'Body' does not have it in the variant small (absent: true in its variables); the other steps run, also "
               "those that would need what this one does\n"
               "N 6 scenario-step-skipped: the step is skipped (wait_until Body.boost; Door.boost (timeout 500 ms)): Body.boost, "
               "Door.boost are absent: the participants 'Body', 'Door' do not have them in the variant small (absent: true in "
               "their variables); the other steps run, also those that would need what this one does\n"
               "N 9 scenario-step-skipped: the step is skipped (ramp Body.boost): Body.boost is absent: participant 'Body' does "
               "not have it in the variant small (absent: true in its variables); the other steps run, also those that would "
               "need what this one does\n");
    CHECK(r.scenario.has_value());
    CHECK_EQ(r.skipped, std::size_t{3});
    // A skipped step writes nothing (Door.level stays 0) and takes the time its text says: the
    // ramp's 100 ms, nothing for the set and for the wait. It has no time that decided it.
    World world;
    std::vector<std::string> events;
    const ScenarioRun run = world.run(*r.scenario);
    check_text(text_of(run),
               "passed over=180\n"
               "3 passed start=0 at=0 end=0\n"
               "4 skipped start=30 at=- end=30 scenario-skipped: Body.boost is absent: participant 'Body' does not have it in "
               "the variant small (absent: true in its variables)\n"
               "6 skipped start=50 at=- end=50 scenario-skipped: Body.boost, Door.boost are absent: the participants 'Body', "
               "'Door' do not have them in the variant small (absent: true in their variables)\n"
               "9 skipped start=60 at=- end=160 scenario-skipped: Body.boost is absent: participant 'Body' does not have it in "
               "the variant small (absent: true in its variables)\n"
               "11 passed start=170 at=170 end=170\n");
    CHECK_EQ(run.skipped(), std::size_t{3});
    check_text(joined(world.log), "Body.level=5 for 0 applied at 0\n");
    // A variable that is not said to be absent is an error as before.
    CHECK(lines(read_scenario(kHead + "  - set: { Body.boost: 2 }\n", catalog()).findings).find("E 3 scenario-variable: 'Body.boost': participant 'Body' has no variable 'boost'") == 0);
    // Only skipped steps: the scenario passes, and says that it looked at nothing.
    const ScenarioRead none = read_scenario(kHead + "  - set: { Body.boost: 2 }\n", catalog_without_boost());
    CHECK(none.scenario.has_value());
    World empty;
    const ScenarioRun nothing = empty.run(*none.scenario);
    check_text(text_of(nothing), "passed over=0\n"
                                 "3 skipped start=0 at=- end=0 scenario-skipped: Body.boost is absent: participant 'Body' does not "
                                 "have it in this configuration (absent: true in its variables)\n");
    // A failure before a skipped step leaves it skipped; the simulation's end does not fail it.
    World stopped;
    stopped.stop_at = at(40ms);
    const ScenarioRead late = read_scenario(kHead + "  - set: { Body.level: 5 }\n"
                                                    "  - at_ms: 100\n"
                                                    "    set: { Body.boost: 2 }\n"
                                                    "  - at_ms: 200\n"
                                                    "    expect: { Body.level: 5 }\n",
                                            catalog_without_boost());
    CHECK(late.scenario.has_value());
    const ScenarioRun cut = stopped.run(*late.scenario);
    CHECK(cut.status == ScenarioStatus::Incomplete);
    CHECK(cut.steps[1].status == StepStatus::Skipped && cut.steps[2].status == StepStatus::NotRun);
}

TEST_CASE(scenario_stop_does_not_extend_a_passed_run_for_a_skipped_suffix)
{
    const Scenario scenario = read(kHead + "  - set: { Body.level: 5 }\n"
                                           "  - at_ms: 100\n"
                                           "    set: { Body.boost: 2 }\n"
                                           "  - after_ms: 20\n"
                                           "    expect: { Body.boost: 1 }\n", catalog_without_boost());
    World limited;
    limited.stop_at = at(40ms);
    std::vector<ScenarioStepRun> notices;
    limited.on_step = [&](const ScenarioStepRun& step) {
        if (step.status == StepStatus::Skipped) notices.push_back(step);
    };
    const ScenarioRun cut = limited.run(scenario);
    CHECK(cut.status == ScenarioStatus::Passed);
    CHECK(cut.steps[0].status == StepStatus::Passed);
    CHECK(cut.steps[1].status == StepStatus::Skipped && cut.steps[2].status == StepStatus::Skipped);
    CHECK(cut.steps[1].start == at(100ms) && cut.steps[1].end == at(100ms));
    CHECK(cut.steps[2].start == at(120ms) && cut.steps[2].end == at(120ms));
    CHECK_EQ(notices.size(), std::size_t{2});
    CHECK(notices[0].start == cut.steps[1].start && notices[0].end == cut.steps[1].end && !notices[0].at);
    CHECK(notices[1].start == cut.steps[2].start && notices[1].end == cut.steps[2].end && !notices[1].at);
    CHECK_EQ(limited.ecus[0].level, std::int64_t{5});

    World unlimited;
    const ScenarioRun all = unlimited.run(scenario);
    CHECK(all.status == ScenarioStatus::Passed);
    CHECK(all.steps[1].start == at(100ms) && all.steps[2].start == at(120ms));

    // The known skipped steps are announced even if the earlier write later fails.
    const Scenario failure = read(kHead + "  - set: { Body.level: 13 }\n"
                                          "  - at_ms: 100\n"
                                          "    set: { Body.boost: 2 }\n", catalog_without_boost());
    World failed;
    failed.stop_at = at(40ms);
    std::vector<ScenarioStepRun> failed_notices;
    failed.on_step = [&](const ScenarioStepRun& step) {
        if (step.status == StepStatus::Skipped) failed_notices.push_back(step);
    };
    const ScenarioRun result = failed.run(failure);
    CHECK(result.status == ScenarioStatus::Failed);
    CHECK_EQ(failed_notices.size(), std::size_t{1});
    CHECK(failed_notices[0].start == at(100ms) && failed_notices[0].end == at(100ms));
}

TEST_CASE(scenario_times_are_the_same_whether_a_step_with_a_known_length_is_skipped_or_not)
{
    // The ramp's over_ms and the expect's hold_for_ms are times of the text: a configuration
    // that skips the steps gives the steps after them the times of one that runs them.
    const std::string text = kHead + "  - set: { Body.level: 0 }\n"
                                     "  - ramp: { Body.boost: { to: 3, over_ms: 100 }, Body.ratio: { to: 1, over_ms: 40 } }\n"
                                     "  - after_ms: 10\n"
                                     "    expect: { Body.boost: { ge: 0 } }\n"
                                     "    hold_for_ms: 200\n"
                                     "  - expect: { Body.pulse: false }\n"
                                     "  - at_ms: 400\n"
                                     "    set: { Body.lamp: true }\n";
    ScenarioCatalog with = catalog();
    auto& boost = with[0].variables.emplace_back();
    boost.name = "boost";
    boost.type = control::ValueType::Integer;
    boost.causality = control::Causality::Input;
    const ScenarioRead there = read_scenario(text, with);
    const ScenarioRead absent = read_scenario(text, catalog_without_boost());
    CHECK(there.scenario.has_value() && absent.scenario.has_value());
    CHECK_EQ(there.skipped, std::size_t{0});
    CHECK_EQ(absent.skipped, std::size_t{2});
    // The mixed ramp is skipped whole, with its longest over_ms, the absent variable's.
    CHECK_EQ(absent.scenario->steps[1].skipped_ms, std::int64_t{100});
    CHECK_EQ(absent.scenario->steps[2].skipped_ms, std::int64_t{200});
    World a;
    const ScenarioRun skipped = a.run(*absent.scenario);
    CHECK(skipped.status == ScenarioStatus::Passed);
    check_text(starts_of(skipped), "3:0 8:310 9:400 ");
    CHECK(skipped.steps[1].start == at(0ms) && skipped.steps[1].end == at(100ms) && !skipped.steps[1].at);
    CHECK(skipped.steps[2].start == at(110ms) && skipped.steps[2].end == at(310ms) && !skipped.steps[2].at);
    // Where time would go back is the same in both: at_ms inside the skipped ramp.
    const std::string back = kHead + "  - ramp: { Body.boost: { to: 3, over_ms: 100 } }\n"
                                     "  - at_ms: 50\n"
                                     "    set: { Body.lamp: true }\n";
    const std::string wrong = "E 4 scenario-time: at_ms is 50, before the end of the step before it (100 ms): the steps run in "
                              "the order of the file, and time does not go back; reorder the steps or raise at_ms\n";
    check_text(errors_only(read_scenario(back, with).findings), wrong);
    check_text(errors_only(read_scenario(back, catalog_without_boost()).findings), wrong);
    // A skipped step that waits takes no time (when it would end is not in the text), and the
    // text is read as if it waited: no at_ms after it.
    const ScenarioRead waits = read_scenario(kHead + "  - expect: { Body.boost: 1 }\n"
                                                     "    within_ms: 300\n"
                                                     "  - after_ms: 20\n"
                                                     "    expect: { Body.pulse: false }\n",
                                             catalog_without_boost());
    CHECK(waits.scenario.has_value());
    CHECK_EQ(waits.scenario->steps[0].skipped_ms, std::int64_t{0});
    World w;
    check_text(starts_of(w.run(*waits.scenario)), "5:20 ");
    CHECK(errors_only(read_scenario(kHead + "  - expect: { Body.boost: 1 }\n"
                                            "    within_ms: 300\n"
                                            "  - at_ms: 400\n"
                                            "    expect: { Body.pulse: false }\n",
                                    catalog_without_boost())
                          .findings)
              .find("E 5 scenario-time: at_ms after a step that waits (line 3)") == 0);
    // The over_ms of an absent variable is read like any other time; its to and from are not.
    check_text(errors_only(read_scenario(kHead + "  - ramp: { Body.boost: { to: high, over_ms: soon } }\n", catalog_without_boost()).findings),
               "E 3 value: over_ms must be a whole number (milliseconds of virtual time the ramp takes), not 'soon'\n");
}

TEST_CASE(scenario_steps_that_use_a_participant_the_variant_leaves_out_are_skipped)
{
    // Door is not in the variant (its enabled: false there): like an absent variable, whatever
    // the variable's name. Spare is left out in another way (--disable): an error as before.
    ScenarioCatalog c = catalog_without_boost();
    c[1] = CatalogParticipant{"Door", "", SimDuration{}, {}};
    c[1].not_in_variant = true;
    ScenarioContext context;
    context.variants = {"small", "medium"};
    context.variant = "medium";
    const ScenarioRead r = read_scenario(kHead + "  - set: { Body.level: 5 }\n"
                                                 "  - set: { Door.level: 7 }\n"
                                                 "  - expect: { Door.anything: 1, Door.level: 7, Body.boost: 1 }\n"
                                                 "    hold_for_ms: 50\n"
                                                 "  - expect: { Body.level: 5 }\n",
                                         c, context);
    check_text(lines(r.findings),
               "N 4 scenario-step-skipped: the step is skipped (set Door.level): participant 'Door' is not in the variant medium "
               "(enabled: false in that variant); the other steps run, also those that would need what this one does\n"
               "N 5 scenario-step-skipped: the step is skipped (expect Door.anything; Door.level; Body.boost (for 50 ms)): "
               "participant 'Door' is not in the variant medium (enabled: false in that variant); Body.boost is absent: "
               "participant 'Body' does not have it in the variant medium (absent: true in its variables); the other steps "
               "run, also those that would need what this one does\n");
    CHECK(r.scenario.has_value());
    World world;
    const ScenarioRun run = world.run(*r.scenario);
    CHECK(run.status == ScenarioStatus::Passed);
    check_text(starts_of(run), "3:0 7:50 ");
    CHECK(run.steps[1].message == "participant 'Door' is not in the variant medium (enabled: false in that variant)");
    // The other ways of being left out do not say "variant", and do not skip.
    check_text(lines(read_scenario(kHead + "  - set: { Spare.level: 1 }\n", c, context).findings),
               "E 3 scenario-variable: 'Spare.level': participant 'Spare' is left out of this run (enabled: false, or --disable)\n");
}

TEST_CASE(scenario_that_checks_nothing_after_the_skips_gets_a_warning)
{
    ScenarioContext context;
    context.variants = {"small", "medium", "large"};
    context.variant = "small";
    // Every step that checks is skipped; the set that is left checks nothing.
    const ScenarioRead r = read_scenario(kHead + "  - set: { Body.level: 5 }\n"
                                                 "  - expect: { Body.boost: 1 }\n"
                                                 "  - wait_until: { Body.boost: 2 }\n"
                                                 "    timeout_ms: 100\n",
                                         catalog_without_boost(), context);
    CHECK(r.scenario.has_value());
    std::string warnings;
    for (const Finding& f : r.findings)
    {
        if (f.severity == Severity::Warning)
        {
            warnings += lines({f});
        }
    }
    check_text(warnings,
               "W 0 scenario-nothing-checked: the scenario checks nothing in the variant small: all its 2 steps that check "
               "(expect or wait_until, lines 4, 5) are skipped, so it passes whatever the ECUs do (the notes say why each is "
               "skipped). If the scenario is not for this variant, list the variants it is for in the scenario (only: [medium, "
               "large]); if it is, map what the steps look at to what the variant has (variables in the variant, "
               "docs/simulation-config.md)\n");
    // Without variants: no "only" to write.
    const ScenarioRead plain = read_scenario(kHead + "  - expect: { Body.boost: 1 }\n", catalog_without_boost());
    check_text(lines(plain.findings).substr(lines(plain.findings).find("W 0")),
               "W 0 scenario-nothing-checked: the scenario checks nothing in this configuration: its only step that checks "
               "(expect or wait_until, line 3) is skipped, so it passes whatever the ECUs do (the notes say why each is "
               "skipped). If the configuration has what the steps look at under other names, map them in the participant's "
               "variables (docs/simulation-config.md); else do not run this scenario with it\n");
    // One step that checks is left: no warning. Nor for a scenario that never checked anything.
    const auto warned = [&](const std::string& steps) {
        const ScenarioRead read = read_scenario(kHead + steps, catalog_without_boost(), context);
        return std::any_of(read.findings.begin(), read.findings.end(), [](const Finding& f) { return f.severity != Severity::Note; });
    };
    CHECK(!warned("  - expect: { Body.boost: 1 }\n  - expect: { Body.level: 0 }\n"));
    CHECK(!warned("  - set: { Body.boost: 1 }\n  - set: { Body.level: 1 }\n"));
    CHECK(!warned("  - set: { Body.boost: 1 }\n"));
}

TEST_CASE(scenario_parameter_without_quotes_in_braces_gets_a_hint)
{
    // YAML does not take "${" in { ... } without quotes: the syntax error says what to write.
    const ScenarioRead r = read_scenario(kHead + "  - set: { Body.level: ${n} }\n", catalog());
    CHECK_EQ(r.findings.size(), std::size_t{1});
    CHECK(r.findings[0].code == "yaml-syntax" && r.findings[0].line == 3);
    CHECK(r.findings[0].message.find(": inside { ... } or [ ... ], write a parameter in quotes (\"${name}\")") != std::string::npos);
}

TEST_CASE(scenario_variable_source_records_resolved_real_io_name_and_rejects_alias_collision)
{
    using vehicle_sil::control::MapProblemKind;
    using vehicle_sil::control::MappedSchema;
    using vehicle_sil::control::VariableInfo;
    using vehicle_sil::control::VariableMap;
    using vehicle_sil::control::VariableMapping;

    std::vector<VariableInfo> raw;
    VariableInfo rawThrottle;
    rawThrottle.name = "raw_throttle";
    rawThrottle.type = vehicle_sil::control::ValueType::Integer;
    rawThrottle.causality = vehicle_sil::control::Causality::Input;
    VariableInfo rawLevel;
    rawLevel.name = "level";
    rawLevel.type = vehicle_sil::control::ValueType::Integer;
    rawLevel.causality = vehicle_sil::control::Causality::Input;
    raw = {rawThrottle, rawLevel};

    // Valid alias: throttle -> raw_throttle, level stays unmapped -> level.
    VariableMap validMap;
    VariableMapping m;
    m.name = "throttle";
    m.from = "raw_throttle";
    validMap.push_back(m);
    const auto mapped = std::make_shared<const MappedSchema>(MappedSchema::make(raw, validMap));
    CHECK(mapped->problems().empty());

    CatalogParticipant p;
    p.name = "Body";
    p.step = 10ms;
    p.variables = mapped->schema();
    p.map = mapped;

    const ScenarioRead bound =
        read_scenario(kHead + "  - set: { Body.throttle: 10, Body.level: 5 }\n", {p});
    CHECK(bound.scenario.has_value());
    CHECK_EQ(bound.scenario->variables.size(), std::size_t{2});
    check_text(bound.scenario->variables[0].name, "throttle");
    check_text(bound.scenario->variables[0].source, "raw_throttle");
    check_text(bound.scenario->variables[1].name, "level");
    check_text(bound.scenario->variables[1].source, "level");

    // Standalone mode keeps source == name.
    const ScenarioRead standalone =
        check_scenario_standalone(kHead + "  - set: { Body.throttle: 10 }\n");
    CHECK(standalone.scenario.has_value());
    CHECK_EQ(standalone.scenario->variables.size(), std::size_t{1});
    check_text(standalone.scenario->variables[0].name, "throttle");
    check_text(standalone.scenario->variables[0].source, "throttle");

    // Alias collision: two aliases pointing to the same real source are rejected by MappedSchema::make.
    VariableMap collisionMap;
    VariableMapping mA;
    mA.name = "throttle_a";
    mA.from = "raw_throttle";
    VariableMapping mB;
    mB.name = "throttle_b";
    mB.from = "raw_throttle";
    collisionMap.push_back(mA);
    collisionMap.push_back(mB);
    const MappedSchema collided = MappedSchema::make(raw, collisionMap);
    CHECK(!collided.problems().empty());
    CHECK(collided.problems()[0].kind == MapProblemKind::Collision);
}

TEST_CASE(scenario_mixed_absent_diagnostics_rhs_resolution_and_timing)
{
    ScenarioCatalog cat = catalog_without_boost();
    cat[0].variables.push_back([] {
        vehicle_sil::control::VariableInfo v;
        v.name = "x";
        v.type = vehicle_sil::control::ValueType::Integer;
        v.causality = vehicle_sil::control::Causality::Input;
        return v;
    }());
    ScenarioContext ctx;
    ctx.variants = {"small", "large"};
    ctx.variant = "small";
    ctx.scenario_file = "mixed_cases.yaml";

    const auto has_finding = [](const ScenarioRead& r, Severity sev, std::string_view code, std::size_t line = 0) {
        return std::any_of(r.findings.begin(), r.findings.end(), [&](const Finding& f) {
            return f.severity == sev && f.code == code && (line == 0 || f.line == line);
        });
    };

    // 1. Mixed 100 ms ramp + after_ms: 10 set: ramp writes = 0, successor set at 110 ms,
    //    Warning scenario-mixed-absent with file/line/reason.
    const std::string mixedRampDoc =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - ramp: { Body.level: { from: 0, to: 40, over_ms: 40 }, Door.boost: { from: 0, to: 60, over_ms: 100 } }\n"
        "  - after_ms: 10\n"
        "    set: { Body.lamp: true }\n";
    {
        const ScenarioRead mixed = read_scenario(mixedRampDoc, cat, ctx);
        CHECK(mixed.scenario.has_value());
        CHECK_EQ(mixed.skipped, std::size_t{1});
        CHECK_EQ(mixed.scenario->steps[0].skipped_ms, std::int64_t{100});
        CHECK(mixed.scenario->steps[0].motions.empty());
        CHECK(has_finding(mixed, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(!has_finding(mixed, Severity::Note, "scenario-step-skipped", 3));
        // Root findings leave file empty (formatters fill in scenario_file); template findings carry template file + call_stack.
        check_text(mixed.findings[0].file, "");
        ScenarioContext tplCtx = ctx;
        tplCtx.read_template = [](const std::string& path, std::string& problem) -> std::optional<std::string> {
            if (path == "tpl.yaml")
            {
                return std::string("vehicle_sil_scenario_template: 2\n"
                                   "steps:\n"
                                   "  - set: { Body.level: 1, Door.boost: 2 }\n");
            }
            problem = "missing";
            return std::nullopt;
        };
        const ScenarioRead tplMixed = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - template: tpl.yaml\n  - expect: { Body.level: 0 }\n",
            cat, tplCtx);
        CHECK(tplMixed.scenario.has_value());
        CHECK(has_finding(tplMixed, Severity::Warning, "scenario-mixed-absent", 3));
        check_text(tplMixed.findings[0].file, "tpl.yaml");
        CHECK(!tplMixed.findings[0].call_stack.empty());

        World world;
        const ScenarioRun run = world.run(*mixed.scenario);
        CHECK(run.status == ScenarioStatus::Passed);
        int rampWrites = 0;
        int lampWrites = 0;
        for (const std::string& entry : world.log)
        {
            if (entry.rfind("Body.level=", 0) == 0 || entry.rfind("Door.boost=", 0) == 0)
            {
                ++rampWrites;
            }
            if (entry.rfind("Body.lamp=", 0) == 0)
            {
                ++lampWrites;
            }
        }
        CHECK_EQ(rampWrites, 0);
        CHECK_EQ(lampWrites, 1);
        CHECK_EQ(ms_of(run.steps[1].start.value()), std::int64_t{110});

        // Contrast against all-present variant where Door.level is present (identical 110 ms successor timing, ramp writes > 0).
        ScenarioCatalog fullCat = catalog();
        const std::string presentRampDoc =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - ramp: { Body.level: { from: 0, to: 40, over_ms: 40 }, Door.level: { from: 0, to: 60, over_ms: 100 } }\n"
            "  - after_ms: 10\n"
            "    set: { Body.lamp: true }\n";
        const ScenarioRead present = read_scenario(presentRampDoc, fullCat, ctx);
        CHECK(present.scenario.has_value());
        CHECK(present.findings.empty());
        World fullWorld;
        const ScenarioRun fullRun = fullWorld.run(*present.scenario);
        CHECK(fullRun.status == ScenarioStatus::Passed);
        int fullRampWrites = 0;
        for (const std::string& entry : fullWorld.log)
        {
            if (entry.rfind("Body.level=", 0) == 0 || entry.rfind("Door.level=", 0) == 0)
            {
                ++fullRampWrites;
            }
        }
        CHECK(fullRampWrites > 0);
        CHECK_EQ(ms_of(fullRun.steps[1].start.value()), std::int64_t{110});
    }

    // 2. Absent LHS + RHS resolution matrix: unknown/invalid RHS never masked; present RHS -> Warning; absent RHS -> Note.
    {
        const ScenarioRead unknownDirect = read_scenario(
            kHead + "  - expect: { Body.boost: { variable: Body.missing } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!unknownDirect.scenario.has_value());
        CHECK(has_finding(unknownDirect, Severity::Error, "scenario-variable", 3));

        const ScenarioRead unknownNested = read_scenario(
            kHead + "  - expect: { Body.boost: { eq: { variable: Body.missing } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!unknownNested.scenario.has_value());
        CHECK(has_finding(unknownNested, Severity::Error, "scenario-variable", 3));

        const ScenarioRead invalidNumberRhs = read_scenario(
            kHead + "  - expect: { Body.boost: { variable: 123 } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!invalidNumberRhs.scenario.has_value());
        CHECK(has_finding(invalidNumberRhs, Severity::Error, "value", 3));

        const ScenarioRead invalidParamRhs = read_scenario(
            "vehicle_sil_scenario: 2\nparams: { p: Body.level }\nsteps:\n"
            "  - expect: { Body.boost: { variable: \"${p}\" } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!invalidParamRhs.scenario.has_value());
        CHECK(has_finding(invalidParamRhs, Severity::Error, "scenario-param", 4));

        const ScenarioRead absentLhsPresentRhs = read_scenario(
            kHead + "  - expect: { Body.boost: { variable: Body.level } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(absentLhsPresentRhs.scenario.has_value());
        CHECK(has_finding(absentLhsPresentRhs, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(!has_finding(absentLhsPresentRhs, Severity::Note, "scenario-step-skipped", 3));

        const ScenarioRead absentLhsAbsentRhs = read_scenario(
            kHead + "  - expect: { Body.boost: { variable: Door.boost } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(absentLhsAbsentRhs.scenario.has_value());
        CHECK(has_finding(absentLhsAbsentRhs, Severity::Note, "scenario-step-skipped", 3));
        CHECK(!has_finding(absentLhsAbsentRhs, Severity::Warning, "scenario-mixed-absent", 3));

        const ScenarioRead presentLhsAbsentRhs = read_scenario(
            kHead + "  - expect: { Body.level: { variable: Body.boost } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(presentLhsAbsentRhs.scenario.has_value());
        CHECK(has_finding(presentLhsAbsentRhs, Severity::Warning, "scenario-mixed-absent", 3));

        // Absent variable in the same step never masks a type/range/writability error on a present variable.
        const ScenarioRead maskedSetError = read_scenario(
            kHead + "  - set: { Body.boost: 1, Body.level: \"not-an-int\" }\n", cat, ctx);
        CHECK(!maskedSetError.scenario.has_value());
        CHECK(has_finding(maskedSetError, Severity::Error, "scenario-value", 3));

        const ScenarioRead maskedExpectError = read_scenario(
            kHead + "  - expect: { Body.boost: 1, Body.level: \"not-an-int\" }\n", cat, ctx);
        CHECK(!maskedExpectError.scenario.has_value());
        CHECK(has_finding(maskedExpectError, Severity::Error, "scenario-value", 3));
    }

    // 3. Distinguish all-absent, mixed, only: exclusion, and present motion + absent beside-expect.
    {
        const ScenarioRead allAbsent = read_scenario(
            kHead + "  - set: { Body.boost: 1 }\n  - expect: { Body.level: 0 }\n", cat, ctx);
        CHECK(allAbsent.scenario.has_value());
        CHECK(has_finding(allAbsent, Severity::Note, "scenario-step-skipped", 3));
        CHECK(!has_finding(allAbsent, Severity::Warning, "scenario-mixed-absent", 3));

        const ScenarioRead onlyExcluded = read_scenario(
            "vehicle_sil_scenario: 2\nonly: [large]\nsteps:\n  - set: { Body.missing: 1 }\n", cat, ctx);
        CHECK(!onlyExcluded.scenario.has_value());
        CHECK(onlyExcluded.not_for_variant);
        CHECK(has_finding(onlyExcluded, Severity::Error, "scenario-variant", 2));
        CHECK(!has_finding(onlyExcluded, Severity::Error, "scenario-variable"));

        const ScenarioRead besideUnchecked = read_scenario(
            kHead + "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 40 } }\n"
                    "    expect: { Body.boost: 1 }\n",
            cat, ctx);
        CHECK(besideUnchecked.scenario.has_value());
        CHECK_EQ(besideUnchecked.unchecked_expects, std::size_t{1});
        CHECK_EQ(besideUnchecked.scenario->steps[0].motions.size(), std::size_t{1});
        CHECK(besideUnchecked.scenario->steps[0].conditions.empty());
        CHECK(!besideUnchecked.scenario->steps[0].expect_skipped.empty());
        CHECK(has_finding(besideUnchecked, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(has_finding(besideUnchecked, Severity::Warning, "scenario-nothing-checked", 0));
    }

    // 4. Fixed-time placement across variants preserved for ramp, wave, hold_for_ms, and wait_until.
    {
        const ScenarioRead timing = read_scenario(
            kHead +
                "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 40 }, Door.boost: { from: 0, to: 10, over_ms: 100 } }\n"
                "  - wave: { Body.level: { sine: { amplitude: 2, period_ms: 40 }, for_ms: 60 }, "
                "Door.boost: { sine: { amplitude: 2, period_ms: 40 }, for_ms: 120 } }\n"
                "  - expect: { Body.boost: 1 }\n"
                "    hold_for_ms: 50\n"
                "  - wait_until: { Body.boost: 1 }\n"
                "    timeout_ms: 300\n"
                "  - after_ms: 10\n"
                "    set: { Body.lamp: true }\n",
            cat, ctx);
        CHECK(timing.scenario.has_value());
        CHECK_EQ(timing.scenario->steps[0].skipped_ms, std::int64_t{100});
        CHECK_EQ(timing.scenario->steps[1].skipped_ms, std::int64_t{120});
        CHECK_EQ(timing.scenario->steps[2].skipped_ms, std::int64_t{50});
        CHECK_EQ(timing.scenario->steps[3].skipped_ms, std::int64_t{0});
        World w;
        const ScenarioRun run = w.run(*timing.scenario);
        CHECK(run.status == ScenarioStatus::Passed);
        // 100 (ramp) + 120 (wave) + 50 (hold) + 0 (wait_until) + 10 (after_ms) = 280 ms.
        CHECK_EQ(ms_of(run.steps[4].start.value()), std::int64_t{280});
    }
}

TEST_CASE(scenario_absent_lhs_condition_syntax_and_strict_verdict)
{
    const ScenarioCatalog cat = catalog_without_boost();
    ScenarioContext ctx;
    ctx.variants = {"small", "large"};
    ctx.variant = "small";

    const auto has_finding = [](const ScenarioRead& r, Severity sev, std::string_view code, std::size_t line = 0,
                                std::string_view needle = {}) {
        return std::any_of(r.findings.begin(), r.findings.end(), [&](const Finding& f) {
            return f.severity == sev && f.code == code && (line == 0 || f.line == line) &&
                   (needle.empty() || f.message.find(needle) != std::string::npos);
        });
    };
    const auto error_count = [](const ScenarioRead& r) {
        return static_cast<std::size_t>(std::count_if(
            r.findings.begin(), r.findings.end(), [](const Finding& f) { return f.severity == Severity::Error; }));
    };
    const auto check_passed = [](const ScenarioRead& r, bool strict) {
        CheckReport report;
        report.config.emplace();
        report.findings = r.findings;
        report.strict = strict;
        return report.passed();
    };

    // 1. Four-row matrix for expect with absent LHS (Body.boost) and successor expect: { Body.level: 0 }.
    {
        // Row 1a: typo 'variabl' under absent LHS vs present LHS contrast.
        const ScenarioRead typoAbsent = read_scenario(
            kHead + "  - expect: { Body.boost: { eq: { variabl: Door.level } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!typoAbsent.scenario.has_value());
        CHECK_EQ(error_count(typoAbsent), std::size_t{1});
        CHECK(has_finding(typoAbsent, Severity::Error, "unknown-key", 3, "'variabl'"));
        CHECK(!check_passed(typoAbsent, false));
        CHECK(!check_passed(typoAbsent, true));

        const ScenarioRead typoPresent = read_scenario(
            kHead + "  - expect: { Body.level: { eq: { variabl: Door.level } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!typoPresent.scenario.has_value());
        CHECK_EQ(error_count(typoPresent), std::size_t{1});
        CHECK(has_finding(typoPresent, Severity::Error, "unknown-key", 3, "'variabl'"));
        CHECK(!check_passed(typoPresent, false));
        CHECK(!check_passed(typoPresent, true));

        // Row 1b: extra key alongside variable under absent LHS vs present LHS contrast.
        const ScenarioRead extraAbsent = read_scenario(
            kHead +
                "  - expect: { Body.boost: { eq: { variable: Door.boost, extra: true } } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!extraAbsent.scenario.has_value());
        CHECK_EQ(error_count(extraAbsent), std::size_t{1});
        CHECK(has_finding(extraAbsent, Severity::Error, "unknown-key", 3, "'extra'"));
        CHECK(!check_passed(extraAbsent, false));
        CHECK(!check_passed(extraAbsent, true));

        const ScenarioRead extraPresent = read_scenario(
            kHead +
                "  - expect: { Body.level: { eq: { variable: Door.boost, extra: true } } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!extraPresent.scenario.has_value());
        CHECK_EQ(error_count(extraPresent), std::size_t{1});
        CHECK(has_finding(extraPresent, Severity::Error, "unknown-key", 3, "'extra'"));
        CHECK(!check_passed(extraPresent, false));
        CHECK(!check_passed(extraPresent, true));

        // Row 2: unknown RHS variable name under absent LHS.
        const ScenarioRead missingRhs = read_scenario(
            kHead + "  - expect: { Body.boost: { eq: { variable: Door.missing } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!missingRhs.scenario.has_value());
        CHECK_EQ(error_count(missingRhs), std::size_t{1});
        CHECK(has_finding(missingRhs, Severity::Error, "scenario-variable", 3, "Door.missing"));
        CHECK(!check_passed(missingRhs, false));
        CHECK(!check_passed(missingRhs, true));

        // Row 3: all-absent comparison -> Note scenario-step-skipped, normal & strict pass, successor runs.
        const ScenarioRead allAbsent = read_scenario(
            kHead + "  - expect: { Body.boost: { eq: { variable: Door.boost } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(allAbsent.scenario.has_value());
        CHECK_EQ(error_count(allAbsent), std::size_t{0});
        CHECK(has_finding(allAbsent, Severity::Note, "scenario-step-skipped", 3));
        CHECK(!has_finding(allAbsent, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(check_passed(allAbsent, false));
        CHECK(check_passed(allAbsent, true));
        World wAll;
        const ScenarioRun runAll = wAll.run(*allAbsent.scenario);
        CHECK(runAll.status == ScenarioStatus::Passed);
        CHECK(runAll.steps[0].status == StepStatus::Skipped);
        CHECK(runAll.steps[1].status == StepStatus::Passed);

        // Row 4: mixed absent/present -> Warning scenario-mixed-absent, normal skips & runs successor, strict rejects.
        const ScenarioRead mixedAbsent = read_scenario(
            kHead + "  - expect: { Body.boost: { eq: { variable: Door.level } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(mixedAbsent.scenario.has_value());
        CHECK_EQ(error_count(mixedAbsent), std::size_t{0});
        CHECK(has_finding(mixedAbsent, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(!has_finding(mixedAbsent, Severity::Note, "scenario-step-skipped", 3));
        CHECK(check_passed(mixedAbsent, false));
        CHECK(!check_passed(mixedAbsent, true));
        World wMixed;
        const ScenarioRun runMixed = wMixed.run(*mixedAbsent.scenario);
        CHECK(runMixed.status == ScenarioStatus::Passed);
        CHECK(runMixed.steps[0].status == StepStatus::Skipped);
        CHECK(runMixed.steps[1].status == StepStatus::Passed);
    }

    // 2. Other LHS-type-independent condition syntax errors under absent LHS (single error, no duplicates).
    {
        const auto check_single_error = [&](const std::string& cond, std::string_view code,
                                            std::string_view needle = {}) {
            const ScenarioRead r = read_scenario(
                kHead + "  - expect: { Body.boost: " + cond + " }\n  - expect: { Body.level: 0 }\n", cat, ctx);
            CHECK(!r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{1});
            CHECK(has_finding(r, Severity::Error, code, 3, needle));
            CHECK(!check_passed(r, false));
            CHECK(!check_passed(r, true));
        };
        check_single_error("{ near: 5 }", "value", "near needs tolerance");
        check_single_error("{ eq: {} }", "value", "empty mapping");
        check_single_error("{}", "value", "nothing to compare with");
        check_single_error("{ variable: Door.boost, tolerance: 1 }", "value", "cannot be combined directly");
        check_single_error("{ variable: Door.boost, eq: 1 }", "value", "cannot be combined with");
        check_single_error("{ near: 5, tolerance: -1 }", "value", "not negative");
        check_single_error("{ availability: activ }", "scenario-value", "did you mean 'active'");
        check_single_error("[1, 2]", "scenario-value", "must be a value");

        // Valid availability and valid near+tolerance under absent LHS remain accepted as all-absent skip.
        const ScenarioRead validAvailTol = read_scenario(
            kHead +
                "  - expect: { Body.boost: { near: 5, tolerance: 0.5, availability: active } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(validAvailTol.scenario.has_value());
        CHECK(has_finding(validAvailTol, Severity::Note, "scenario-step-skipped", 3));
        CHECK(check_passed(validAvailTol, true));
    }

    // 3. Same rules across wait_until and ramp/wave beside-expect, plus variant-disabled participant LHS.
    {
        const ScenarioRead waitTypo = read_scenario(
            kHead +
                "  - wait_until: { Body.boost: { eq: { variabl: Door.level } } }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!waitTypo.scenario.has_value());
        CHECK(has_finding(waitTypo, Severity::Error, "unknown-key", 3, "'variabl'"));
        CHECK(!check_passed(waitTypo, true));

        const ScenarioRead waitExtra = read_scenario(
            kHead +
                "  - wait_until: { Body.boost: { eq: { variable: Door.boost, extra: true } } }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!waitExtra.scenario.has_value());
        CHECK(has_finding(waitExtra, Severity::Error, "unknown-key", 3, "'extra'"));
        CHECK(!check_passed(waitExtra, true));

        const ScenarioRead waitAllAbsent = read_scenario(
            kHead +
                "  - wait_until: { Body.boost: { eq: { variable: Door.boost } } }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(waitAllAbsent.scenario.has_value());
        CHECK(has_finding(waitAllAbsent, Severity::Note, "scenario-step-skipped", 3));
        CHECK(check_passed(waitAllAbsent, true));

        const ScenarioRead waitMixed = read_scenario(
            kHead +
                "  - wait_until: { Body.boost: { eq: { variable: Door.level } } }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(waitMixed.scenario.has_value());
        CHECK(has_finding(waitMixed, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(check_passed(waitMixed, false));
        CHECK(!check_passed(waitMixed, true));

        const ScenarioRead rampBesideTypo = read_scenario(
            kHead +
                "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 40 } }\n"
                "    expect: { Body.boost: { eq: { variabl: Door.level } } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!rampBesideTypo.scenario.has_value());
        CHECK(has_finding(rampBesideTypo, Severity::Error, "unknown-key", 4, "'variabl'"));
        CHECK(!check_passed(rampBesideTypo, true));

        const ScenarioRead waveBesideExtra = read_scenario(
            kHead +
                "  - wave: { Body.level: { sine: { amplitude: 2, period_ms: 40 }, for_ms: 60 } }\n"
                "    expect: { Body.boost: { eq: { variable: Door.boost, extra: true } } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!waveBesideExtra.scenario.has_value());
        CHECK(has_finding(waveBesideExtra, Severity::Error, "unknown-key", 4, "'extra'"));
        CHECK(!check_passed(waveBesideExtra, true));

        const ScenarioRead rampBesideAbsent = read_scenario(
            kHead +
                "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 40 } }\n"
                "    expect: { Body.boost: { eq: { variable: Door.boost } } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(rampBesideAbsent.scenario.has_value());
        CHECK(has_finding(rampBesideAbsent, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(check_passed(rampBesideAbsent, false));
        CHECK(!check_passed(rampBesideAbsent, true));

        // Variant-disabled participant (not_in_variant) LHS also rejects RHS syntax errors.
        ScenarioCatalog variantCat = cat;
        variantCat[1] = CatalogParticipant{"Door", "", SimDuration{}, {}};
        variantCat[1].not_in_variant = true;
        const ScenarioRead disabledTypo = read_scenario(
            kHead + "  - expect: { Door.anything: { eq: { variabl: Body.level } } }\n  - expect: { Body.level: 0 }\n",
            variantCat, ctx);
        CHECK(!disabledTypo.scenario.has_value());
        CHECK_EQ(error_count(disabledTypo), std::size_t{1});
        CHECK(has_finding(disabledTypo, Severity::Error, "unknown-key", 3, "'variabl'"));
        CHECK(!check_passed(disabledTypo, true));
    }

    // 4. P2-02: Type-independent comparison errors under absent LHS match standalone (static & dynamic)
    //    while preserving valid numeric, enum, bool, all-absent, and mixed-absent controls.
    {
        ScenarioContext dynCtx = ctx;
        dynCtx.dynamic = true;
        struct InvalidCase
        {
            const char* cond;
            const char* needle;
        };
        const InvalidCase invalidCases[] = {
            {"{ gt: Door.level }", "gt of Body.boost must be a number"},
            {"{ near: true, tolerance: 1 }", "near of Body.boost must be a number"},
            {"{ eq: { variable: Body.boost } }", "eq of Body.boost compares Body.boost with itself"},
            {"{ variable: Body.boost }", "the value of Body.boost compares Body.boost with itself"},
            {"{ eq: \"\" }", "eq of Body.boost must be a non-empty value"},
        };
        for (const InvalidCase& tc : invalidCases)
        {
            const std::string yaml =
                kHead + "  - expect: { Body.boost: " + tc.cond + " }\n  - expect: { Body.level: 0 }\n";
            const ScenarioRead standalone = check_scenario_standalone(yaml);
            CHECK_EQ(error_count(standalone), std::size_t{1});
            CHECK(has_finding(standalone, Severity::Error, "scenario-value", 3, tc.needle));
            for (const ScenarioContext* runCtx : {&ctx, &dynCtx})
            {
                const ScenarioRead r = read_scenario(yaml, cat, *runCtx);
                CHECK(!r.scenario.has_value());
                CHECK_EQ(error_count(r), std::size_t{1});
                CHECK(has_finding(r, Severity::Error, "scenario-value", 3, tc.needle));
                CHECK(!check_passed(r, false));
                CHECK(!check_passed(r, true));
            }
        }

        // Malformed ref map under absent LHS still validates unknown RHS variable name.
        const ScenarioRead malformedMissing = read_scenario(
            kHead +
                "  - expect: { Body.boost: { eq: { variable: Door.missing, extra: true } } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!malformedMissing.scenario.has_value());
        CHECK(has_finding(malformedMissing, Severity::Error, "unknown-key", 3, "'extra'"));
        CHECK(has_finding(malformedMissing, Severity::Error, "scenario-variable", 3, "Door.missing"));
        CHECK(!check_passed(malformedMissing, true));

        // Shared paths: wait_until and ramp beside-expect apply the same rules.
        const ScenarioRead waitBareVar = read_scenario(
            kHead +
                "  - wait_until: { Body.boost: { gt: Door.level } }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!waitBareVar.scenario.has_value());
        CHECK_EQ(error_count(waitBareVar), std::size_t{1});
        CHECK(has_finding(waitBareVar, Severity::Error, "scenario-value", 3, "gt of Body.boost must be a number"));
        CHECK(!check_passed(waitBareVar, true));

        const ScenarioRead besideSelf = read_scenario(
            kHead +
                "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 40 } }\n"
                "    expect: { Body.boost: { variable: Body.boost } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!besideSelf.scenario.has_value());
        CHECK_EQ(error_count(besideSelf), std::size_t{1});
        CHECK(has_finding(besideSelf, Severity::Error, "scenario-value", 4,
                          "the value of Body.boost compares Body.boost with itself"));
        CHECK(!check_passed(besideSelf, true));

        // Controls: valid numeric gt, enum name, and bool stay all-absent Note (strict passes; successor runs).
        for (const char* validCond : {"{ gt: 5 }", "{ eq: running }", "{ eq: true }"})
        {
            const ScenarioRead r = read_scenario(
                kHead + "  - expect: { Body.boost: " + validCond + " }\n  - expect: { Body.level: 0 }\n", cat, ctx);
            CHECK(r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{0});
            CHECK(has_finding(r, Severity::Note, "scenario-step-skipped", 3));
            CHECK(!has_finding(r, Severity::Warning, "scenario-mixed-absent", 3));
            CHECK(check_passed(r, true));
            World w;
            const ScenarioRun run = w.run(*r.scenario);
            CHECK(run.status == ScenarioStatus::Passed);
            CHECK(run.steps[0].status == StepStatus::Skipped);
            CHECK(run.steps[1].status == StepStatus::Passed);
        }

        // Control: { gt: { variable: Door.level } } stays mixed Warning (normal skips & runs successor; strict rejects).
        const ScenarioRead gtMixed = read_scenario(
            kHead + "  - expect: { Body.boost: { gt: { variable: Door.level } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(gtMixed.scenario.has_value());
        CHECK_EQ(error_count(gtMixed), std::size_t{0});
        CHECK(has_finding(gtMixed, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(!has_finding(gtMixed, Severity::Note, "scenario-step-skipped", 3));
        CHECK(check_passed(gtMixed, false));
        CHECK(!check_passed(gtMixed, true));
        World wGtMixed;
        const ScenarioRun runGtMixed = wGtMixed.run(*gtMixed.scenario);
        CHECK(runGtMixed.status == ScenarioStatus::Passed);
        CHECK(runGtMixed.steps[0].status == StepStatus::Skipped);
        CHECK(runGtMixed.steps[1].status == StepStatus::Passed);
    }

    // 5. P2-03: Ordered comparisons reject resolved Bool/Enum RHS even when LHS is absent
    //    (symmetric with bound LHS), while preserving eq/ne, numeric/all-absent controls, and standalone.
    {
        ScenarioContext dynCtx = ctx;
        dynCtx.dynamic = true;

        // Reversed pair: absent LHS vs bound Bool LHS produce symmetric scenario-value errors; standalone never guesses.
        for (const auto& [cond, needle] : std::vector<std::pair<std::string, std::string>>{
                 {"{ Body.boost: { gt: { variable: Door.lamp } } }", "gt compares numbers, and Door.lamp is a bool: use eq or ne"},
                 {"{ Door.lamp: { lt: { variable: Body.boost } } }", "lt compares numbers, and Door.lamp is a bool: use eq or ne"},
                 {"{ Body.boost: { ge: { variable: Door.mode } } }", "ge compares numbers, and Door.mode is an enum: use eq or ne"},
                 {"{ Body.boost: { near: { variable: Door.lamp }, tolerance: 1 } }",
                  "near compares numbers, and Door.lamp is a bool: use eq or ne"},
                 {"{ Body.boost: { eq: { variable: Door.level }, lt: { variable: Door.mode } } }",
                  "lt compares numbers, and Door.mode is an enum: use eq or ne"},
             })
        {
            const std::string yaml = kHead + "  - expect: " + cond + "\n  - expect: { Body.level: 0 }\n";
            CHECK_EQ(error_count(check_scenario_standalone(yaml)), std::size_t{0});
            for (const ScenarioContext* runCtx : {&ctx, &dynCtx})
            {
                const ScenarioRead r = read_scenario(yaml, cat, *runCtx);
                CHECK(!r.scenario.has_value());
                CHECK_EQ(error_count(r), std::size_t{1});
                CHECK(has_finding(r, Severity::Error, "scenario-value", 3, needle));
                CHECK(!check_passed(r, false));
                CHECK(!check_passed(r, true));
            }
        }

        // Absent-LHS ordered non-numeric RHS reports at var_node (with column and path).
        const ScenarioRead rhsLoc = read_scenario(
            kHead + "  - expect: { Body.boost: { gt: { variable: Door.lamp } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        const auto errIt = std::find_if(rhsLoc.findings.begin(), rhsLoc.findings.end(),
                                        [](const Finding& f) { return f.severity == Severity::Error; });
        CHECK(errIt != rhsLoc.findings.end());
        if (errIt != rhsLoc.findings.end())
        {
            CHECK_EQ(errIt->line, std::size_t{3});
            CHECK(errIt->column > 0);
            CHECK(!errIt->path.empty());
        }

        // near preserves existing tolerance validation alongside the ordered-type error.
        const ScenarioRead nearBadTol = read_scenario(
            kHead +
                "  - expect: { Body.boost: { near: { variable: Door.lamp }, tolerance: -1 } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!nearBadTol.scenario.has_value());
        CHECK_EQ(error_count(nearBadTol), std::size_t{2});
        CHECK(has_finding(nearBadTol, Severity::Error, "value", 3, "not negative"));
        CHECK(has_finding(nearBadTol, Severity::Error, "scenario-value", 3,
                          "near compares numbers, and Door.lamp is a bool: use eq or ne"));

        // Bound-LHS + bound-RHS keeps its single existing type-mismatch error without duplication.
        const ScenarioRead boundMismatch = read_scenario(
            kHead + "  - expect: { Body.level: { gt: { variable: Door.lamp } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(!boundMismatch.scenario.has_value());
        CHECK_EQ(error_count(boundMismatch), std::size_t{1});
        CHECK(has_finding(boundMismatch, Severity::Error, "scenario-value", 3, "cannot compare with Door.lamp (bool)"));

        // Ramp beside-expect with ordered non-numeric RHS under absent LHS is rejected pre-run (0 writes).
        const std::string rampYaml = kHead +
                                     "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 40 } }\n"
                                     "    expect: { Body.boost: { gt: { variable: Door.lamp } } }\n"
                                     "  - after_ms: 10\n"
                                     "    expect: { Body.level: 10 }\n";
        for (const ScenarioContext* runCtx : {&ctx, &dynCtx})
        {
            const ScenarioRead r = read_scenario(rampYaml, cat, *runCtx);
            CHECK(!r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{1});
            CHECK(has_finding(r, Severity::Error, "scenario-value", 4,
                              "gt compares numbers, and Door.lamp is a bool: use eq or ne"));
            CHECK(!check_passed(r, false));
            CHECK(!check_passed(r, true));
        }

        // Valid controls: eq/ne with Bool/Enum keep Warning scenario-mixed-absent; all-absent ordered keeps Note.
        for (const char* eqCond : {"{ eq: { variable: Door.lamp } }", "{ ne: { variable: Door.lamp } }",
                                   "{ eq: { variable: Door.mode } }", "{ ne: { variable: Door.mode } }"})
        {
            const ScenarioRead r = read_scenario(
                kHead + "  - expect: { Body.boost: " + eqCond + " }\n  - expect: { Body.level: 0 }\n", cat, ctx);
            CHECK(r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{0});
            CHECK(has_finding(r, Severity::Warning, "scenario-mixed-absent", 3));
            CHECK(check_passed(r, false));
            CHECK(!check_passed(r, true));
        }
        const ScenarioRead gtAllAbsent = read_scenario(
            kHead + "  - expect: { Body.boost: { gt: { variable: Door.boost } } }\n  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(gtAllAbsent.scenario.has_value());
        CHECK_EQ(error_count(gtAllAbsent), std::size_t{0});
        CHECK(has_finding(gtAllAbsent, Severity::Note, "scenario-step-skipped", 3));
        CHECK(!has_finding(gtAllAbsent, Severity::Warning, "scenario-mixed-absent", 3));
        CHECK(check_passed(gtAllAbsent, true));
    }
}

TEST_CASE(scenario_absent_io_syntax_validation_for_set_dither_and_inputs)
{
    const ScenarioCatalog cat = catalog_without_boost();
    ScenarioCatalog variantCat = cat;
    variantCat[1] = CatalogParticipant{"Door", "", SimDuration{}, {}};
    variantCat[1].not_in_variant = true;

    ScenarioCatalog disabledCat = cat;
    disabledCat[1].unusable = "is disabled (--disable)";

    ScenarioContext ctx;
    ctx.variants = {"small", "large"};
    ctx.variant = "small";
    ScenarioContext dynCtx = ctx;
    dynCtx.dynamic = true;

    const auto has_finding = [](const ScenarioRead& r, Severity sev, std::string_view code, std::size_t line = 0,
                                std::string_view needle = {}) {
        return std::any_of(r.findings.begin(), r.findings.end(), [&](const Finding& f) {
            return f.severity == sev && f.code == code && (line == 0 || f.line == line) &&
                   (needle.empty() || f.message.find(needle) != std::string::npos);
        });
    };
    const auto error_count = [](const ScenarioRead& r) {
        return static_cast<std::size_t>(std::count_if(
            r.findings.begin(), r.findings.end(), [](const Finding& f) { return f.severity == Severity::Error; }));
    };
    const auto check_passed = [](const ScenarioRead& r, bool strict) {
        CheckReport report;
        report.config.emplace();
        report.findings = r.findings;
        report.strict = strict;
        return report.passed();
    };

    // 1 & 2. set: valid scalars vs malformed syntax for absent: true, not_in_variant, and standalone/dynamic parity.
    {
        for (const char* validVal : {"10", "true", "HIGH", "-1.5"})
        {
            for (const auto& [varName, useCat] :
                 std::vector<std::pair<std::string, const ScenarioCatalog*>>{{"Body.boost", &cat}, {"Door.anything", &variantCat}})
            {
                const std::string yaml = kHead + "  - set: { " + varName + ": " + validVal +
                                         " }\n  - set: { Body.level: 42 }\n  - expect: { Body.level: 42 }\n";
                const ScenarioRead r = read_scenario(yaml, *useCat, ctx);
                CHECK(r.scenario.has_value());
                CHECK_EQ(error_count(r), std::size_t{0});
                CHECK(has_finding(r, Severity::Note, "scenario-step-skipped", 3));
                CHECK(!has_finding(r, Severity::Warning, "scenario-mixed-absent", 3));
                CHECK(check_passed(r, false));
                CHECK(check_passed(r, true));
                CHECK(r.scenario->steps[0].writes.empty());
                CHECK(!r.scenario->has_dither);
            }
        }

        const std::pair<const char*, const char*> badSetVals[] = {
            {"[1, 2]", "must be a value"},
            {"null", "must be a value"},
            {"{}", "must be a value"},
            {"\"\"", "must be a non-empty value"},
            {"-9223372036854775809", "must be a valid scalar value"},
        };
        for (const auto& [badVal, needle] : badSetVals)
        {
            const std::string yaml = kHead + "  - set: { Body.boost: " + badVal + " }\n  - expect: { Body.level: 0 }\n";
            const ScenarioRead standalone = check_scenario_standalone(yaml);
            CHECK_EQ(error_count(standalone), std::size_t{1});
            CHECK(has_finding(standalone, Severity::Error, "scenario-value", 3, needle));
            for (const ScenarioContext* runCtx : {&ctx, &dynCtx})
            {
                const ScenarioRead r = read_scenario(yaml, cat, *runCtx);
                CHECK(!r.scenario.has_value());
                CHECK_EQ(error_count(r), std::size_t{1});
                CHECK(has_finding(r, Severity::Error, "scenario-value", 3, needle));
                CHECK(!check_passed(r, false));
                CHECK(!check_passed(r, true));
            }
            const ScenarioRead notInVar = read_scenario(
                kHead + "  - set: { Door.anything: " + badVal + " }\n  - expect: { Body.level: 0 }\n", variantCat, ctx);
            CHECK(!notInVar.scenario.has_value());
            CHECK_EQ(error_count(notInVar), std::size_t{1});
            CHECK(has_finding(notInVar, Severity::Error, "scenario-value", 3, needle));
        }
    }

    // 3, 4 & 5. dither: step and inputs: dither — all 5 valid shapes + none vs malformed shapes & params.
    {
        const char* validShapes[] = {
            "{ sine: { amplitude: 0.1, period_ms: 1 } }",
            "{ triangle: { amplitude: 0.1, period_ms: 1 } }",
            "{ sawtooth: { amplitude: 0.1, period_ms: 1, falling: true } }",
            "{ square: { amplitude: 0.1, period_ms: 1, duty: 25 } }",
            "{ noise: { amplitude: 0.1, hold_ms: 1, seed: 1, distribution: gaussian } }",
        };
        for (const char* shape : validShapes)
        {
            // Step dither: all-absent -> Note scenario-step-skipped, 0 overlays, has_dither == false, no undersampled warning.
            for (const auto& [varName, useCat] :
                 std::vector<std::pair<std::string, const ScenarioCatalog*>>{{"Body.boost", &cat}, {"Door.anything", &variantCat}})
            {
                const ScenarioRead stepR = read_scenario(
                    kHead + "  - dither: { " + varName + ": " + shape + " }\n  - expect: { Body.level: 0 }\n", *useCat, ctx);
                CHECK(stepR.scenario.has_value());
                CHECK_EQ(error_count(stepR), std::size_t{0});
                CHECK(has_finding(stepR, Severity::Note, "scenario-step-skipped", 3));
                CHECK(!has_finding(stepR, Severity::Warning, "scenario-wave-undersampled"));
                CHECK(check_passed(stepR, true));
                CHECK(stepR.scenario->steps[0].overlays.empty());
                CHECK(stepR.scenario->inputs.empty());
                CHECK(!stepR.scenario->has_dither);
                CHECK(stepR.scenario->lines.empty());

                // Top-level inputs: all-absent -> Note scenario-input-skipped, 0 inputs, 0 lines, no undersampled warning.
                const ScenarioRead inR = read_scenario(
                    "vehicle_sil_scenario: 2\ninputs:\n  " + varName + ": { dither: " + shape +
                        " }\nsteps:\n  - expect: { Body.level: 0 }\n",
                    *useCat, ctx);
                CHECK(inR.scenario.has_value());
                CHECK_EQ(error_count(inR), std::size_t{0});
                CHECK(has_finding(inR, Severity::Note, "scenario-input-skipped", 3));
                CHECK(!has_finding(inR, Severity::Warning, "scenario-wave-undersampled"));
                CHECK(check_passed(inR, true));
                CHECK(inR.scenario->inputs.empty());
                CHECK(inR.scenario->lines.empty());
            }
        }

        // dither: none valid in step, rejected in inputs:.
        const ScenarioRead stepNone = read_scenario(
            kHead + "  - dither: { Body.boost: none }\n  - expect: { Body.level: 0 }\n", cat, ctx);
        CHECK(stepNone.scenario.has_value());
        CHECK_EQ(error_count(stepNone), std::size_t{0});
        CHECK(has_finding(stepNone, Severity::Note, "scenario-step-skipped", 3));
        CHECK(check_passed(stepNone, true));
        CHECK(stepNone.scenario->steps[0].overlays.empty());
        CHECK(!stepNone.scenario->has_dither);

        const std::string inputsNoneYaml =
            "vehicle_sil_scenario: 2\ninputs:\n  Body.boost: { dither: none }\nsteps:\n  - expect: { Body.level: 0 }\n";
        CHECK_EQ(error_count(check_scenario_standalone(inputsNoneYaml)), std::size_t{1});
        for (const ScenarioContext* runCtx : {&ctx, &dynCtx})
        {
            const ScenarioRead r = read_scenario(inputsNoneYaml, cat, *runCtx);
            CHECK(!r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{1});
            CHECK(has_finding(r, Severity::Error, "value", 3, "in inputs is none"));
            CHECK(!check_passed(r, false));
            CHECK(!check_passed(r, true));
        }

        // Malformed dither shapes & inner parameters rejected identically in step dither, inputs dither, standalone, and dynamic.
        const struct
        {
            const char* body;
            const char* code;
            const char* needle;
        } badDithers[] = {
            {"bad", "value", "must be"},
            {"123", "value", "must be"},
            {"{}", "value", "names no shape"},
            {"{ bogus: 1 }", "unknown-key", "'bogus'"},
            {"{ pulse: { value: 1, width_ms: 10 } }", "value", "pulse cannot be a dither"},
            {"{ sine: { amplitude: -1, period_ms: 100 } }", "value", "must be from 0"},
            {"{ sine: { amplitude: 1, period_ms: 100 }, for_ms: 100 }", "value", "has for_ms"},
            {"{ sine: { amplitude: 1, period_ms: 100 }, around: 0 }", "value", "has around"},
            {"{ square: { low: 0, high: 1, period_ms: 100 } }", "value", "square with low"},
            {"{ sine: { period_ms: 100 } }", "missing-key", "needs amplitude"},
            {"{ sine: { amplitude: 1 } }", "missing-key", "needs period_ms"},
            {"{ square: { period_ms: 100 } }", "missing-key", "needs amplitude"},
            {"{ sine: { amplitude: 1, period_ms: 100, bogus: 1 } }", "unknown-key", "'bogus'"},
            {"{ noise: { amplitude: 1, hold_ms: 10, seed: 1, distribution: bad } }", "value", "uniform or gaussian"},
        };
        for (const auto& tc : badDithers)
        {
            const std::string stepYaml =
                kHead + "  - dither: { Body.boost: " + tc.body + " }\n  - expect: { Body.level: 0 }\n";
            const std::string inYaml = "vehicle_sil_scenario: 2\ninputs:\n  Body.boost: { dither: " +
                                       std::string(tc.body) + " }\nsteps:\n  - expect: { Body.level: 0 }\n";
            for (const std::string& yaml : {stepYaml, inYaml})
            {
                const ScenarioRead standalone = check_scenario_standalone(yaml);
                CHECK_EQ(error_count(standalone), std::size_t{1});
                CHECK(has_finding(standalone, Severity::Error, tc.code, 3, tc.needle));
                for (const ScenarioContext* runCtx : {&ctx, &dynCtx})
                {
                    const ScenarioRead r = read_scenario(yaml, cat, *runCtx);
                    CHECK(!r.scenario.has_value());
                    CHECK_EQ(error_count(r), std::size_t{1});
                    CHECK(has_finding(r, Severity::Error, tc.code, 3, tc.needle));
                    CHECK(!check_passed(r, false));
                    CHECK(!check_passed(r, true));
                }
            }
            const ScenarioRead notInVar = read_scenario(
                kHead + "  - dither: { Door.anything: " + tc.body + " }\n  - expect: { Body.level: 0 }\n", variantCat, ctx);
            CHECK(!notInVar.scenario.has_value());
            CHECK_EQ(error_count(notInVar), std::size_t{1});
            CHECK(has_finding(notInVar, Severity::Error, tc.code, 3, tc.needle));
        }

        // Parameter standing for whole dither (${p}) rejected on absent variable in both step and inputs.
        for (const std::string& yaml :
             {std::string("vehicle_sil_scenario: 2\nparams: { p: none }\nsteps:\n  - dither: { Body.boost: \"${p}\" }\n"),
              std::string("vehicle_sil_scenario: 2\nparams: { p: none }\ninputs:\n  Body.boost: { dither: \"${p}\" }\nsteps:\n  - expect: { Body.level: 0 }\n")})
        {
            const ScenarioRead r = read_scenario(yaml, cat, ctx);
            CHECK(!r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{1});
            CHECK(has_finding(r, Severity::Error, "value", 4, "cannot stand for none or for a shape"));
            CHECK(!check_passed(r, false));
            CHECK(!check_passed(r, true));
        }
    }

    // 1 (unknown/disabled contrast): unknown variables and --disable participants keep single scenario-variable error only.
    {
        for (const std::string& yaml :
             {kHead + "  - set: { Body.missing: [1, 2] }\n",
              kHead + "  - dither: { Body.missing: bad }\n",
              std::string("vehicle_sil_scenario: 2\ninputs:\n  Body.missing: { dither: bad }\nsteps:\n  - expect: { Body.level: 0 }\n")})
        {
            const ScenarioRead r = read_scenario(yaml, cat, ctx);
            CHECK(!r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{1});
            CHECK(has_finding(r, Severity::Error, "scenario-variable", 3, "Body.missing"));
        }
        const ScenarioRead disabledSet = read_scenario(kHead + "  - set: { Door.level: [1, 2] }\n", disabledCat, ctx);
        CHECK(!disabledSet.scenario.has_value());
        CHECK_EQ(error_count(disabledSet), std::size_t{1});
        CHECK(has_finding(disabledSet, Severity::Error, "scenario-variable", 3, "is disabled"));

        const ScenarioRead disabledDither = read_scenario(kHead + "  - dither: { Door.level: bad }\n", disabledCat, ctx);
        CHECK(!disabledDither.scenario.has_value());
        CHECK_EQ(error_count(disabledDither), std::size_t{1});
        CHECK(has_finding(disabledDither, Severity::Error, "scenario-variable", 3, "is disabled"));
    }

    // 6. Mixed present + absent entries in both orders (valid -> Warning/strict-fail; invalid -> Error in both modes).
    {
        for (const char* validMixed : {
                 "  - set: { Body.level: 10, Body.boost: 20 }\n",
                 "  - set: { Body.boost: 20, Body.level: 10 }\n",
                 "  - dither: { Body.level: none, Body.boost: none }\n",
                 "  - dither: { Body.boost: none, Body.level: none }\n",
             })
        {
            const ScenarioRead r = read_scenario(kHead + validMixed + "  - expect: { Body.level: 0 }\n", cat, ctx);
            CHECK(r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{0});
            CHECK(has_finding(r, Severity::Warning, "scenario-mixed-absent", 3));
            CHECK(check_passed(r, false));
            CHECK(!check_passed(r, true));
            CHECK(r.scenario->steps[0].writes.empty());
            CHECK(r.scenario->steps[0].overlays.empty());
            CHECK(!r.scenario->has_dither);
        }

        for (const auto& [badMixed, code] : std::vector<std::pair<const char*, const char*>>{
                 {"  - set: { Body.level: 10, Body.boost: [1, 2] }\n", "scenario-value"},
                 {"  - set: { Body.boost: [1, 2], Body.level: 10 }\n", "scenario-value"},
                 {"  - dither: { Body.level: none, Body.boost: bad }\n", "value"},
                 {"  - dither: { Body.boost: bad, Body.level: none }\n", "value"},
             })
        {
            const ScenarioRead r = read_scenario(kHead + badMixed + "  - expect: { Body.level: 0 }\n", cat, ctx);
            CHECK(!r.scenario.has_value());
            CHECK_EQ(error_count(r), std::size_t{1});
            CHECK(has_finding(r, Severity::Error, code, 3));
            CHECK(!check_passed(r, false));
            CHECK(!check_passed(r, true));
        }
    }

    // 9 & 10. Runtime execution: absent inputs, set, and dither produce zero writes and let subsequent steps pass.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Body.boost: { dither: { sine: { amplitude: 1, period_ms: 40 } } }\n"
            "steps:\n"
            "  - set: { Body.boost: 10 }\n"
            "  - dither: { Body.boost: { triangle: { amplitude: 2, period_ms: 40 } } }\n"
            "  - dither: { Body.boost: none }\n"
            "  - set: { Body.level: 42 }\n"
            "  - expect: { Body.level: 42 }\n",
            cat, ctx);
        CHECK(r.scenario.has_value());
        CHECK(r.scenario->inputs.empty());
        CHECK(r.scenario->lines.empty());
        CHECK(r.scenario->steps[0].writes.empty());
        CHECK(r.scenario->steps[1].overlays.empty());
        CHECK(r.scenario->steps[2].overlays.empty());
        CHECK(check_passed(r, true));

        World w;
        const ScenarioRun run = w.run(*r.scenario);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Skipped);
        CHECK(run.steps[1].status == StepStatus::Skipped);
        CHECK(run.steps[2].status == StepStatus::Skipped);
        CHECK(run.steps[3].status == StepStatus::Passed);
        CHECK(run.steps[4].status == StepStatus::Passed);
        CHECK(applied(w, "Body.boost").empty());
        CHECK(applied(w, "Body.level") == "42@0 ");
    }

    // 11. Parameter (${p}, cases:) and template expansion provenance (file, line, column, path, call_stack).
    {
        const std::map<std::string, std::string> files = {
            {"templates/absent_io.yaml",
             "vehicle_sil_scenario_template: 2\n"
             "parameters:\n"
             "  val: { type: string }\n"
             "  amp: { type: number }\n"
             "steps:\n"
             "  - set: { Body.boost: \"${val}\" }\n"
             "  - dither: { Body.boost: { sine: { amplitude: \"${amp}\", period_ms: 100 } } }\n"},
        };
        ScenarioContext tplCtx = ctx;
        tplCtx.scenario_file = "scenarios/main.yaml";
        tplCtx.case_name = "bad";
        tplCtx.read_template = [&](const std::string& p, std::string& prob) -> std::optional<std::string> {
            if (const auto it = files.find(p); it != files.end())
            {
                return it->second;
            }
            prob = "does not exist";
            return std::nullopt;
        };
        tplCtx.read_file = tplCtx.read_template;

        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "cases:\n"
            "  bad: { params: { p_val: \"\", p_amp: -1 } }\n"
            "  good: { params: { p_val: \"HIGH\", p_amp: 2 } }\n"
            "steps:\n"
            "  - name: call absent io\n"
            "    template: templates/absent_io.yaml\n"
            "    params: { val: \"${p_val}\", amp: \"${p_amp}\" }\n"
            "  - expect: { Body.level: 0 }\n";

        const ScenarioRead badR = read_scenario(yaml, cat, tplCtx);
        CHECK(!badR.scenario.has_value());
        CHECK_EQ(error_count(badR), std::size_t{2});
        std::size_t checkedErrors = 0;
        for (const Finding& f : badR.findings)
        {
            if (f.severity != Severity::Error)
            {
                continue;
            }
            ++checkedErrors;
            CHECK(f.file == "scenarios/templates/absent_io.yaml");
            CHECK(f.line == std::size_t{6} || f.line == std::size_t{7});
            CHECK(f.column > 0);
            CHECK(!f.path.empty());
            CHECK_EQ(f.call_stack.size(), std::size_t{1});
            if (!f.call_stack.empty())
            {
                CHECK(f.call_stack[0].file == "scenarios/main.yaml");
                CHECK_EQ(f.call_stack[0].line, std::size_t{6});
                CHECK(f.call_stack[0].name == "call absent io");
            }
        }
        CHECK_EQ(checkedErrors, std::size_t{2});

        tplCtx.case_name = "good";
        const ScenarioRead goodR = read_scenario(yaml, cat, tplCtx);
        CHECK(goodR.scenario.has_value());
        CHECK_EQ(error_count(goodR), std::size_t{0});
        CHECK(check_passed(goodR, true));
    }

    // 12. Valid entry immediately following an invalid entry (no state corruption across inputs, set, dither).
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Body.boost: { dither: bad }\n"
            "  Body.level: { dither: { sine: { amplitude: 1, period_ms: 100 } } }\n"
            "steps:\n"
            "  - set: { Body.boost: [1, 2], Body.level: 10 }\n"
            "  - dither: { Body.boost: { sine: { amplitude: -1, period_ms: 100 } }, Body.level: none }\n"
            "  - set: { Body.level: 20 }\n"
            "  - expect: { Body.level: 20 }\n",
            cat, ctx);
        CHECK(!r.scenario.has_value());
        CHECK_EQ(error_count(r), std::size_t{3});
        CHECK(has_finding(r, Severity::Error, "value", 3, "Body.boost"));
        CHECK(has_finding(r, Severity::Error, "scenario-value", 6, "Body.boost"));
        CHECK(has_finding(r, Severity::Error, "value", 7, "Body.boost"));
    }

    // Out-of-scope preservation: absent ramp/wave still reads only duration fields.
    {
        const ScenarioRead r = read_scenario(
            kHead +
                "  - ramp: { Body.boost: { to: [1, 2], over_ms: 40 } }\n"
                "  - wave: { Body.boost: { sine: { amplitude: -1, period_ms: 40 }, for_ms: 60 } }\n"
                "  - expect: { Body.level: 0 }\n",
            cat, ctx);
        CHECK(r.scenario.has_value());
        CHECK_EQ(error_count(r), std::size_t{0});
        CHECK_EQ(r.scenario->steps[0].skipped_ms, std::int64_t{40});
        CHECK_EQ(r.scenario->steps[1].skipped_ms, std::int64_t{60});
        CHECK(check_passed(r, true));
    }
}
