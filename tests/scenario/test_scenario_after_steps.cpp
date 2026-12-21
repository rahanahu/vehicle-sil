// SPDX-License-Identifier: MIT
//
// B3 (`after_steps`) fixed-delay conversion tests: exact requested & applied parity with
// `after_ms`, same-period and cross-period ECU switching, multi-axis ramps, beside-expect
// isolation, templates & parameter constraints, B1 known-length skip vs unknown-period
// rejection, sub-millisecond unit & overflow diagnostics, and standalone unverified semantics.
#include "scenario_test_support.hpp"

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

} // namespace

TEST_CASE(scenario_after_steps_10ms_and_20ms_match_after_ms_requested_and_applied)
{
    // 10 ms ECU: ON requested at 3 ms (applied 10 ms), OFF with after_steps: 1 -> requested 13 ms, applied 20 ms.
    const std::string afterMs10 = kHead + "  - at_ms: 3\n"
                                          "    set: { Body.level: 1 }\n"
                                          "  - after_ms: 10\n"
                                          "    set: { Body.level: 0 }\n"
                                          "  - at_ms: 20\n"
                                          "    expect: { Body.level: 0, Body.level_changed_at_ms: 20 }\n";
    const std::string afterSteps10 = kHead + "  - at_ms: 3\n"
                                             "    set: { Body.level: 1 }\n"
                                             "  - after_steps: 1\n"
                                             "    set: { Body.level: 0 }\n"
                                             "  - at_ms: 20\n"
                                             "    expect: { Body.level: 0, Body.level_changed_at_ms: 20 }\n";
    const Scenario sRef10 = read(afterMs10, catalog(10ms, 10ms));
    const Scenario sNew10 = read(afterSteps10, catalog(10ms, 10ms));
    CHECK_EQ(sNew10.steps[1].after_ms, std::int64_t{10});
    CHECK(!sNew10.steps[1].at_ms.has_value());

    World wRef10;
    World wNew10;
    const ScenarioRun rRef10 = wRef10.run(sRef10);
    const ScenarioRun rNew10 = wNew10.run(sNew10);
    check_text(text_of(rNew10), text_of(rRef10));
    check_text(joined(wNew10.log), joined(wRef10.log));
    check_text(joined(wNew10.log), "Body.level=1 for 3 applied at 10\n"
                                   "Body.level=0 for 13 applied at 20\n");
    CHECK_EQ(ms_of(*rNew10.steps[1].start), std::int64_t{13});
    CHECK_EQ(ms_of(*rNew10.steps[1].at), std::int64_t{20});
    CHECK_EQ(ms_of(*rNew10.steps[1].end), std::int64_t{13});

    // 20 ms ECU: ON requested at 3 ms (applied 20 ms), OFF with after_steps: 1 -> requested 23 ms, applied 40 ms.
    const std::string afterMs20 = kHead + "  - at_ms: 3\n"
                                          "    set: { Body.level: 1 }\n"
                                          "  - after_ms: 20\n"
                                          "    set: { Body.level: 0 }\n"
                                          "  - at_ms: 40\n"
                                          "    expect: { Body.level: 0, Body.level_changed_at_ms: 40 }\n";
    const std::string afterSteps20 = kHead + "  - at_ms: 3\n"
                                             "    set: { Body.level: 1 }\n"
                                             "  - after_steps: 1\n"
                                             "    set: { Body.level: 0 }\n"
                                             "  - at_ms: 40\n"
                                             "    expect: { Body.level: 0, Body.level_changed_at_ms: 40 }\n";
    const Scenario sRef20 = read(afterMs20, catalog(20ms, 20ms));
    const Scenario sNew20 = read(afterSteps20, catalog(20ms, 20ms));
    CHECK_EQ(sNew20.steps[1].after_ms, std::int64_t{20});

    World wRef20;
    wRef20.ecus[0].step = 20ms;
    wRef20.ecus[0].sample_period = 20ms;
    World wNew20;
    wNew20.ecus[0].step = 20ms;
    wNew20.ecus[0].sample_period = 20ms;
    const ScenarioRun rRef20 = wRef20.run(sRef20);
    const ScenarioRun rNew20 = wNew20.run(sNew20);
    check_text(text_of(rNew20), text_of(rRef20));
    check_text(joined(wNew20.log), joined(wRef20.log));
    check_text(joined(wNew20.log), "Body.level=1 for 3 applied at 20\n"
                                   "Body.level=0 for 23 applied at 40\n");
    CHECK_EQ(ms_of(*rNew20.steps[1].start), std::int64_t{23});
    CHECK_EQ(ms_of(*rNew20.steps[1].at), std::int64_t{40});
    CHECK_EQ(ms_of(*rNew20.steps[1].end), std::int64_t{23});

    // after_steps: 0 at t = 0 allows Parameter write; after_steps: 1 rejects Parameter write.
    const ScenarioRead paramZero = read_scenario(kHead + "  - after_steps: 0\n    set: { Body.gain: 7 }\n", catalog());
    check_text(lines(paramZero.findings), "");
    CHECK(paramZero.scenario.has_value());
    const ScenarioRead paramLater = read_scenario(kHead + "  - after_steps: 1\n    set: { Body.gain: 7 }\n", catalog());
    CHECK(!paramLater.scenario.has_value());
    CHECK(has_finding(paramLater.findings, Severity::Error, "scenario-not-writable", "not at 10 ms"));
}

TEST_CASE(scenario_after_steps_same_period_switching_ramp_wave_beside_and_after_wait)
{
    // 1. Two ECUs with the SAME period (10 ms) in one set / ramp / wave step succeed.
    const std::string samePeriod =
        kHead + "  - at_ms: 0\n"
                "    set: { Body.level: 5, Door.level: 5 }\n"
                "  - after_steps: 2\n"
                "    set: { Body.level: 10, Door.level: 20 }\n"
                "  - after_steps: 1\n"
                "    ramp: { Body.level: { to: 30, over_ms: 40 }, Door.level: { to: 50, over_ms: 100 } }\n"
                "  - after_steps: 1\n"
                "    wave: { Body.level: { pulse: { value: 60, width_ms: 20 } }, Door.level: { pulse: { value: 70, width_ms: 10 } } }\n"
                "  - after_steps: 0\n"
                "    set: { Body.level: 1 }\n";
    const Scenario sSame = read(samePeriod, catalog(10ms, 10ms));
    CHECK_EQ(sSame.steps[1].after_ms, std::int64_t{20});
    CHECK_EQ(sSame.steps[2].after_ms, std::int64_t{10});
    CHECK_EQ(sSame.steps[3].after_ms, std::int64_t{10});
    CHECK_EQ(sSame.steps[4].after_ms, std::int64_t{0});
    World wSame;
    const ScenarioRun rSame = wSame.run(sSame);
    CHECK(rSame.status == ScenarioStatus::Passed);
    // Step 1: 0 -> 0; Step 2: 20 -> 20; Step 3 (ramp, longest over_ms = 100): 30 -> 130;
    // Step 4 (wave, longest width_ms = 20): 140 -> 160; Step 5 (after_steps: 0): 160 -> 160.
    CHECK_EQ(ms_of(*rSame.steps[1].start), std::int64_t{20});
    CHECK_EQ(ms_of(*rSame.steps[2].start), std::int64_t{30});
    CHECK_EQ(ms_of(*rSame.steps[2].end), std::int64_t{130});
    CHECK_EQ(ms_of(*rSame.steps[3].start), std::int64_t{140});
    CHECK_EQ(ms_of(*rSame.steps[3].end), std::int64_t{160});
    CHECK_EQ(ms_of(*rSame.steps[4].start), std::int64_t{160});

    // 2. Switching to a DIFFERENT-period ECU uses the NEW step's target period anchored to the
    //    previous step's planned end, without guaranteeing previous ECU completion.
    //    Body = 10 ms, Door = 20 ms.
    const std::string switchEcu =
        kHead + "  - at_ms: 3\n"
                "    set: { Door.level: 1 }\n"        // Door 20 ms: requested 3, applied 20, planned end 3
                "  - after_steps: 1\n"
                "    set: { Body.level: 2 }\n"        // Body 10 ms: requested 3 + 10 = 13, applied 20, planned end 13
                "  - after_steps: 1\n"
                "    set: { Door.level: 3 }\n"        // Door 20 ms: requested 13 + 20 = 33, applied 40, planned end 33
                "  - ramp: { Body.level: { to: 10, over_ms: 40 }, Body.ratio: { to: 0.5, over_ms: 100 } }\n"
                "  - after_steps: 1\n"
                "    set: { Door.level: 4 }\n";       // Door 20 ms: requested 133 + 20 = 153, applied 160
    const Scenario sSwitch = read(switchEcu, catalog(10ms, 20ms));
    World wSwitch;
    wSwitch.ecus[1].step = 20ms;
    wSwitch.ecus[1].sample_period = 20ms;
    const ScenarioRun rSwitch = wSwitch.run(sSwitch);
    CHECK(rSwitch.status == ScenarioStatus::Passed);
    CHECK_EQ(ms_of(*rSwitch.steps[0].start), std::int64_t{3});
    CHECK_EQ(ms_of(*rSwitch.steps[0].at), std::int64_t{20});
    CHECK_EQ(ms_of(*rSwitch.steps[1].start), std::int64_t{13});
    CHECK_EQ(ms_of(*rSwitch.steps[1].at), std::int64_t{20});
    CHECK_EQ(ms_of(*rSwitch.steps[2].start), std::int64_t{33});
    CHECK_EQ(ms_of(*rSwitch.steps[2].at), std::int64_t{40});
    CHECK_EQ(ms_of(*rSwitch.steps[3].start), std::int64_t{33});
    CHECK_EQ(ms_of(*rSwitch.steps[3].end), std::int64_t{133});
    CHECK_EQ(ms_of(*rSwitch.steps[4].start), std::int64_t{153});
    CHECK_EQ(ms_of(*rSwitch.steps[4].at), std::int64_t{160});
    // Check pre-rounding requested times directly in world.log.
    CHECK(joined(wSwitch.log).find("Door.level=1 for 3 applied at 20\n") != std::string::npos);
    CHECK(joined(wSwitch.log).find("Body.level=2 for 13 applied at 20\n") != std::string::npos);
    CHECK(joined(wSwitch.log).find("Door.level=3 for 33 applied at 40\n") != std::string::npos);
    CHECK(joined(wSwitch.log).find("Door.level=4 for 153 applied at 160\n") != std::string::npos);

    // 3. Beside `expect` referencing a DIFFERENT-period ECU must NOT cause a mixed-period error:
    //    only the write targets (`ramp` / `wave`) determine P.
    const std::string besideDifferentPeriod =
        kHead + "  - at_ms: 0\n"
                "    set: { Body.level: 10 }\n"
                "  - after_steps: 2\n"
                "    ramp: { Body.level: { to: 20, over_ms: 30 } }\n"
                "    expect: { Door.level: 0 }\n"
                "  - after_steps: 1\n"
                "    wave: { Body.level: { pulse: { value: 25, width_ms: 20 } } }\n"
                "    expect: { Door.level: 0 }\n";
    const ScenarioRead rBeside = read_scenario(besideDifferentPeriod, catalog(10ms, 20ms));
    check_text(lines(rBeside.findings), "");
    CHECK(rBeside.scenario.has_value());
    CHECK_EQ(rBeside.scenario->steps[1].after_ms, std::int64_t{20});
    CHECK_EQ(rBeside.scenario->steps[2].after_ms, std::int64_t{10});

    // 4. `after_steps` after a wait step (`wait_until` / `within_ms`) chains from the wait's runtime end.
    const std::string afterWait =
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 500\n"
                "  - after_steps: 2\n"
                "    set: { Body.level: 9 }\n"
                "  - after_steps: 1\n"
                "    set: { Door.level: 4 }\n";
    const Scenario sWait = read(afterWait, catalog(10ms, 20ms));
    CHECK_EQ(sWait.steps[1].after_ms, std::int64_t{20});
    CHECK_EQ(sWait.steps[2].after_ms, std::int64_t{20});
    World wWait;
    wWait.ecus[1].step = 20ms;
    wWait.ecus[1].sample_period = 20ms;
    const ScenarioRun rWait = wWait.run(sWait);
    CHECK(rWait.status == ScenarioStatus::Passed);
    // Body.pulse is true at 200 ms -> wait_until ends at 220 ms (P=210, +10 tick).
    // Step 2: 220 + 2*10 = 240 ms; Step 3: 240 + 1*20 = 260 ms.
    CHECK_EQ(ms_of(*rWait.steps[0].end), std::int64_t{220});
    CHECK_EQ(ms_of(*rWait.steps[1].start), std::int64_t{240});
    CHECK_EQ(ms_of(*rWait.steps[2].start), std::int64_t{260});
}

TEST_CASE(scenario_after_steps_templates_and_parameters)
{
    const std::string tpl =
        "vehicle_sil_scenario_template: 2\n"
        "parameters:\n"
        "  step_gap: { type: integer, default: 1 }\n"
        "  target: { type: integer }\n"
        "steps:\n"
        "  - after_steps: \"${step_gap}\"\n"
        "    set: { Body.level: \"${target}\" }\n"
        "  - after_steps: 2\n"
        "    ramp: { Body.level: { to: 30, over_ms: 50 } }\n"
        "  - after_steps: 1\n"
        "    wave: { Body.level: { pulse: { value: 40, width_ms: 20 } } }\n";

    // Template call with at_ms: 100 and another with after_ms: 50.
    const std::string text =
        "vehicle_sil_scenario: 2\n"
        "params: { gap: 3 }\n"
        "steps:\n"
        "  - at_ms: 100\n"
        "    template: templates/pulse.yaml\n"
        "    params: { step_gap: \"${gap}\", target: 10 }\n"
        "  - after_ms: 50\n"
        "    template: templates/pulse.yaml\n"
        "    params: { target: 20 }\n";
    const ScenarioContext ctx = with_files({{"templates/pulse.yaml", tpl}});
    const ScenarioRead r = read_scenario(text, catalog(10ms, 10ms), ctx);
    check_text(lines(r.findings), "");
    CHECK(r.scenario.has_value());
    CHECK_EQ(r.scenario->steps.size(), std::size_t{6});
    // First call: at_ms: 100 + after_steps: 3 (30 ms) -> at_ms = 130.
    CHECK(r.scenario->steps[0].at_ms.has_value());
    CHECK_EQ(*r.scenario->steps[0].at_ms, std::int64_t{130});
    // Step 1: after_steps: 2 -> 20 ms (starts at 150, ends at 200).
    CHECK_EQ(r.scenario->steps[1].after_ms, std::int64_t{20});
    // Step 2: after_steps: 1 -> 10 ms (starts at 210, ends at 230).
    CHECK_EQ(r.scenario->steps[2].after_ms, std::int64_t{10});
    // Second call: after_ms: 50 + default step_gap: 1 (10 ms) -> after_ms = 60 (starts at 290).
    CHECK(!r.scenario->steps[3].at_ms.has_value());
    CHECK_EQ(r.scenario->steps[3].after_ms, std::int64_t{60});

    World w;
    const ScenarioRun run = w.run(*r.scenario);
    CHECK(run.status == ScenarioStatus::Passed);
    CHECK_EQ(ms_of(*run.steps[0].start), std::int64_t{130});
    CHECK_EQ(ms_of(*run.steps[1].start), std::int64_t{150});
    CHECK_EQ(ms_of(*run.steps[2].start), std::int64_t{210});
    CHECK_EQ(ms_of(*run.steps[3].start), std::int64_t{290});

    // inspect_scenario discovers ${n} used in after_steps, and missing_params tracks undefined ${n}.
    ScenarioContext inspCtx = ctx;
    inspCtx.params = {param("n", "2", ParamSource::CommandLine)};
    const ScenarioInspection insp = inspect_scenario(
        "vehicle_sil_scenario: 2\nsteps:\n  - after_steps: \"${n}\"\n    set: { Body.level: 1 }\n", inspCtx);
    CHECK(std::find(insp.param_names.begin(), insp.param_names.end(), "n") != insp.param_names.end());
    const ScenarioRead missingRead = check_scenario_standalone(
        "vehicle_sil_scenario: 2\nsteps:\n  - after_steps: \"${n}\"\n    set: { Body.level: 1 }\n", ctx);
    CHECK(std::find(missingRead.missing_params.begin(), missingRead.missing_params.end(), "n") !=
          missingRead.missing_params.end());

    // ParamType::Integer constraint tracking: forwarding the same root param as both boolean and after_steps conflicts.
    const std::string conflict =
        "vehicle_sil_scenario: 2\n"
        "params: { x: 1 }\n"
        "steps:\n"
        "  - after_steps: \"${x}\"\n"
        "    set: { Body.level: 1 }\n"
        "  - set: { Body.lamp: \"${x}\" }\n";
    const ScenarioRead rConflict = read_scenario(conflict, catalog());
    CHECK(!rConflict.scenario.has_value());
    CHECK(has_finding(rConflict.findings, Severity::Error, "scenario-param", "incompatible types"));
}

TEST_CASE(scenario_after_steps_absent_variables_and_b1_known_length_skip)
{
    // 1. Explicit absent: true on a described participant with known step (10 ms):
    //    preserves B1 known-length skip (scenario-step-skipped & scenario-mixed-absent).
    ScenarioContext ctx;
    ctx.variant = "small";
    const std::string skipScenario =
        kHead + "  - at_ms: 3\n"
                "    set: { Body.level: 1 }\n"
                "  - after_steps: 1\n"
                "    ramp: { Body.boost: { to: 5, over_ms: 100 } }\n"
                "  - after_steps: 2\n"
                "    set: { Body.boost: 2, Door.level: 7 }\n"
                "  - after_steps: 1\n"
                "    set: { Body.level: 0 }\n";
    const ScenarioRead rSkip = read_scenario(skipScenario, catalog_without_boost(), ctx);
    CHECK(rSkip.scenario.has_value());
    CHECK_EQ(rSkip.skipped, std::size_t{2});
    CHECK(has_finding(rSkip.findings, Severity::Note, "scenario-step-skipped"));
    CHECK(has_finding(rSkip.findings, Severity::Warning, "scenario-mixed-absent"));

    World wSkip;
    const ScenarioRun runSkip = wSkip.run(*rSkip.scenario);
    CHECK(runSkip.status == ScenarioStatus::Passed);
    // Step 1: 3 -> 3 (applied 10)
    // Step 2 (skipped ramp Body.boost, 1*10=10): 13 -> 113
    // Step 3 (skipped mixed-absent Body.boost + Door.level, 2*10=20): 133 -> 133
    // Step 4 (set Body.level: 0, 1*10=10): 143 -> 143 (applied 150)
    CHECK_EQ(ms_of(*runSkip.steps[1].start), std::int64_t{13});
    CHECK_EQ(ms_of(*runSkip.steps[1].end), std::int64_t{113});
    CHECK_EQ(ms_of(*runSkip.steps[2].start), std::int64_t{133});
    CHECK_EQ(ms_of(*runSkip.steps[2].end), std::int64_t{133});
    CHECK_EQ(ms_of(*runSkip.steps[3].start), std::int64_t{143});
    CHECK_EQ(ms_of(*runSkip.steps[3].at), std::int64_t{150});

    // 2. Explicit absent: true mixed with a DIFFERENT-period participant -> REJECTED as mixed periods.
    ScenarioCatalog mixedAbsentCat = catalog_without_boost();
    mixedAbsentCat[1].step = 20ms; // Door is 20 ms, Body is 10 ms
    const ScenarioRead rMixedAbsent = read_scenario(
        kHead + "  - after_steps: 1\n    set: { Body.boost: 2, Door.level: 7 }\n", mixedAbsentCat, ctx);
    CHECK(!rMixedAbsent.scenario.has_value());
    CHECK(has_finding(rMixedAbsent.findings, Severity::Error, "scenario-time", "different periods"));

    // 3. Participant left out by variant (not_in_variant = true, step = 0):
    //    period is UNKNOWN -> REJECTED without falling back to time_step_ms or 1 ms!
    ScenarioCatalog leftOutCat = catalog(10ms, 10ms);
    CatalogParticipant aux;
    aux.name = "Aux";
    aux.not_in_variant = true;
    aux.step = SimDuration::zero();
    leftOutCat.push_back(std::move(aux));

    const ScenarioRead rAllNotInVariant = read_scenario(
        kHead + "  - after_steps: 1\n    set: { Aux.level: 5 }\n", leftOutCat, ctx);
    CHECK(!rAllNotInVariant.scenario.has_value());
    CHECK(has_finding(rAllNotInVariant.findings, Severity::Error, "scenario-time", "not in variant small"));

    const ScenarioRead rMixedNotInVariant = read_scenario(
        kHead + "  - after_steps: 1\n    set: { Body.level: 5, Aux.level: 5 }\n", leftOutCat, ctx);
    CHECK(!rMixedNotInVariant.scenario.has_value());
    CHECK(has_finding(rMixedNotInVariant.findings, Severity::Error, "scenario-time", "Aux.level"));

    const ScenarioRead rZeroNotInVariant = read_scenario(
        kHead + "  - after_steps: 0\n    set: { Aux.level: 5 }\n", leftOutCat, ctx);
    CHECK(!rZeroNotInVariant.scenario.has_value());
    CHECK(has_finding(rZeroNotInVariant.findings, Severity::Error, "scenario-time", "not in variant small"));

    // 4. Usable participant whose step <= 0 (unknown period) -> REJECTED even for after_steps: 0!
    const ScenarioRead rUnknownStep = read_scenario(
        kHead + "  - after_steps: 0\n    set: { Body.level: 1 }\n", catalog(SimDuration::zero(), 10ms));
    CHECK(!rUnknownStep.scenario.has_value());
    CHECK(has_finding(rUnknownStep.findings, Severity::Error, "scenario-time", "step period is not known"));
}

TEST_CASE(scenario_after_steps_rejects_invalid_values_combinations_and_step_kinds)
{
    const auto expect_rejected = [](const std::string& yaml, const std::string& code, const std::string& needle = {},
                                    const ScenarioCatalog& cat = catalog()) {
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        CHECK(has_finding(r.findings, Severity::Error, code, needle));
    };

    // Invalid value types & ranges: negative, float, bool, quoted string, list, mapping, null, int64 overflow.
    expect_rejected(kHead + "  - after_steps: -1\n    set: { Body.level: 1 }\n", "value", "0 or more");
    expect_rejected(kHead + "  - after_steps: 1.5\n    set: { Body.level: 1 }\n", "value", "whole number");
    expect_rejected(kHead + "  - after_steps: 1.0\n    set: { Body.level: 1 }\n", "value", "whole number");
    expect_rejected(kHead + "  - after_steps: true\n    set: { Body.level: 1 }\n", "value", "whole number");
    expect_rejected(kHead + "  - after_steps: false\n    set: { Body.level: 1 }\n", "value", "whole number");
    expect_rejected(kHead + "  - after_steps: \"1\"\n    set: { Body.level: 1 }\n", "value", "without quotes");
    expect_rejected(kHead + "  - after_steps: [1]\n    set: { Body.level: 1 }\n", "value", "whole number");
    expect_rejected(kHead + "  - after_steps: { a: 1 }\n    set: { Body.level: 1 }\n", "value", "whole number");
    expect_rejected(kHead + "  - after_steps: \n    set: { Body.level: 1 }\n", "value", "whole number");
    expect_rejected(kHead + "  - after_steps: 9223372036854775808\n    set: { Body.level: 1 }\n", "value",
                    "at most 0x7FFFFFFFFFFFFFFF");

    // Mutually exclusive timing keys.
    expect_rejected(kHead + "  - at_ms: 10\n    after_steps: 1\n    set: { Body.level: 1 }\n", "value",
                    "at_ms and after_steps");
    expect_rejected(kHead + "  - after_ms: 10\n    after_steps: 1\n    set: { Body.level: 1 }\n", "value",
                    "after_ms and after_steps");
    expect_rejected(kHead + "  - at_ms: 10\n    after_ms: 10\n    after_steps: 1\n    set: { Body.level: 1 }\n", "value",
                    "at_ms, after_ms and after_steps");

    // Disallowed step kinds: dither, expect, wait_until, expect_can, template call.
    expect_rejected(kHead + "  - after_steps: 1\n    dither: { Body.level: none }\n", "value",
                    "goes with set, ramp and wave, not with dither");
    expect_rejected(kHead + "  - after_steps: 1\n    expect: { Body.level: 0 }\n", "value",
                    "goes with set, ramp and wave, not with expect");
    expect_rejected(kHead + "  - after_steps: 1\n    wait_until: { Body.level: 0 }\n    timeout_ms: 10\n", "value",
                    "goes with set, ramp and wave, not with wait_until");
    expect_rejected(kHead + "  - after_steps: 1\n    expect_can: { network: CAN1, j1939: { pgn: 0xF004 }, match: first }\n    within_ms: 10\n",
                    "value", "goes with set, ramp and wave, not with expect_can");
    expect_rejected(kHead + "  - after_steps: 1\n    template: templates/x.yaml\n", "value",
                    "goes with set, ramp and wave, not with template");

    // Mixed periods in one step (including after_steps: 0): verify line, column, path, targets, participants, periods, split guidance.
    const ScenarioRead rMixed = read_scenario(
        kHead + "  - after_steps: 1\n    set: { Body.level: 1, Door.level: 2 }\n", catalog(10ms, 20ms));
    CHECK(!rMixed.scenario.has_value());
    bool foundMixed = false;
    for (const Finding& f : rMixed.findings)
    {
        if (f.severity == Severity::Error && f.code == "scenario-time")
        {
            foundMixed = true;
            CHECK_EQ(f.line, std::size_t{3});
            CHECK(f.column > 0);
            CHECK(f.path == "steps[0].after_steps");
            CHECK(f.message.find("Body.level") != std::string::npos);
            CHECK(f.message.find("Door.level") != std::string::npos);
            CHECK(f.message.find("Body") != std::string::npos);
            CHECK(f.message.find("Door") != std::string::npos);
            CHECK(f.message.find("10 ms") != std::string::npos);
            CHECK(f.message.find("20 ms") != std::string::npos);
            CHECK(f.message.find("split") != std::string::npos);
        }
    }
    CHECK(foundMixed);

    const ScenarioRead rMixedZero = read_scenario(
        kHead + "  - after_steps: 0\n    set: { Body.level: 1, Door.level: 2 }\n", catalog(10ms, 20ms));
    CHECK(!rMixedZero.scenario.has_value());
    CHECK(has_finding(rMixedZero.findings, Severity::Error, "scenario-time", "different periods"));
}

TEST_CASE(scenario_after_steps_sub_millisecond_and_overflow_distinction)
{
    // Sub-millisecond ECU period (500 us = 0.5 ms):
    // - after_steps: 1 -> 0.5 ms (not whole ms) -> REJECTED without rounding.
    const ScenarioCatalog subMsCat = catalog(500us, 500us);
    const ScenarioRead rSubBad = read_scenario(
        kHead + "  - after_steps: 1\n    set: { Body.level: 1 }\n", subMsCat);
    CHECK(!rSubBad.scenario.has_value());
    CHECK(has_finding(rSubBad.findings, Severity::Error, "scenario-time", "0.5 ms"));
    CHECK(has_finding(rSubBad.findings, Severity::Error, "scenario-time", "whole number of milliseconds"));

    // - after_steps: 2 -> 1.0 ms (EXACT whole ms!) -> ACCEPTED as 1 ms.
    const ScenarioRead rSubExact = read_scenario(
        kHead + "  - after_steps: 2\n    set: { Body.level: 1 }\n", subMsCat);
    check_text(lines(rSubExact.findings), "");
    CHECK(rSubExact.scenario.has_value());
    CHECK_EQ(rSubExact.scenario->steps[0].after_ms, std::int64_t{1});

    // - after_steps: 0 with known 500 us period -> 0 ms exact -> ACCEPTED.
    const ScenarioRead rSubZero = read_scenario(
        kHead + "  - after_steps: 0\n    set: { Body.level: 1 }\n", subMsCat);
    check_text(lines(rSubZero.findings), "");
    CHECK(rSubZero.scenario.has_value());
    CHECK_EQ(rSubZero.scenario->steps[0].after_ms, std::int64_t{0});

    // Exact maximum boundary: 10^11 steps * 10 ms = 10^12 ms == config::kMaxMillis -> ACCEPTED.
    const ScenarioRead rBoundary = read_scenario(
        kHead + "  - after_steps: 100000000000\n    set: { Body.level: 1 }\n", catalog(10ms, 10ms));
    check_text(lines(rBoundary.findings), "");
    CHECK(rBoundary.scenario.has_value());
    CHECK_EQ(rBoundary.scenario->steps[0].after_ms, config::kMaxMillis);

    // Multiplication overflow: (10^11 + 1) * 10 ms > kMaxMillis -> distinct multiplication overflow message.
    const ScenarioRead rMulOver = read_scenario(
        kHead + "  - after_steps: 100000000001\n    set: { Body.level: 1 }\n", catalog(10ms, 10ms));
    CHECK(!rMulOver.scenario.has_value());
    CHECK(has_finding(rMulOver.findings, Severity::Error, "scenario-time", "after_steps (100000000001) x 10 ms exceeds"));
    CHECK(!has_finding(rMulOver.findings, Severity::Error, "scenario-time", "the scenario can last"));

    // INT64_MAX multiplication overflow: UB-free!
    const ScenarioRead rInt64MaxMul = read_scenario(
        kHead + "  - after_steps: 9223372036854775807\n    set: { Body.level: 1 }\n", catalog(10ms, 10ms));
    CHECK(!rInt64MaxMul.scenario.has_value());
    CHECK(has_finding(rInt64MaxMul.findings, Severity::Error, "scenario-time",
                      "after_steps (9223372036854775807) x 10 ms exceeds"));

    // End-time addition overflow (multiplication 1*10 = 10 ms is valid, base + delay exceeds kMaxMillis):
    const ScenarioRead rAddOver = read_scenario(
        kHead + "  - at_ms: 999999999995\n"
                "    set: { Body.level: 1 }\n"
                "  - after_steps: 1\n"
                "    set: { Body.level: 2 }\n",
        catalog(10ms, 10ms));
    CHECK(!rAddOver.scenario.has_value());
    CHECK(has_finding(rAddOver.findings, Severity::Error, "scenario-time", "the scenario can last 1000000000005 ms"));
    CHECK(!has_finding(rAddOver.findings, Severity::Error, "scenario-time", "x 10 ms exceeds"));

    // End-time addition overflow with ramp length (base + delay == kMaxMillis, + over_ms exceeds kMaxMillis):
    const ScenarioRead rLenOver = read_scenario(
        kHead + "  - at_ms: 999999999990\n"
                "    set: { Body.level: 1 }\n"
                "  - after_steps: 1\n"
                "    ramp: { Body.level: { to: 10, over_ms: 10 } }\n",
        catalog(10ms, 10ms));
    CHECK(!rLenOver.scenario.has_value());
    CHECK(has_finding(rLenOver.findings, Severity::Error, "scenario-time", "the scenario can last 1000000000010 ms"));
}

TEST_CASE(scenario_after_steps_standalone_unverified_vs_bound_rejection)
{
    // 1. Standalone accepts valid after_steps with Note `scenario-after-steps-unverified` (no Error, no 1 ms guess).
    const std::string validStandalone =
        "vehicle_sil_scenario: 2\n"
        "end_ms: 50\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    set: { Engine.engine.throttle: 50 }\n"
        "  - after_steps: 1\n"
        "    set: { Engine.engine.throttle: 0 }\n"
        "  - at_ms: 50\n"
        "    expect: { Engine.engine.speed: { ge: 0 } }\n";
    const ScenarioRead sValid = check_scenario_standalone(validStandalone);
    CHECK(sValid.scenario.has_value());
    CHECK(errors_only(sValid.findings).empty());
    CHECK(has_finding(sValid.findings, Severity::Note, "scenario-after-steps-unverified"));

    // 2. Standalone after wait_until + expect + after_steps: 1 must NOT emit false scenario-same-time-order warning.
    const std::string afterWaitExpect =
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 0 }\n"
                "  - after_steps: 1\n"
                "    set: { Body.level: 5 }\n";
    const ScenarioRead sNoFalseSameTime = check_scenario_standalone(afterWaitExpect);
    CHECK(sNoFalseSameTime.scenario.has_value());
    CHECK(errors_only(sNoFalseSameTime.findings).empty());
    CHECK(has_finding(sNoFalseSameTime.findings, Severity::Note, "scenario-after-steps-unverified"));
    CHECK(!has_finding(sNoFalseSameTime.findings, Severity::Warning, "scenario-same-time-order"));

    // 3. Standalone still rejects syntax/type/range/mutual-exclusion/disallowed-step-kind and backward at_ms.
    CHECK(!check_scenario_standalone(kHead + "  - after_steps: -1\n    set: { Body.level: 1 }\n").scenario.has_value());
    CHECK(!check_scenario_standalone(kHead + "  - after_steps: 1.5\n    set: { Body.level: 1 }\n").scenario.has_value());
    CHECK(!check_scenario_standalone(kHead + "  - after_steps: true\n    set: { Body.level: 1 }\n").scenario.has_value());
    CHECK(!check_scenario_standalone(kHead + "  - at_ms: 10\n    after_steps: 1\n    set: { Body.level: 1 }\n").scenario.has_value());
    CHECK(!check_scenario_standalone(kHead + "  - after_steps: 1\n    expect: { Body.level: 0 }\n").scenario.has_value());
    const ScenarioRead sBackward = check_scenario_standalone(
        kHead + "  - at_ms: 20\n"
                "    set: { Body.level: 1 }\n"
                "  - after_steps: 1\n"
                "    set: { Body.level: 2 }\n"
                "  - at_ms: 10\n"
                "    set: { Body.level: 3 }\n");
    CHECK(!sBackward.scenario.has_value());
    CHECK(has_finding(sBackward.findings, Severity::Error, "scenario-time", "before the end of the step before it"));

    // 4. Same mixed-period scenario: unverified Note in standalone, Error in bound mode.
    const std::string mixed = kHead + "  - after_steps: 1\n    set: { Body.level: 1, Door.level: 2 }\n";
    const ScenarioRead sMixedStandalone = check_scenario_standalone(mixed);
    CHECK(sMixedStandalone.scenario.has_value());
    CHECK(has_finding(sMixedStandalone.findings, Severity::Note, "scenario-after-steps-unverified"));
    const ScenarioRead sMixedBound = read_scenario(mixed, catalog(10ms, 20ms));
    CHECK(!sMixedBound.scenario.has_value());
    CHECK(has_finding(sMixedBound.findings, Severity::Error, "scenario-time", "different periods"));
}

TEST_CASE(scenario_after_steps_zero_standalone_same_time_order_and_timing_parity)
{
    const auto same_time_warnings = [](const std::vector<Finding>& findings) {
        std::vector<Finding> out;
        for (const Finding& f : findings)
        {
            if (f.severity == Severity::Warning && f.code == "scenario-same-time-order")
            {
                out.push_back(f);
            }
        }
        return out;
    };

    // 1. Direct step `after_steps: 0` matches `after_ms: 0` `scenario-same-time-order` warning in standalone & bound,
    //    while preserving `scenario-after-steps-unverified` Note in standalone.
    const std::string directMs0 =
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - after_ms: 0\n"
                "    set: { Body.level: 1 }\n";
    const std::string directSteps0 =
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - after_steps: 0\n"
                "    set: { Body.level: 1 }\n";
    const ScenarioRead refDirect = check_scenario_standalone(directMs0);
    const ScenarioRead gotDirect = check_scenario_standalone(directSteps0);
    const ScenarioRead boundDirect = read_scenario(directSteps0, catalog());
    CHECK(gotDirect.scenario.has_value());
    CHECK(errors_only(gotDirect.findings).empty());
    CHECK(has_finding(gotDirect.findings, Severity::Note, "scenario-after-steps-unverified"));
    check_text(lines(same_time_warnings(gotDirect.findings)), lines(same_time_warnings(refDirect.findings)));
    check_text(lines(same_time_warnings(gotDirect.findings)), lines(same_time_warnings(boundDirect.findings)));
    CHECK(has_finding(gotDirect.findings, Severity::Warning, "scenario-same-time-order", "(0 ms)"));

    // 2. Template step `after_steps: 0` (including inherited caller `at_ms`) matches `after_ms: 0`.
    const std::string tplMs0 =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - expect: { Body.level: 1 }\n"
        "  - after_ms: 0\n"
        "    set: { Body.level: 1 }\n";
    const std::string tplSteps0 =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - expect: { Body.level: 1 }\n"
        "  - after_steps: 0\n"
        "    set: { Body.level: 1 }\n";
    const std::string tplInheritSteps0 =
        "vehicle_sil_scenario_template: 2\n"
        "steps:\n"
        "  - after_steps: 0\n"
        "    set: { Body.level: 1 }\n";
    const ScenarioContext tplRefCtx = with_files({{"templates/same_time.yaml", tplMs0}});
    const ScenarioContext tplStepsCtx = with_files({
        {"templates/same_time.yaml", tplSteps0},
        {"templates/inherit0.yaml", tplInheritSteps0},
    });
    const ScenarioRead refTpl =
        check_scenario_standalone(kHead + "  - at_ms: 100\n    template: templates/same_time.yaml\n", tplRefCtx);
    const ScenarioRead gotTpl =
        check_scenario_standalone(kHead + "  - at_ms: 100\n    template: templates/same_time.yaml\n", tplStepsCtx);
    CHECK(gotTpl.scenario.has_value());
    CHECK(errors_only(gotTpl.findings).empty());
    CHECK(has_finding(gotTpl.findings, Severity::Note, "scenario-after-steps-unverified"));
    check_text(lines(same_time_warnings(gotTpl.findings)), lines(same_time_warnings(refTpl.findings)));
    CHECK(has_finding(gotTpl.findings, Severity::Warning, "scenario-same-time-order", "(100 ms)"));

    const ScenarioRead gotTplInherit = check_scenario_standalone(
        kHead + "  - at_ms: 100\n"
                "    expect: { Body.level: 1 }\n"
                "  - at_ms: 100\n"
                "    template: templates/inherit0.yaml\n",
        tplStepsCtx);
    CHECK(gotTplInherit.scenario.has_value());
    CHECK(errors_only(gotTplInherit.findings).empty());
    CHECK(has_finding(gotTplInherit.findings, Severity::Note, "scenario-after-steps-unverified"));
    CHECK(has_finding(gotTplInherit.findings, Severity::Warning, "scenario-same-time-order", "(100 ms)"));

    // 3. Integer `${param}` resolving to 0 matches `after_ms: 0`; resolving to 1 emits NO false warning.
    const std::string paramSteps0 =
        "vehicle_sil_scenario: 2\n"
        "params: { n: 0 }\n"
        "steps:\n"
        "  - expect: { Body.level: 1 }\n"
        "  - after_steps: \"${n}\"\n"
        "    set: { Body.level: 1 }\n";
    const std::string paramMs0 =
        "vehicle_sil_scenario: 2\n"
        "params: { n: 0 }\n"
        "steps:\n"
        "  - expect: { Body.level: 1 }\n"
        "  - after_ms: \"${n}\"\n"
        "    set: { Body.level: 1 }\n";
    const ScenarioRead refParam = check_scenario_standalone(paramMs0);
    const ScenarioRead gotParam = check_scenario_standalone(paramSteps0);
    CHECK(gotParam.scenario.has_value());
    CHECK(errors_only(gotParam.findings).empty());
    CHECK(has_finding(gotParam.findings, Severity::Note, "scenario-after-steps-unverified"));
    check_text(lines(same_time_warnings(gotParam.findings)), lines(same_time_warnings(refParam.findings)));

    // 4. Direct and parameterized `after_steps: 1` must NOT emit false `scenario-same-time-order` warning.
    const ScenarioRead directSteps1 = check_scenario_standalone(
        kHead + "  - expect: { Body.level: 1 }\n"
                "  - after_steps: 1\n"
                "    set: { Body.level: 1 }\n");
    CHECK(directSteps1.scenario.has_value());
    CHECK(errors_only(directSteps1.findings).empty());
    CHECK(has_finding(directSteps1.findings, Severity::Note, "scenario-after-steps-unverified"));
    CHECK(same_time_warnings(directSteps1.findings).empty());

    const ScenarioRead paramSteps1 = check_scenario_standalone(
        "vehicle_sil_scenario: 2\n"
        "params: { n: 1 }\n"
        "steps:\n"
        "  - expect: { Body.level: 1 }\n"
        "  - after_steps: \"${n}\"\n"
        "    set: { Body.level: 1 }\n");
    CHECK(paramSteps1.scenario.has_value());
    CHECK(errors_only(paramSteps1.findings).empty());
    CHECK(has_finding(paramSteps1.findings, Severity::Note, "scenario-after-steps-unverified"));
    CHECK(same_time_warnings(paramSteps1.findings).empty());

    // 5. Timing after `wait_until` is preserved identically to `after_ms: 0`:
    //    (a) `wait_until` -> `expect` -> `after_steps: 0` `set` emits `scenario-same-time-order` (without known ms).
    const std::string waitExpectMs0 =
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 0 }\n"
                "  - after_ms: 0\n"
                "    set: { Body.level: 1 }\n";
    const std::string waitExpectSteps0 =
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 100\n"
                "  - expect: { Body.level: 0 }\n"
                "  - after_steps: 0\n"
                "    set: { Body.level: 1 }\n";
    const ScenarioRead refWaitExpect = check_scenario_standalone(waitExpectMs0);
    const ScenarioRead gotWaitExpect = check_scenario_standalone(waitExpectSteps0);
    CHECK(gotWaitExpect.scenario.has_value());
    CHECK(errors_only(gotWaitExpect.findings).empty());
    CHECK(has_finding(gotWaitExpect.findings, Severity::Note, "scenario-after-steps-unverified"));
    check_text(lines(same_time_warnings(gotWaitExpect.findings)), lines(same_time_warnings(refWaitExpect.findings)));
    CHECK(!has_finding(gotWaitExpect.findings, Severity::Warning, "scenario-same-time-order", "(0 ms)"));

    //    (b) `wait_until` -> `after_steps: 0` (and `after_steps: 1`) -> `at_ms` MUST still reject `at_ms after a step that waits`.
    const ScenarioRead refWaitAt = check_scenario_standalone(
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 100\n"
                "  - after_ms: 0\n"
                "    set: { Body.level: 1 }\n"
                "  - at_ms: 500\n"
                "    set: { Body.level: 2 }\n");
    const ScenarioRead gotWaitSteps0At = check_scenario_standalone(
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 100\n"
                "  - after_steps: 0\n"
                "    set: { Body.level: 1 }\n"
                "  - at_ms: 500\n"
                "    set: { Body.level: 2 }\n");
    const ScenarioRead gotWaitSteps1At = check_scenario_standalone(
        kHead + "  - wait_until: { Body.pulse: true }\n"
                "    timeout_ms: 100\n"
                "  - after_steps: 1\n"
                "    set: { Body.level: 1 }\n"
                "  - at_ms: 500\n"
                "    set: { Body.level: 2 }\n");
    CHECK(!gotWaitSteps0At.scenario.has_value());
    CHECK(!gotWaitSteps1At.scenario.has_value());
    check_text(errors_only(gotWaitSteps0At.findings), errors_only(refWaitAt.findings));
    check_text(errors_only(gotWaitSteps1At.findings), errors_only(refWaitAt.findings));
    CHECK(has_finding(gotWaitSteps0At.findings, Severity::Error, "scenario-time", "at_ms after a step that waits"));

    // 6. Adjacent paths sharing timeline state:
    //    (a) `after_steps: 1` -> `expect` -> `after_steps: 0` `set` emits `scenario-same-time-order` matching `after_ms: 0`.
    const ScenarioRead refAfterStep1Then0 = check_scenario_standalone(
        kHead + "  - after_steps: 1\n"
                "    set: { Body.level: 0 }\n"
                "  - expect: { Body.level: 1 }\n"
                "  - after_ms: 0\n"
                "    set: { Body.level: 1 }\n");
    const ScenarioRead gotAfterStep1Then0 = check_scenario_standalone(
        kHead + "  - after_steps: 1\n"
                "    set: { Body.level: 0 }\n"
                "  - expect: { Body.level: 1 }\n"
                "  - after_steps: 0\n"
                "    set: { Body.level: 1 }\n");
    CHECK(gotAfterStep1Then0.scenario.has_value());
    check_text(lines(same_time_warnings(gotAfterStep1Then0.findings)),
               lines(same_time_warnings(refAfterStep1Then0.findings)));
    CHECK_EQ(same_time_warnings(gotAfterStep1Then0.findings).size(), std::size_t{1});

    //    (b) `at_ms: 10` -> `after_steps: 0` preserves known `end_ms` for `end_ms` and subsequent `at_ms`.
    const ScenarioRead refEndMs = check_scenario_standalone(
        "vehicle_sil_scenario: 2\n"
        "end_ms: 5\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    set: { Body.level: 1 }\n"
        "  - after_ms: 0\n"
        "    set: { Body.level: 2 }\n");
    const ScenarioRead gotEndMs = check_scenario_standalone(
        "vehicle_sil_scenario: 2\n"
        "end_ms: 5\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    set: { Body.level: 1 }\n"
        "  - after_steps: 0\n"
        "    set: { Body.level: 2 }\n");
    CHECK(!gotEndMs.scenario.has_value());
    check_text(errors_only(gotEndMs.findings), errors_only(refEndMs.findings));
    CHECK(has_finding(gotEndMs.findings, Severity::Error, "scenario-time", "the end of the last step (10 ms)"));

    const ScenarioRead gotBackAt = check_scenario_standalone(
        kHead + "  - at_ms: 10\n"
                "    set: { Body.level: 1 }\n"
                "  - after_steps: 0\n"
                "    set: { Body.level: 2 }\n"
                "  - at_ms: 5\n"
                "    set: { Body.level: 3 }\n");
    CHECK(!gotBackAt.scenario.has_value());
    CHECK(has_finding(gotBackAt.findings, Severity::Error, "scenario-time", "before the end of the step before it (10 ms)"));
}
