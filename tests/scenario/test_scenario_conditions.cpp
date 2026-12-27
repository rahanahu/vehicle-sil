// SPDX-License-Identifier: MIT
//
// Variable-to-variable comparisons, holds() numeric/non-finite semantics, multi-rate
// batch latching, during boundaries, condition diagnostics, and unified condition parser.
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <map>
#include <memory>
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

TEST_CASE(scenario_variable_to_variable_comparisons_syntax_and_static_checks)
{
    // All 7 operators, shorthand equality, mixed constant + variable comparisons, tolerance parameter,
    // expect (at-point, within_ms, hold_for_ms, beside ramp/wave), wait_until, and reordered enum items.
    ScenarioCatalog cat = catalog();
    for (auto& v : cat[1].variables)
    {
        if (v.name == "mode")
        {
            v.items = {{"auto", 2}, {"off", 0}, {"on", 1}}; // same (name, value) pairs in another order
        }
    }
    const Scenario s = read(
        "vehicle_sil_scenario: 2\n"
        "params: { tol: 2.5 }\n"
        "steps:\n"
        "  - expect: { Body.level: { variable: Door.level }, Door.mode: { eq: { variable: Body.mode }, ne: { variable: Body.mode } } }\n"
        "  - expect: { Body.level: { ge: { variable: Door.ratio }, le: 100 } }\n"
        "    hold_for_ms: 20\n"
        "  - expect: { Body.ratio: { gt: { variable: Door.level }, lt: { variable: Door.body.speed } } }\n"
        "    within_ms: 30\n"
        "  - expect: { Body.body.speed: { near: { variable: Door.level }, tolerance: \"${tol}\" } }\n"
        "  - wait_until: { Body.lamp: { ne: { variable: Door.pulse } } }\n"
        "    timeout_ms: 50\n"
        "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 20 } }\n"
        "    expect: { Body.level: { ge: { variable: Door.level } } }\n"
        "  - wave: { Body.level: { pulse: { value: 5, width_ms: 20 } } }\n"
        "    expect: { Body.level: { near: { variable: Door.level }, tolerance: 10 } }\n",
        cat);
    CHECK_EQ(s.steps.size(), std::size_t{7});
    std::string texts;
    for (const auto& step : s.steps)
    {
        texts += step.text + "\n";
    }
    check_text(texts,
               "expect Body.level eq Door.level; Door.mode eq Body.mode, ne Body.mode\n"
               "expect Body.level ge Door.ratio, le 100 (for 20 ms)\n"
               "expect Body.ratio gt Door.level, lt Door.body.speed (within 30 ms)\n"
               "expect Body.body.speed near Door.level (tolerance 2.5)\n"
               "wait_until Body.lamp ne Door.pulse (timeout 50 ms)\n"
               "ramp Body.level from 0 to 10 over 20 ms, expecting Body.level ge Door.level\n"
               "wave Body.level pulse 5 width 20 ms, expecting Body.level near Door.level (tolerance 10)\n");

    const auto errs = [](const std::string& body, const ScenarioCatalog& c = catalog(), const ScenarioContext& ctx = {}) {
        return lines(read_scenario(body, c, ctx).findings);
    };

    // Bare dotted identifier guidance across Integer, Real, Bool, and Enum.
    check_text(errs(kHead + "  - expect: { Body.level: Door.level }\n"),
               "E 3 scenario-value: the value of Body.level (integer) must be a whole number, not 'Door.level'; to compare with "
               "another variable, write { variable: Door.level }\n");
    check_text(errs(kHead + "  - expect: { Body.ratio: Door.ratio }\n"),
               "E 3 scenario-value: the value of Body.ratio (real) must be a number, not 'Door.ratio'; to compare with another "
               "variable, write { variable: Door.ratio }\n");
    check_text(errs(kHead + "  - expect: { Body.lamp: Door.lamp }\n"),
               "E 3 scenario-value: the value of Body.lamp (bool) must be true or false, not 'Door.lamp'; to compare with another "
               "variable, write { variable: Door.lamp }\n");
    check_text(errs(kHead + "  - expect: { Body.mode: Door.mode }\n"),
               "E 3 scenario-value: the value of Body.mode (enum) must be one of its items, by name or by value, not 'Door.mode': the "
               "items are off (0), on (1), auto (2); to compare with another variable, write { variable: Door.mode }\n");

    // Mixing variable and tolerance, mixing variable and operator, and condition key typo suggestion.
    check_text(errs(kHead + "  - expect: { Body.level: { variable: Door.level, tolerance: 5 } }\n"),
               "E 3 value: Body.level: variable and tolerance cannot be combined directly: write { near: { variable: Door.level }, "
               "tolerance: 5 }\n");
    check_text(errs(kHead + "  - expect: { Body.level: { near: { variable: Door.level, tolerance: 5 }, tolerance: 5 } }\n"),
               "E 3 unknown-key: Body.level: near: tolerance goes beside near, not inside { variable: ... }: write { near: { variable: "
               "Door.level }, tolerance: 5 }\n");
    CHECK(errs(kHead + "  - expect: { Body.level: { eq: 5, variable: Door.level } }\n")
              .find("variable cannot be combined with eq") != std::string::npos);
    CHECK(errs(kHead + "  - expect: { Body.level: { variabl: Door.level } }\n")
              .find("did you mean 'variable'?") != std::string::npos);

    // Parameters inside variable: are forbidden and never mark parameters as used or missing.
    {
        ScenarioContext ctx;
        ctx.params = {ParamValue{"rhs", "Door.level", false, ParamSource::CommandLine, 0, true}};
        const ScenarioRead r = read_scenario(kHead + "  - expect: { Body.level: { variable: \"${rhs}\" } }\n", catalog(), ctx);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("E 3 scenario-param: '${rhs}': a parameter (${...}) stands for a value, not for a variable's name") !=
              std::string::npos);
        CHECK(r.params.empty()); // CLI --param rhs is never recorded as a used parameter!

        const ScenarioRead scan =
            read_scenario(kHead + "  - expect: { Body.level: { near: { variable: \"${rhs}\" }, tolerance: \"${tol}\" } }\n", catalog());
        CHECK(std::find(scan.missing_params.begin(), scan.missing_params.end(), "rhs") == scan.missing_params.end());
        CHECK(std::find(scan.missing_params.begin(), scan.missing_params.end(), "tol") != scan.missing_params.end());
    }

    // Self-comparison and type/enum mismatches.
    check_text(errs(kHead + "  - expect: { Body.level: { variable: Body.level } }\n"),
               "E 3 scenario-value: the value of Body.level (integer) compares Body.level with itself: name another variable, or write "
               "a constant value\n");
    CHECK(errs(kHead + "  - expect: { Body.lamp: { eq: { variable: Door.level } } }\n")
              .find("a bool variable can be compared only with another bool variable") != std::string::npos);
    CHECK(errs(kHead + "  - expect: { Body.level: { eq: { variable: Door.mode } } }\n")
              .find("an integer or real variable can be compared only with another integer or real variable") != std::string::npos);
    CHECK(errs(kHead + "  - expect: { Body.lamp: { ge: { variable: Door.lamp } } }\n")
              .find("ge compares numbers, and Body.lamp is a bool: use eq or ne") != std::string::npos);

    ScenarioCatalog badEnum = catalog();
    for (auto& v : badEnum[1].variables)
    {
        if (v.name == "mode")
        {
            v.items = {{"off", 0}, {"on", 10}, {"auto", 2}};
        }
    }
    const std::string enumErr = errs(kHead + "  - expect: { Body.mode: { eq: { variable: Door.mode } } }\n", badEnum);
    CHECK(enumErr.find("their enum items do not match") != std::string::npos);
    CHECK(enumErr.find("variables.<name>.map") != std::string::npos);
}

TEST_CASE(scenario_variable_comparisons_absent_skip_vs_runtime_mismatch)
{
    // 1. Static absent: true and not_in_variant on RHS skip the step (or only expect beside ramp/wave)
    // without false "nothing to compare with" / "tolerance goes with near" errors or duplicate variable names.
    ScenarioCatalog cat = catalog();
    cat[1].absent.push_back("missing");
    CatalogParticipant opt;
    opt.name = "Opt";
    opt.not_in_variant = true;
    cat.push_back(opt);

    ScenarioContext ctx;
    ctx.variant = "small";
    const ScenarioRead r = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - set: { Body.level: 10 }\n"
        "  - expect: { Body.level: { near: { variable: Door.missing }, tolerance: 5 } }\n"
        "  - wait_until: { Body.level: { variable: Opt.speed } }\n"
        "    timeout_ms: 50\n"
        "  - ramp: { Body.level: { from: 10, to: 20, over_ms: 20 } }\n"
        "    expect: { Body.level: { near: { variable: Door.missing }, tolerance: 5 } }\n"
        "  - expect: { Body.level: 20 }\n",
        cat, ctx);
    if (!r.scenario)
    {
        throw unit::Failure("unexpected errors:\n" + lines(r.findings));
    }
    CHECK_EQ(r.skipped, std::size_t{2});
    CHECK_EQ(r.unchecked_expects, std::size_t{1});
    check_text(r.scenario->steps[1].text, "expect Body.level near Door.missing (tolerance 5)");
    check_text(r.scenario->steps[2].text, "wait_until Body.level eq Opt.speed (timeout 50 ms)");
    check_text(r.scenario->steps[3].text,
               "ramp Body.level from 10 to 20 over 20 ms, expect not checked: Body.level near Door.missing (tolerance 5)");
    CHECK(!r.scenario->steps[1].skipped.empty());
    CHECK(!r.scenario->steps[2].skipped.empty());
    CHECK(r.scenario->steps[3].skipped.empty() && !r.scenario->steps[3].expect_skipped.empty());
    // Door is never read when its only use was in skipped/unchecked conditions.
    const std::vector<bool> readFlags = participants_read(*r.scenario);
    for (std::size_t i = 0; i < r.scenario->participants.size(); ++i)
    {
        if (r.scenario->participants[i].name == "Door")
        {
            CHECK(!readFlags[i]);
        }
    }

    // 2. When both LHS and RHS are absent, step.text does not duplicate the absent variable names.
    cat[0].absent.push_back("gone");
    const ScenarioRead bothAbsent = read_scenario(
        kHead + "  - set: { Body.level: 1 }\n  - expect: { Body.gone: { variable: Door.missing }, Body.level: { variable: Door.missing } }\n",
        cat, ctx);
    CHECK(bothAbsent.scenario.has_value());
    check_text(bothAbsent.scenario->steps[1].text, "expect Body.gone; Body.level eq Door.missing");

    // 3. Runtime disconnected RHS participant and runtime schema/enum mismatch fail immediately (never skipped).
    const Scenario sNum = read(kHead + "  - expect: { Body.level: { variable: Door.level } }\n");
    {
        World world;
        TimelineRecord record(sNum);
        ScenarioEngine engine(sNum, 10ms, world, {}, &record);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = true;
        peers[0].schema = model_variables();
        peers[1].connected = false; // Door disconnected at runtime
        engine.begin(peers);
        CHECK(engine.tick(at(0ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].message.find("participant 'Door' has no control link") != std::string::npos);
        CHECK_EQ(record.failures()[0].value().conditions.size(), std::size_t{1});
        CHECK_EQ(record.failures()[0].value().conditions[0].compared.size(), std::size_t{1});
    }
    const Scenario sEnum = read(kHead + "  - expect: { Body.mode: { eq: { variable: Door.mode } } }\n");
    {
        World world;
        ScenarioEngine engine(sEnum, 10ms, world);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = true;
        peers[0].schema = model_variables();
        peers[1].connected = true;
        peers[1].schema = model_variables();
        for (auto& v : peers[1].schema)
        {
            if (v.name == "mode")
            {
                v.items = {{"off", 0}, {"on", 99}, {"auto", 2}}; // runtime enum item drift!
            }
        }
        engine.begin(peers);
        CHECK(engine.tick(at(0ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("does not offer the variable 'mode' as --describe said it would") != std::string::npos);
    }
}

TEST_CASE(scenario_holds_exact_numeric_and_non_finite_semantics)
{
    using control::Value;
    constexpr std::int64_t kTwo53 = (std::int64_t{1} << 53);
    constexpr std::int64_t kTwo53Plus1 = kTwo53 + 1;
    constexpr std::int64_t kTwo62Plus1 = (std::int64_t{1} << 62) + 1;
    const double dTwo53 = static_cast<double>(kTwo53);         // exact 9007199254740992.0
    const double dTwo62 = std::ldexp(1.0, 62);                 // exact 4611686018427387904.0
    const double dTwo63 = std::ldexp(1.0, 63);                 // exact 9223372036854775808.0 (> INT64_MAX)
    const double dNegTwo63 = -std::ldexp(1.0, 63);             // exact INT64_MIN

    // 1. int64_t vs int64_t above 2^53 and at 64-bit signed extremes.
    CHECK(!holds(Compare::Eq, Value{kTwo53Plus1}, Value{kTwo53}));
    CHECK(holds(Compare::Ne, Value{kTwo53Plus1}, Value{kTwo53}));
    CHECK(holds(Compare::Gt, Value{kTwo53Plus1}, Value{kTwo53}));
    CHECK(!holds(Compare::Le, Value{kTwo53Plus1}, Value{kTwo53}));
    CHECK(holds(Compare::Near, Value{kTwo62Plus1}, Value{std::int64_t{1} << 62}, 1.0));
    CHECK(!holds(Compare::Near, Value{kTwo62Plus1}, Value{std::int64_t{1} << 62}, 0.5));
    CHECK(!holds(Compare::Near, Value{std::numeric_limits<std::int64_t>::min()},
                 Value{std::numeric_limits<std::int64_t>::max()}, std::ldexp(1.0, 63)));
    CHECK(holds(Compare::Near, Value{std::numeric_limits<std::int64_t>::min()},
                Value{std::numeric_limits<std::int64_t>::max()}, std::ldexp(1.0, 64)));

    // 2. int64_t vs double above 2^53 (2^53 + 1 != double(2^53) in both directions across all 7 ops).
    CHECK(!holds(Compare::Eq, Value{kTwo53Plus1}, Value{dTwo53}));
    CHECK(!holds(Compare::Eq, Value{dTwo53}, Value{kTwo53Plus1}));
    CHECK(holds(Compare::Ne, Value{kTwo53Plus1}, Value{dTwo53}));
    CHECK(holds(Compare::Gt, Value{kTwo53Plus1}, Value{dTwo53}));
    CHECK(holds(Compare::Ge, Value{kTwo53Plus1}, Value{dTwo53}));
    CHECK(!holds(Compare::Lt, Value{kTwo53Plus1}, Value{dTwo53}));
    CHECK(!holds(Compare::Le, Value{kTwo53Plus1}, Value{dTwo53}));
    CHECK(holds(Compare::Lt, Value{dTwo53}, Value{kTwo53Plus1}));
    CHECK(holds(Compare::Near, Value{kTwo62Plus1}, Value{dTwo62}, 1.0));
    CHECK(!holds(Compare::Near, Value{kTwo62Plus1}, Value{dTwo62}, 0.9999999999999999));

    // 3. Boundary at 2^63 and -2^63, and Sterbenz sub-ULP fractional boundary.
    CHECK(holds(Compare::Lt, Value{std::numeric_limits<std::int64_t>::max()}, Value{dTwo63}));
    CHECK(!holds(Compare::Eq, Value{std::numeric_limits<std::int64_t>::max()}, Value{dTwo63}));
    CHECK(holds(Compare::Near, Value{std::numeric_limits<std::int64_t>::max()}, Value{dTwo63}, 1.0));
    CHECK(!holds(Compare::Near, Value{std::numeric_limits<std::int64_t>::max()}, Value{dTwo63}, 0.5));
    CHECK(holds(Compare::Eq, Value{std::numeric_limits<std::int64_t>::min()}, Value{dNegTwo63}));

    // i = 1, d = 2^-54: true |1 - 2^-54| = 1 - 2^-54. With tol = 1 - 2^-53, true tol < |i - d|,
    // even though (2^-54) + (1 - 2^-53) rounds to 1.0 in IEEE-754 double! Sterbenz must reject!
    const double dSmall = std::ldexp(1.0, -54);
    const double tolTight = 1.0 - std::ldexp(1.0, -53);
    CHECK(!holds(Compare::Near, Value{std::int64_t{1}}, Value{dSmall}, tolTight));
    CHECK(holds(Compare::Near, Value{std::int64_t{1}}, Value{std::ldexp(1.0, -53)}, tolTight));
    // Negative fractional d = -1e-20 vs i = 0: std::modf keeps |fpart| = 1e-20 (d - floor(d) would round to 1.0).
    CHECK(holds(Compare::Near, Value{std::int64_t{0}}, Value{-1e-20}, 1e-19));
    CHECK(!holds(Compare::Near, Value{std::int64_t{0}}, Value{-1e-20}, 1e-21));

    // 4. Non-finite values (NaN, +Inf, -Inf) evaluate to false for ALL operators including Ne.
    const double nan = std::numeric_limits<double>::quiet_NaN();
    const double inf = std::numeric_limits<double>::infinity();
    for (const Compare op : {Compare::Eq, Compare::Ne, Compare::Ge, Compare::Le, Compare::Gt, Compare::Lt, Compare::Near})
    {
        for (const double bad : {nan, inf, -inf})
        {
            CHECK(!holds(op, Value{bad}, Value{0.0}, 10.0));
            CHECK(!holds(op, Value{0.0}, Value{bad}, 10.0));
            CHECK(!holds(op, Value{bad}, Value{std::int64_t{0}}, 10.0));
            CHECK(!holds(op, Value{std::int64_t{0}}, Value{bad}, 10.0));
            CHECK(!holds(op, Value{bad}, Value{bad}, 10.0));
        }
    }

    // 5. In ScenarioEngine: missing RHS sample or NaN on RHS makes even `ne` fail under as_sent,
    //    and reports Incomplete (scenario-missing-sample) under default every_step!
    const Scenario sNe = read(kHead + "  - expect: { Body.ratio: { ne: { variable: Door.ratio } } }\n");
    const Scenario sNeAsSent = read("vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n"
                                    "  - expect: { Body.ratio: { ne: { variable: Door.ratio } } }\n");
    {
        // Under as_sent: Door has not sent a sample yet -> `ne` must fail (not pass!).
        World world;
        ScenarioEngine engine(sNeAsSent, 10ms, world);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = peers[1].connected = true;
        peers[0].schema = peers[1].schema = model_variables();
        engine.begin(peers);
        auto bodySnap = std::make_shared<control::Snapshot>();
        bodySnap->time = at(0ms);
        bodySnap->sequence = 1;
        bodySnap->values = {Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{false}, Value{0.25},
                            Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{false},           Value{0.0}};
        engine.sample(0, bodySnap);
        CHECK(!engine.tick(at(0ms))); // waits for samples of 0 ms until next controller tick
        CHECK(engine.tick(at(10ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("Door.ratio had no value yet") != std::string::npos);
    }
    {
        // Under every_step: missing Door(0ms) sample is Incomplete (scenario-missing-sample), never Passed.
        World world;
        ScenarioEngine engine(sNe, 10ms, world);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = peers[1].connected = true;
        peers[0].schema = peers[1].schema = model_variables();
        engine.begin(peers);
        auto bodySnap = std::make_shared<control::Snapshot>();
        bodySnap->time = at(0ms);
        bodySnap->sequence = 1;
        bodySnap->values = {Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{false}, Value{0.25},
                            Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{false},           Value{0.0}};
        engine.sample(0, bodySnap);
        CHECK(!engine.tick(at(0ms)));
        CHECK(engine.tick(at(10ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(run.code == "scenario-missing-sample");
        CHECK(run.steps[0].status == StepStatus::Unfinished);
        CHECK(run.steps[0].code == "scenario-missing-sample");
    }
    {
        // Door sends NaN -> `ne` must fail and report NaN!
        World world;
        TimelineRecord record(sNe);
        ScenarioEngine engine(sNe, 10ms, world, {}, &record);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = peers[1].connected = true;
        peers[0].schema = peers[1].schema = model_variables();
        engine.begin(peers);
        auto snap0 = std::make_shared<control::Snapshot>();
        snap0->time = at(0ms);
        snap0->sequence = 1;
        snap0->values = {Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{false}, Value{0.25},
                         Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{false},           Value{0.0}};
        auto snap1 = std::make_shared<control::Snapshot>(*snap0);
        snap1->values[4] = Value{nan};
        engine.sample(0, snap0);
        engine.sample(1, snap1);
        CHECK(engine.tick(at(10ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].message.find("while Door.ratio was nan (its sample of 0 ms)") != std::string::npos);
        const auto& fc = record.failures()[0].value().conditions[0];
        CHECK(fc.value == std::optional<Value>(Value{0.25}));
        CHECK(fc.sample == std::optional<SimTime>(at(0ms)));
        CHECK(!fc.compared[0].value.has_value());
        CHECK(!fc.compared[0].sample.has_value());
    }
    {
        // Symmetric: Body (LHS) sends NaN while Door (RHS) sends finite 0.25 -> LHS value & sample are both nullopt.
        World world;
        TimelineRecord record(sNe);
        ScenarioEngine engine(sNe, 10ms, world, {}, &record);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = peers[1].connected = true;
        peers[0].schema = peers[1].schema = model_variables();
        engine.begin(peers);
        auto snap0 = std::make_shared<control::Snapshot>();
        snap0->time = at(0ms);
        snap0->sequence = 1;
        snap0->values = {Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{false}, Value{nan},
                         Value{std::int64_t{0}}, Value{std::int64_t{0}}, Value{false},           Value{0.0}};
        auto snap1 = std::make_shared<control::Snapshot>(*snap0);
        snap1->values[4] = Value{0.25};
        engine.sample(0, snap0);
        engine.sample(1, snap1);
        CHECK(engine.tick(at(10ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        const auto& fc = record.failures()[0].value().conditions[0];
        CHECK(!fc.value.has_value());
        CHECK(!fc.sample.has_value());
        CHECK(fc.compared[0].value == std::optional<Value>(Value{0.25}));
        CHECK(fc.compared[0].sample == std::optional<SimTime>(at(0ms)));
    }
}

TEST_CASE(scenario_variable_comparisons_multirate_batch_latch_and_driven_dither)
{
    // 1. Simultaneous sample batch-latch invariant: at t = 10 ms both Body and Door jump from 10 to 50.
    // During hold_for_ms, `Body.level eq Door.level` must hold at t = 10 ms regardless of whether Body or Door
    // is participant 0 in the catalog/scenario! (Evaluating watches per-sample instead of batch-latching all
    // samples at timestamp t = 10 ms would see 50 != 10 and fail!)
    for (const bool doorFirst : {false, true})
    {
        ScenarioCatalog cat;
        if (doorFirst)
        {
            cat.push_back(CatalogParticipant{"Door", "", 10ms, model_variables()});
            cat.push_back(CatalogParticipant{"Body", "", 10ms, model_variables()});
        }
        else
        {
            cat.push_back(CatalogParticipant{"Body", "", 10ms, model_variables()});
            cat.push_back(CatalogParticipant{"Door", "", 10ms, model_variables()});
        }
        const Scenario s = read(
            kHead + "  - expect: { Body.level: { variable: Door.level } }\n"
                    "    hold_for_ms: 20\n",
            cat);
        World world;
        ScenarioEngine engine(s, 10ms, world);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = peers[1].connected = true;
        peers[0].schema = peers[1].schema = model_variables();
        engine.begin(peers);
        const auto makeSnap = [](SimTime t, std::uint64_t seq, std::int64_t lvl) {
            auto snap = std::make_shared<control::Snapshot>();
            snap->time = t;
            snap->sequence = seq;
            snap->values = {control::Value{lvl},            control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                            control::Value{false},          control::Value{0.0},             control::Value{std::int64_t{0}},
                            control::Value{std::int64_t{0}}, control::Value{false},          control::Value{0.0}};
            return snap;
        };
        engine.sample(0, makeSnap(at(0ms), 1, 10));
        engine.sample(1, makeSnap(at(0ms), 1, 10));
        CHECK(!engine.tick(at(10ms)));
        engine.sample(0, makeSnap(at(10ms), 2, 50));
        engine.sample(1, makeSnap(at(10ms), 2, 50));
        engine.sample(0, makeSnap(at(20ms), 3, 50));
        engine.sample(1, makeSnap(at(20ms), 3, 50));
        CHECK(engine.tick(at(30ms)));
        CHECK(engine.run().status == ScenarioStatus::Passed);
    }

    // 2. Multi-rate (10 ms x 20 ms) and both participant declaration orders across all delivery policies.
    for (const bool swapOrder : {false, true})
    {
        ScenarioCatalog cat;
        if (swapOrder)
        {
            cat.push_back(CatalogParticipant{"Door", "", 20ms, model_variables()});
            cat.push_back(CatalogParticipant{"Body", "", 10ms, model_variables()});
        }
        else
        {
            cat.push_back(CatalogParticipant{"Body", "", 10ms, model_variables()});
            cat.push_back(CatalogParticipant{"Door", "", 20ms, model_variables()});
        }
        const Scenario s = read(
            kHead + "  - set: { Body.level: 20, Door.level: 20 }\n"
                    "  - wait_until: { Body.body.speed: { eq: { variable: Door.body.speed }, ge: 200 } }\n"
                    "    timeout_ms: 200\n"
                    "  - expect: { Body.body.speed: { near: { variable: Door.body.speed }, tolerance: 1 } }\n"
                    "    hold_for_ms: 40\n",
            cat);
        for (const auto& [pname, policy] : policies())
        {
            for (const bool rev : {false, true})
            {
                World world;
                world.ecus[1].step = 20ms;
                world.policy = policy;
                world.reverse = rev;
                const ScenarioRun run = world.run(s);
                if (run.status != ScenarioStatus::Passed)
                {
                    throw unit::Failure(pname + ": " + text_of(run));
                }
            }
        }
    }

    // 3. Scenario-driven Input + dither on RHS compares against the ECU's sampled value, never the scheduled written value.
    // Door has dither on Door.level and also overrides its own level in step 20 ms (`own_level = {20ms, 77}`):
    // scheduled written value for Door.level at 20 ms is 40 + dither (40), while ECU sampled value is 77!
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Door.level: { dither: { triangle: { amplitude: 4, period_ms: 40 } } }\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 77, Door.level: 40 }\n"
            "  - at_ms: 20\n"
            "    expect: { Body.level: { variable: Door.level } }\n");
        World world;
        world.ecus[1].own_level = {at(20ms), 77};
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Passed);

        // Conversely, expecting Body.level == 40 (the scheduled written value) via Door.level when Door sampled 77 fails!
        const Scenario sFail = read(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Door.level: { dither: { triangle: { amplitude: 4, period_ms: 40 } } }\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 40, Door.level: 40 }\n"
            "  - at_ms: 20\n"
            "    expect: { Body.level: { variable: Door.level } }\n");
        World worldFail;
        worldFail.ecus[1].own_level = {at(20ms), 77};
        const ScenarioRun runFail = worldFail.run(sFail);
        CHECK(runFail.status == ScenarioStatus::Failed);
        CHECK(runFail.steps[1].message.find("it was 40 (its sample of 20 ms) while Door.level was 77 (its sample of 20 ms)") !=
              std::string::npos);
    }
}

TEST_CASE(scenario_variable_comparisons_during_boundaries_mixed_and_unseen_rhs)
{
    // 1. Mixed constant + variable comparison in During ([20, 40]):
    // If Body.level > 50 at t = 20 ms BEFORE Door has sent any sample >= 20 ms, `le: 50` fails immediately at 20 ms!
    {
        ScenarioCatalog cat = catalog(10ms, 100ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "samples: as_sent\n"
            "steps:\n"
            "  - at_ms: 20\n"
            "    ramp: { Body.level: { from: 60, to: 70, over_ms: 20 } }\n"
            "    expect: { Body.level: { ge: { variable: Door.level }, le: 50 } }\n",
            cat);
        World world;
        world.ecus[1].step = 100ms;
        world.ecus[1].level = 10; // Door only has its t = 0 ms sample (< 20 ms)!
        TimelineRecord record(s);
        world.record = &record;
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional<SimTime>(at(20ms)));
        CHECK(run.steps[0].message.find("at 20 ms Body.level ge Door.level, le 50, but it was 60 (its sample of 20 ms)") !=
              std::string::npos);
        // Only the constant `le 50` failed (ge Door.level had no >= 20 ms RHS sample yet), so `compared` is empty.
        CHECK(record.failures()[0].value().conditions[0].compared.empty());
    }

    // 2. Symmetric `since = T` and `close(U)` when LHS arrives in [T, U] and RHS has only a stale (< T) sample:
    // Step fails at U naming Door.level once (even when referenced twice), preserving LHS actual value/sample and
    // recording `compared: [{ variable: Door.level, value: null, sample_ms: null }]`.
    {
        ScenarioCatalog cat = catalog(10ms, 100ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "samples: as_sent\n"
            "steps:\n"
            "  - at_ms: 20\n"
            "    ramp: { Body.level: { from: 10, to: 20, over_ms: 20 } }\n"
            "    expect: { Body.level: { ge: { variable: Door.level }, le: { variable: Door.level } } }\n",
            cat);
        World world;
        world.ecus[1].step = 100ms;
        world.ecus[1].level = 99; // stale t = 0 ms sample on Door (99) must NOT be used at t = 20..40 ms!
        TimelineRecord record(s);
        world.record = &record;
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional<SimTime>(at(40ms)));
        check_text(run.steps[0].message,
                   "not checked during the ramp (from 20 ms to 40 ms): no sample of Door.level in that time (its ECU sends one after "
                   "each of its steps; with samples: as_sent, every sample_period); make the ramp longer, or check in an expect step "
                   "with within_ms after it");
        const auto& failedConds = record.failures()[0].value().conditions;
        CHECK_EQ(failedConds.size(), std::size_t{1});
        // LHS Body.level WAS seen at 40 ms with value 20, while RHS Door.level was unseen in [20, 40]!
        CHECK(failedConds[0].value == std::optional<control::Value>(control::Value{std::int64_t{20}}));
        CHECK(failedConds[0].sample == std::optional<SimTime>(at(40ms)));
        CHECK_EQ(failedConds[0].compared.size(), std::size_t{1});
        CHECK(!failedConds[0].compared[0].value.has_value());
        CHECK(!failedConds[0].compared[0].sample.has_value());
    }

    struct ImmediatePort : ScenarioPort
    {
        std::uint64_t next = 0;
        std::map<std::uint64_t, control::OperationResult> ops;
        std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime time) override
        {
            const std::uint64_t seq = ++next;
            control::OperationResult r;
            r.seq = seq;
            r.request.writes = writes;
            r.request.at = time;
            for (const auto& w : writes)
            {
                if (std::none_of(r.targets.begin(), r.targets.end(), [&](const auto& t) { return t.peer == w.peer; }))
                {
                    const auto cnt = static_cast<std::uint32_t>(
                        std::count_if(writes.begin(), writes.end(), [&](const auto& x) { return x.peer == w.peer; }));
                    r.targets.push_back(control::TargetResult{w.peer, control::TargetStatus::Applied, time, false, "", cnt});
                }
            }
            ops[seq] = std::move(r);
            return seq;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t t) override { return ops.at(t); }
        std::optional<control::OperationResult> wait_done(std::uint64_t t) override { return ops.at(t); }
    };

    const auto makeRatioSnap = [](SimTime t, std::uint64_t seq, std::int64_t lvl, double ratio) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values = {control::Value{lvl},            control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                        control::Value{false},          control::Value{ratio},           control::Value{std::int64_t{0}},
                        control::Value{std::int64_t{0}}, control::Value{false},          control::Value{0.0}};
        return snap;
    };

    // 3. Non-finite (NaN / Inf) sample inside a multi-rate During ([20, 40]) window under samples: every_step:
    // Both LHS NaN before the slower RHS steps and RHS NaN before the slower LHS steps must fail immediately at 20 ms
    // instead of being overwritten by a later finite sample at 30 ms!
    const double nan = std::numeric_limits<double>::quiet_NaN();
    {
        // LHS (Body, 10 ms) emits NaN at 20 ms and recovers to 1.0 at 30 ms; RHS (Door, 30 ms) steps at 0 ms and 30 ms.
        ScenarioCatalog cat = catalog(10ms, 30ms);
        const Scenario s = read(
            kHead + "  - at_ms: 20\n"
                    "    ramp: { Body.level: { from: 10, to: 20, over_ms: 20 } }\n"
                    "    expect: { Body.ratio: { ne: { variable: Door.ratio } } }\n",
            cat);
        ImmediatePort port;
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = peers[1].connected = true;
        peers[0].schema = peers[1].schema = model_variables();
        engine.begin(peers);
        engine.sample(0, makeRatioSnap(at(0ms), 1, 0, 1.0));
        engine.sample(1, makeRatioSnap(at(0ms), 1, 0, 2.0));
        CHECK(!engine.tick(at(10ms)));
        engine.sample(0, makeRatioSnap(at(10ms), 2, 0, 1.0));
        CHECK(!engine.tick(at(20ms)));
        engine.sample(0, makeRatioSnap(at(20ms), 3, 10, nan));
        engine.sample(0, makeRatioSnap(at(30ms), 4, 15, 1.0));
        engine.sample(1, makeRatioSnap(at(30ms), 2, 0, 2.0));
        CHECK(engine.tick(at(40ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional<SimTime>(at(20ms)));
        CHECK(run.steps[0].message.find("at 20 ms Body.ratio ne Door.ratio, but it was nan (its sample of 20 ms)") !=
              std::string::npos);
        const auto& fc = record.failures()[0].value().conditions[0];
        CHECK(!fc.value.has_value());
        CHECK(!fc.sample.has_value());
        CHECK_EQ(fc.compared.size(), std::size_t{1});
        CHECK(!fc.compared[0].value.has_value());
        CHECK(!fc.compared[0].sample.has_value());
    }
    {
        // Symmetric: LHS (Body, 30 ms) has no >= 20 ms sample yet when RHS (Door, 10 ms) emits NaN at 20 ms and recovers at 30 ms.
        ScenarioCatalog cat = catalog(30ms, 10ms);
        const Scenario s = read(
            kHead + "  - at_ms: 20\n"
                    "    ramp: { Door.level: { from: 10, to: 20, over_ms: 20 } }\n"
                    "    expect: { Body.ratio: { ne: { variable: Door.ratio } } }\n",
            cat);
        ImmediatePort port;
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = peers[1].connected = true;
        peers[0].schema = peers[1].schema = model_variables();
        engine.begin(peers);
        const std::size_t bodyIdx = s.participants[0].name == "Body" ? 0 : 1;
        const std::size_t doorIdx = 1 - bodyIdx;
        engine.sample(bodyIdx, makeRatioSnap(at(0ms), 1, 0, 1.0));
        engine.sample(doorIdx, makeRatioSnap(at(0ms), 1, 0, 2.0));
        CHECK(!engine.tick(at(10ms)));
        engine.sample(doorIdx, makeRatioSnap(at(10ms), 2, 0, 2.0));
        CHECK(!engine.tick(at(20ms)));
        engine.sample(doorIdx, makeRatioSnap(at(20ms), 3, 10, nan));
        engine.sample(bodyIdx, makeRatioSnap(at(30ms), 2, 0, 1.0));
        engine.sample(doorIdx, makeRatioSnap(at(30ms), 4, 15, 2.0));
        CHECK(engine.tick(at(40ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional<SimTime>(at(20ms)));
        CHECK(run.steps[0].message.find("it had no sample from 20 ms yet while Door.ratio was nan (its sample of 20 ms)") !=
              std::string::npos);
        const auto& fc = record.failures()[0].value().conditions[0];
        CHECK(!fc.value.has_value());
        CHECK(!fc.sample.has_value());
        CHECK_EQ(fc.compared.size(), std::size_t{1});
        CHECK(!fc.compared[0].value.has_value());
        CHECK(!fc.compared[0].sample.has_value());
    }

    // 4. close(U) with two RHS variables on one condition: when LHS and Fast are both seen and passing in [20, 40]
    // while Slow has no sample in [20, 40], failed.conditions[].compared[] lists ONLY Slow (not Fast)!
    {
        ScenarioCatalog cat;
        cat.push_back(CatalogParticipant{"Body", "", 10ms, model_variables()});
        cat.push_back(CatalogParticipant{"Fast", "", 10ms, model_variables()});
        cat.push_back(CatalogParticipant{"Slow", "", 100ms, model_variables()});
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "samples: as_sent\n"
            "steps:\n"
            "  - at_ms: 20\n"
            "    ramp: { Body.level: { from: 20, to: 30, over_ms: 20 } }\n"
            "    expect: { Body.level: { ge: { variable: Fast.level }, le: { variable: Slow.level } } }\n",
            cat);
        ImmediatePort port;
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record);
        std::vector<EnginePeer> peers(3);
        for (auto& p : peers)
        {
            p.connected = true;
            p.schema = model_variables();
        }
        engine.begin(peers);
        engine.sample(0, makeRatioSnap(at(0ms), 1, 20, 0.0));
        engine.sample(1, makeRatioSnap(at(0ms), 1, 10, 0.0));
        engine.sample(2, makeRatioSnap(at(0ms), 1, 50, 0.0)); // Slow seen only at 0 ms (< 20 ms)
        CHECK(!engine.tick(at(10ms)));
        engine.sample(0, makeRatioSnap(at(10ms), 2, 20, 0.0));
        engine.sample(1, makeRatioSnap(at(10ms), 2, 10, 0.0));
        CHECK(!engine.tick(at(20ms)));
        engine.sample(0, makeRatioSnap(at(20ms), 3, 20, 0.0));
        engine.sample(1, makeRatioSnap(at(20ms), 3, 10, 0.0));
        CHECK(!engine.tick(at(30ms)));
        engine.sample(0, makeRatioSnap(at(30ms), 4, 25, 0.0));
        engine.sample(1, makeRatioSnap(at(30ms), 4, 10, 0.0));
        CHECK(!engine.tick(at(40ms)));
        engine.sample(0, makeRatioSnap(at(40ms), 5, 30, 0.0));
        engine.sample(1, makeRatioSnap(at(40ms), 5, 10, 0.0));
        CHECK(engine.tick(at(50ms)));
        const ScenarioRun run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional<SimTime>(at(40ms)));
        CHECK(run.steps[0].message.find("no sample of Slow.level in that time") != std::string::npos);
        CHECK(run.steps[0].message.find("Fast.level") == std::string::npos);
        const auto& fc = record.failures()[0].value().conditions[0];
        CHECK(fc.value == std::optional<control::Value>(control::Value{std::int64_t{30}}));
        CHECK(fc.sample == std::optional<SimTime>(at(40ms)));
        CHECK_EQ(fc.compared.size(), std::size_t{1});
        CHECK(s.variables[fc.compared[0].variable].text == "Slow.level");
        CHECK(!fc.compared[0].value.has_value());
        CHECK(!fc.compared[0].sample.has_value());
    }
}

TEST_CASE(scenario_warns_when_expect_precedes_write_at_same_virtual_time)
{
    const auto check = [](const std::string& body) {
        return read_scenario(kHead + body, catalog(), ScenarioContext{"s.yaml"});
    };
    const auto hasSameTimeWarning = [](const ScenarioRead& r) {
        return std::any_of(r.findings.begin(), r.findings.end(), [](const config::Finding& f) {
            return f.severity == config::Severity::Warning && f.code == "scenario-same-time-order";
        });
    };

    // expect before set at implicit 0 ms -> warning.
    {
        const ScenarioRead r = check("  - expect: { Body.level: 1 }\n"
                                     "  - set: { Body.level: 1 }\n");
        CHECK(hasSameTimeWarning(r));
        const std::string s = lines(r.findings);
        CHECK(s.find("W 4 scenario-same-time-order: 'Body.level' is written here at the same virtual time (0 ms) as an earlier expect (line 3)") !=
              std::string::npos);
    }

    // expect before set at explicit same at_ms -> warning.
    {
        const ScenarioRead r = check("  - at_ms: 50\n    expect: { Body.level: 2 }\n"
                                     "  - at_ms: 50\n    set: { Body.level: 2 }\n");
        CHECK(hasSameTimeWarning(r));
    }

    // expect RHS variable written later at same time -> warning.
    {
        const ScenarioRead r = check("  - at_ms: 20\n    expect: { Body.body.speed: { eq: { variable: Body.level } } }\n"
                                     "  - at_ms: 20\n    set: { Body.level: 10 }\n");
        CHECK(hasSameTimeWarning(r));
    }

    // Post-wait expect followed by after_ms: 0 set -> warning (without explicit ms).
    {
        const ScenarioRead r = check("  - wait_until: { Body.body.speed: { ge: 100 } }\n    timeout_ms: 100\n"
                                     "  - expect: { Body.level: 3 }\n"
                                     "  - set: { Body.level: 3 }\n");
        CHECK(hasSameTimeWarning(r));
    }

    // set before expect at same time -> NO warning.
    CHECK(!hasSameTimeWarning(check("  - at_ms: 20\n    set: { Body.level: 2 }\n"
                                    "  - at_ms: 20\n    expect: { Body.level: 2 }\n")));

    // Different variables at same time -> NO warning.
    CHECK(!hasSameTimeWarning(check("  - at_ms: 20\n    expect: { Body.body.speed: 0 }\n"
                                    "  - at_ms: 20\n    set: { Body.level: 2 }\n")));

    // Different virtual times -> NO warning.
    CHECK(!hasSameTimeWarning(check("  - at_ms: 20\n    expect: { Body.level: 0 }\n"
                                    "  - at_ms: 30\n    set: { Body.level: 2 }\n")));

    // ramp with expect beside it on the same variable -> NO self-warning.
    CHECK(!hasSameTimeWarning(check("  - set: { Body.level: 0 }\n"
                                    "  - at_ms: 10\n    ramp: { Body.level: { to: 10, over_ms: 20 } }\n"
                                    "    expect: { Body.level: { ge: 0 } }\n")));
}

TEST_CASE(scenario_multi_clause_failure_reports_failing_clause_lines)
{
    World world;
    const Scenario s = read(kHead +
                            "  - set: { Body.level: 5 }\n"
                            "  - at_ms: 20\n"
                            "    expect:\n"
                            "      Body.level: 5\n"
                            "      Body.body.speed: { ge: 999 }\n"
                            "      Door.lamp: true\n");
    const ScenarioRun run = world.run(s);
    CHECK(run.status == ScenarioStatus::Failed);
    CHECK_EQ(run.steps[1].line, std::size_t{4});
    CHECK_EQ(run.steps[1].failed_line, std::size_t{7});
    CHECK(run.steps[1].message.find("Body.body.speed ge 999 (line 7)") != std::string::npos);
    CHECK(run.steps[1].message.find("Door.lamp eq true (line 8)") != std::string::npos);
    CHECK(run.steps[1].message.find("Body.level") == std::string::npos);
}

TEST_CASE(scenario_unknown_variable_prefers_ranked_candidates_and_sorts_fallback)
{
    ScenarioCatalog cat;
    CatalogParticipant p;
    p.name = "ECU";
    p.step = 10ms;
    for (const char* name : {"zeta_flag", "engine.speed", "wheel.speed", "alpha_cmd", "beta_cmd", "gamma_cmd",
                             "delta_cmd", "epsilon_cmd", "theta_cmd", "iota_cmd", "kappa_cmd"})
    {
        control::VariableInfo info;
        info.name = name;
        info.type = control::ValueType::Integer;
        info.causality = control::Causality::Input;
        p.variables.push_back(std::move(info));
    }
    cat.push_back(std::move(p));

    // Leaf match (`speed` -> `engine.speed`, `wheel.speed`).
    {
        const ScenarioRead r = read_scenario(kHead + "  - expect: { ECU.speed: 0 }\n", cat);
        const std::string err = lines(r.findings);
        CHECK(err.find("did you mean one of 'ECU.engine.speed' or 'ECU.wheel.speed'?") != std::string::npos);
    }
    // Completely unrelated name on >8 variables -> sorted and capped fallback.
    {
        const ScenarioRead r = read_scenario(kHead + "  - expect: { ECU.nonexistent_xyz: 0 }\n", cat);
        const std::string err = lines(r.findings);
        CHECK(err.find("its variables include alpha_cmd, beta_cmd, delta_cmd, engine.speed, epsilon_cmd, gamma_cmd, iota_cmd, kappa_cmd (and 3 more)") !=
              std::string::npos);
    }
}

TEST_CASE(scenario_unified_condition_parser_precedence_and_templates)
{
    // 1. Unified condition-YAML parser across expect, wait_until, and ramp/wave beside-expect:
    //    parameter resolution, metadata discovery, variable-ref rejection of ${...}, and binding.
    {
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "params:\n"
            "  lo: 10\n"
            "  tol: 5\n"
            "  beside_hi: 80\n"
            "steps:\n"
            "  - set: { Body.level: 20, Door.level: 20 }\n"
            "  - at_ms: 10\n"
            "    expect:\n"
            "      Body.level: { ge: \"${lo}\", near: { variable: Door.level }, tolerance: \"${tol}\" }\n"
            "  - after_ms: 10\n"
            "    wait_until:\n"
            "      Body.level: { variable: Door.level }\n"
            "    timeout_ms: 50\n"
            "  - after_ms: 10\n"
            "    ramp: { Body.level: { from: 20, to: 30, over_ms: 20 } }\n"
            "    expect:\n"
            "      Body.level: { le: \"${beside_hi}\", ge: { variable: Door.level } }\n";
        const ScenarioInspection insp = inspect_scenario(text);
        CHECK(!insp.params_incomplete);
        CHECK((insp.param_names == std::vector<std::string>{"lo", "tol", "beside_hi"}));

        const Scenario s = read(text);
        CHECK_EQ(s.steps.size(), std::size_t{4});
        CHECK_EQ(s.steps[1].conditions[0].all.size(), std::size_t{2});
        CHECK(s.steps[1].conditions[0].all[1].op == Compare::Near);
        CHECK(s.steps[1].conditions[0].all[1].rhs_variable.has_value());
        CHECK_EQ(s.steps[1].conditions[0].all[1].tolerance, 5.0);
        CHECK(s.steps[2].conditions[0].all[0].rhs_variable.has_value());
        CHECK_EQ(s.steps[3].conditions[0].all.size(), std::size_t{2});
        CHECK(s.steps[3].conditions[0].all[1].rhs_variable.has_value());

        // ${param} inside { variable: ... } is forbidden in both shorthand and operator forms, and
        // is never discovered as a parameter reference by inspect_scenario().
        const std::string badVarRef =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - expect:\n"
            "      Body.level: { variable: \"${bad_short}\" }\n"
            "      Door.level: { ge: { variable: \"${bad_op}\" } }\n"
            "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 10 } }\n"
            "    expect:\n"
            "      Body.level: { near: { variable: \"${bad_beside}\" }, tolerance: 1 }\n";
        const ScenarioInspection badInsp = inspect_scenario(badVarRef);
        CHECK(badInsp.param_names.empty());
        const ScenarioRead badRead = read_scenario(badVarRef, catalog());
        CHECK(!badRead.scenario);
        const std::string err = lines(badRead.findings);
        CHECK(err.find("bad_short") != std::string::npos);
        CHECK(err.find("bad_op") != std::string::npos);
        CHECK(err.find("bad_beside") != std::string::npos);
    }

    // 2. Full 6-layer parameter precedence: scenario < config < variant < case < request < CLI.
    {
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "params:\n"
            "  p_scen: 1\n"
            "  p_cfg: 1\n"
            "  p_var: 1\n"
            "  p_case: 1\n"
            "  p_req: 1\n"
            "  p_cli: 1\n"
            "cases:\n"
            "  c1:\n"
            "    params:\n"
            "      p_case: 4\n"
            "      p_req: 4\n"
            "      p_cli: 4\n"
            "steps:\n"
            "  - set: { Body.level: \"${p_scen}\" }\n"
            "  - after_ms: 10\n    set: { Body.level: \"${p_cfg}\" }\n"
            "  - after_ms: 10\n    set: { Body.level: \"${p_var}\" }\n"
            "  - after_ms: 10\n    set: { Body.level: \"${p_case}\" }\n"
            "  - after_ms: 10\n    set: { Body.level: \"${p_req}\" }\n"
            "  - after_ms: 10\n    set: { Body.level: \"${p_cli}\" }\n";
        ScenarioContext ctx;
        ctx.case_name = "c1";
        ctx.params = {
            ParamValue{"p_cfg", "2", false, ParamSource::Configuration, 1, false},
            ParamValue{"p_var", "2", false, ParamSource::Configuration, 1, false},
            ParamValue{"p_case", "2", false, ParamSource::Configuration, 1, false},
            ParamValue{"p_req", "2", false, ParamSource::Configuration, 1, false},
            ParamValue{"p_cli", "2", false, ParamSource::Configuration, 1, false},
            ParamValue{"p_var", "3", false, ParamSource::Variant, 2, false},
            ParamValue{"p_case", "3", false, ParamSource::Variant, 2, false},
            ParamValue{"p_req", "3", false, ParamSource::Variant, 2, false},
            ParamValue{"p_cli", "3", false, ParamSource::Variant, 2, false},
            ParamValue{"p_req", "5", false, ParamSource::RequestFile, 3, false},
            ParamValue{"p_cli", "5", false, ParamSource::RequestFile, 3, false},
            ParamValue{"p_cli", "6", false, ParamSource::CommandLine, 0, true},
        };
        const ScenarioRead r = read_scenario(text, catalog(), ctx);
        CHECK(r.scenario.has_value());
        CHECK(r.findings.empty());
        const auto findParam = [&](const std::string& name) -> const ParamValue* {
            for (const ParamValue& pv : r.params)
            {
                if (pv.name == name)
                {
                    return &pv;
                }
            }
            return nullptr;
        };
        CHECK(findParam("p_scen") && findParam("p_scen")->text == "1" && findParam("p_scen")->source == ParamSource::Scenario);
        CHECK(findParam("p_cfg") && findParam("p_cfg")->text == "2" && findParam("p_cfg")->source == ParamSource::Configuration);
        CHECK(findParam("p_var") && findParam("p_var")->text == "3" && findParam("p_var")->source == ParamSource::Variant);
        CHECK(findParam("p_case") && findParam("p_case")->text == "4" && findParam("p_case")->source == ParamSource::Case);
        CHECK(findParam("p_req") && findParam("p_req")->text == "5" && findParam("p_req")->source == ParamSource::RequestFile);
        CHECK(findParam("p_cli") && findParam("p_cli")->text == "6" && findParam("p_cli")->source == ParamSource::CommandLine);
        for (std::size_t i = 0; i < 6; ++i)
        {
            CHECK_EQ(std::get<std::int64_t>(r.scenario->steps[i].writes[0].value), static_cast<std::int64_t>(i + 1));
        }
    }

    // 3. Same template called from multiple sites with forwarding (${fwd_only}) and defaults.
    {
        const std::string tplText =
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  lvl: { type: integer }\n"
            "  wait_ms: { type: integer, default: 10 }\n"
            "steps:\n"
            "  - after_ms: \"${wait_ms}\"\n"
            "    set: { Body.level: \"${lvl}\" }\n";
        const std::string scenText =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - name: first call\n"
            "    template: templates/step.yaml\n"
            "    params: { lvl: \"${fwd_only}\" }\n"
            "  - name: second call\n"
            "    template: templates/step.yaml\n"
            "    params: { lvl: 77, wait_ms: 25 }\n";
        ScenarioContext ctx;
        ctx.scenario_file = "scenarios/multi_call.yaml";
        ctx.params = {ParamValue{"fwd_only", "33", false, ParamSource::CommandLine, 0, true}};
        ctx.read_template = [&](const std::string& p, std::string& err) -> std::optional<std::string> {
            if (p == "templates/step.yaml")
            {
                return tplText;
            }
            err = "missing";
            return std::nullopt;
        };
        const ScenarioRead r = read_scenario(scenText, catalog(), ctx);
        CHECK(r.scenario.has_value());
        CHECK(r.findings.empty());
        CHECK_EQ(r.scenario->steps.size(), std::size_t{2});
        CHECK_EQ(std::get<std::int64_t>(r.scenario->steps[0].writes[0].value), 33);
        CHECK_EQ(r.scenario->steps[0].after_ms, 10);
        CHECK_EQ(r.scenario->steps[0].call_stack.size(), std::size_t{1});
        CHECK(r.scenario->steps[0].call_stack[0].name == "first call");
        CHECK_EQ(r.scenario->steps[0].call_stack[0].line, std::size_t{3});
        CHECK(r.scenario->steps[0].call_stack[0].params[1].source == ParamSource::TemplateDefault);
        CHECK_EQ(std::get<std::int64_t>(r.scenario->steps[1].writes[0].value), 77);
        CHECK_EQ(r.scenario->steps[1].after_ms, 25);
        CHECK_EQ(r.scenario->steps[1].call_stack.size(), std::size_t{1});
        CHECK(r.scenario->steps[1].call_stack[0].name == "second call");
        CHECK_EQ(r.scenario->steps[1].call_stack[0].line, std::size_t{6});
        CHECK(r.scenario->steps[1].call_stack[0].params[1].source == ParamSource::TemplateCall);
    }
}

TEST_CASE(scenario_cross_ecu_multi_rate_same_time_and_skipped_motion_durations)
{
    // 1. Cross-ECU multi-rate comparison (fast 10 ms ECU vs slow 50 ms ECU) during a ramp.
    {
        ScenarioCatalog cat = catalog();
        cat[1].step = 50ms; // Door runs at 50 ms, Body runs at 10 ms.
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 10, Door.level: 10 }\n"
            "  - at_ms: 10\n"
            "    ramp: { Body.level: { from: 10, to: 60, over_ms: 50 } }\n"
            "    expect:\n"
            "      Body.level: { near: { variable: Door.level }, tolerance: 5 }\n";
        const ScenarioRead r = read_scenario(text, cat);
        CHECK(r.scenario.has_value());
        World world;
        world.tick = 10ms;
        world.ecus[1].step = 50ms;
        const ScenarioRun run = world.run(*r.scenario);
        // During [10, 60] ms, Door.level has no fresh sample until 50 ms (its 50 ms step), where
        // Body.level is 50 and Door.level is 10 -> fails at exact 50 ms!
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[1].at == std::optional<SimTime>(SimTime{50ms}));
        CHECK(run.steps[1].message.find("at 50 ms") != std::string::npos);
        CHECK(run.steps[1].message.find("Door.level was 10 (its sample of 50 ms)") != std::string::npos);
    }

    // 2. Same-virtual-time step file order: set then expect passes; expect then set warns & reads old value.
    {
        World w1;
        const Scenario sOrder = read(kHead +
                                     "  - at_ms: 20\n    set: { Body.level: 42 }\n"
                                     "  - at_ms: 20\n    expect: { Body.level: 42 }\n");
        const ScenarioRun r1 = w1.run(sOrder);
        CHECK(r1.status == ScenarioStatus::Passed);
        CHECK(r1.steps[0].at == std::optional<SimTime>(SimTime{20ms}));
        CHECK(r1.steps[1].at == std::optional<SimTime>(SimTime{20ms}));

        const ScenarioRead warnRead = read_scenario(kHead +
                                                        "  - at_ms: 20\n    expect: { Body.level: 42 }\n"
                                                        "  - at_ms: 20\n    set: { Body.level: 42 }\n",
                                                    catalog());
        CHECK(warnRead.scenario.has_value());
        CHECK(std::any_of(warnRead.findings.begin(), warnRead.findings.end(),
                          [](const config::Finding& f) { return f.code == "scenario-same-time-order"; }));
    }

    // 3. Skipped ramp/wave durations (including CSV final-time) and beside-expect-only skips preserve after_ms.
    {
        ScenarioCatalog cat = catalog();
        cat[0].absent.push_back("ghost");

        ScenarioContext ctx;
        ctx.scenario_file = "scenarios/skips.yaml";
        ctx.read_file = [](const std::string& p, std::string& err) -> std::optional<std::string> {
            if (p == "traces/ghost.csv")
            {
                return "time_ms,val\n0,0\n150,5\n300,10\n";
            }
            err = "missing";
            return std::nullopt;
        };
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    ramp: { Body.ghost: { from: 0, to: 10, over_ms: 200 } }\n"
            "  - after_ms: 50\n"
            "    wave: { Body.ghost: { points: { file: traces/ghost.csv, value: val } } }\n"
            "  - after_ms: 50\n"
            "    ramp: { Body.level: { from: 0, to: 20, over_ms: 100 } }\n"
            "    expect: { Body.ghost: 10 }\n"
            "  - after_ms: 50\n"
            "    expect: { Body.level: 20 }\n";
        const ScenarioRead r = read_scenario(text, cat, ctx);
        CHECK(r.scenario.has_value());
        World world;
        world.tick = 10ms;
        const ScenarioRun run = world.run(*r.scenario);
        CHECK(run.status == ScenarioStatus::Passed);
        // Step 0 (skipped ramp 0..200) -> Step 1 starts at 250, skipped CSV wave (final time 300) ends at 550
        // -> Step 2 (present ramp 100 ms, absent beside-expect) runs 600..700 with unchecked expect
        // -> Step 3 runs at 750 ms!
        CHECK(run.steps[0].status == StepStatus::Skipped);
        CHECK(run.steps[0].end == std::optional<SimTime>(SimTime{200ms}));
        CHECK(run.steps[1].status == StepStatus::Skipped);
        CHECK(run.steps[1].start == std::optional<SimTime>(SimTime{250ms}));
        CHECK(run.steps[1].end == std::optional<SimTime>(SimTime{550ms}));
        CHECK(run.steps[2].status == StepStatus::Passed);
        CHECK(!run.steps[2].expect_skipped.empty());
        CHECK(run.steps[2].start == std::optional<SimTime>(SimTime{600ms}));
        CHECK(run.steps[2].end == std::optional<SimTime>(SimTime{700ms}));
        CHECK_EQ(run.unchecked_expects(), std::size_t{1});
        CHECK(run.steps[3].status == StepStatus::Passed);
        CHECK(run.steps[3].at == std::optional<SimTime>(SimTime{750ms}));
    }
}

TEST_CASE(scenario_peer_disconnected_guards_expect_wait_until_hold_and_recovery)
{
    const auto make_snapshot = [](SimTime t, std::uint64_t seq, std::int64_t level, bool lamp = false, double speed = 0.0) {
        auto s = std::make_shared<control::Snapshot>();
        s->time = t;
        s->sequence = seq;
        // Order of model_variables(): level, gain, mode, lamp, ratio, level_changed_at_ms, gain_at_0, pulse, body.speed
        s->values = {
            control::Value{level},
            control::Value{std::int64_t{0}},
            control::Value{std::int64_t{0}},
            control::Value{lamp},
            control::Value{0.0},
            control::Value{std::int64_t{-1}},
            control::Value{std::int64_t{-1}},
            control::Value{false},
            control::Value{speed},
        };
        return s;
    };

    const auto connected_peers = [](const Scenario& sc) {
        std::vector<EnginePeer> peers(sc.participants.size());
        for (auto& p : peers)
        {
            p.connected = true;
            p.schema = model_variables();
        }
        return peers;
    };

    const auto idx_of = [](const Scenario& sc, const std::string& name) -> std::size_t {
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            if (sc.participants[i].name == name)
            {
                return i;
            }
        }
        throw unit::Failure("missing participant " + name);
    };

    // 1. Point expect: stale matching value before disconnect must NOT falsely pass after t_disc;
    //    expect before t_disc passes; sample+disconnect at identical t=20ms is unavailable at 20ms.
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n    expect: { Body.level: 42 }\n"
                                 "  - at_ms: 20\n    expect: { Body.level: 42 }\n");
        World port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = idx_of(sc, "Body");

        eng.sample(body, make_snapshot(at(10ms), 1, 42));
        eng.sample(body, make_snapshot(at(20ms), 2, 42));
        eng.peer_disconnected(body, at(20ms)); // ties with 20ms sample -> unavailable from 20ms onward

        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms))); // evaluates t=10ms -> step 0 passes!
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.tick(at(30ms))); // evaluates t=20ms -> sample then disconnect -> step 1 fails!
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[1].status == StepStatus::Failed);
        CHECK(eng.run().steps[1].code == "scenario-failed");
        CHECK(eng.run().steps[1].at == std::optional<SimTime>(at(20ms)));
        CHECK(eng.run().steps[1].message.find("participant 'Body' disconnected at 20 ms") != std::string::npos);
        CHECK(eng.run().steps[1].failure.has_value());
        CHECK(!eng.run().steps[1].failure->conditions.at(0).actual.has_value());
    }

    // 2. wait_until: stale matching value before disconnect must NOT falsely pass; times out cleanly.
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 20\n"
                                 "    wait_until: { Body.level: 42 }\n"
                                 "    timeout_ms: 30\n");
        World port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = idx_of(sc, "Body");

        eng.sample(body, make_snapshot(at(0ms), 1, 42));
        eng.peer_disconnected(body, at(10ms));

        for (std::int64_t ms = 0; ms <= 50; ms += 10)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        CHECK(eng.tick(at(60ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-timeout");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(50ms)));
        CHECK(eng.run().steps[0].message.find("participant 'Body' disconnected at 10 ms") != std::string::npos);
    }

    // 3. Multi-peer wait_until + recovery (as_sent): Body reaches 42 then disconnects; Door matches later (no false pass);
    //    sample at t == t_disc does NOT recover; fresh sample at t > t_disc DOES recover and pass.
    {
        const Scenario sc = read("vehicle_sil_scenario: 2\n"
                                 "samples: as_sent\n"
                                 "steps:\n"
                                 "  - at_ms: 0\n"
                                 "    wait_until: { Body.level: 42, Door.lamp: true }\n"
                                 "    timeout_ms: 60\n");
        World port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = idx_of(sc, "Body");
        const std::size_t door = idx_of(sc, "Door");

        eng.sample(body, make_snapshot(at(10ms), 1, 42));
        eng.sample(door, make_snapshot(at(10ms), 1, 0, false));
        eng.peer_disconnected(body, at(20ms));
        eng.sample(door, make_snapshot(at(30ms), 2, 0, true)); // Door matches while Body is disconnected
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(!eng.tick(at(30ms)));
        CHECK(!eng.tick(at(40ms))); // must NOT have falsely passed at 30ms!
        CHECK(eng.run().steps[0].status == StepStatus::Running);

        // Stray sample with t == t_disc does not heal disconnect.
        eng.sample(body, make_snapshot(at(20ms), 2, 42));
        CHECK(!eng.tick(at(50ms)));
        CHECK(eng.run().steps[0].status == StepStatus::Running);

        // Fresh sample with t > t_disc (50ms > 20ms) recovers Body and passes wait_until at 50ms
        // once Door also has its 50ms step sample.
        eng.sample(door, make_snapshot(at(50ms), 3, 0, true));
        eng.sample(body, make_snapshot(at(50ms), 3, 42));
        CHECK(eng.tick(at(60ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(50ms)));
    }

    // 4. hold_for_ms: disconnecting mid-hold fails immediately at t_disc (even with zero further samples),
    //    disconnecting at exact hold end boundary (== until) also fails, while unrelated peer disconnect still passes.
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    expect: { Body.level: 42 }\n"
                                 "    hold_for_ms: 40\n");
        World port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = idx_of(sc, "Body");

        eng.sample(body, make_snapshot(at(10ms), 1, 42));
        eng.peer_disconnected(body, at(30ms));

        CHECK(!eng.tick(at(20ms)));
        CHECK(!eng.tick(at(30ms)));
        CHECK(eng.tick(at(40ms))); // t_disc = 30ms < 40ms breaks hold immediately
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(30ms)));
        CHECK(eng.run().steps[0].message.find("participant 'Body' disconnected at 30 ms") != std::string::npos);
    }
    {
        // Disconnect at exact hold end boundary (t_disc == until == 50ms): must fail at 50ms, not pass.
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    expect: { Body.level: 42 }\n"
                                 "    hold_for_ms: 40\n");
        World port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = idx_of(sc, "Body");

        eng.sample(body, make_snapshot(at(10ms), 1, 42));
        eng.peer_disconnected(body, at(50ms));

        for (std::int64_t ms = 10; ms <= 50; ms += 10)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        CHECK(eng.tick(at(60ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(50ms)));
    }
    {
        // Unrelated peer (Door) disconnecting during Body's hold does not fail Body's hold.
        const Scenario sc = read(kHead +
                                 "  - at_ms: 0\n    expect: { Door.level: 0 }\n"
                                 "  - at_ms: 10\n    expect: { Body.level: 42 }\n    hold_for_ms: 40\n");
        World port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = idx_of(sc, "Body");
        const std::size_t door = idx_of(sc, "Door");

        eng.sample(door, make_snapshot(at(0ms), 1, 0));
        eng.sample(body, make_snapshot(at(10ms), 1, 42));
        eng.sample(body, make_snapshot(at(20ms), 2, 42));
        eng.peer_disconnected(door, at(30ms));
        eng.sample(body, make_snapshot(at(30ms), 3, 42));
        eng.sample(body, make_snapshot(at(40ms), 4, 42));
        eng.sample(body, make_snapshot(at(50ms), 5, 42));

        for (std::int64_t ms = 0; ms <= 50; ms += 10)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        CHECK(eng.tick(at(60ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Passed);
    }

    // 5. Variable-to-variable comparison beside ramp + record_after_fail: RHS peer disconnects mid-ramp.
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 0\n"
                                 "    ramp: { Body.level: { from: 0, to: 40, over_ms: 40 } }\n"
                                 "    expect: { Body.level: { ge: { variable: Door.level } } }\n");
        const std::size_t body = idx_of(sc, "Body");
        const std::size_t door = idx_of(sc, "Door");

        // Drive writes via a minimal ScenarioPort that immediately marks every write Applied.
        struct AppliedPort final : ScenarioPort
        {
            std::uint64_t next = 0;
            std::map<std::uint64_t, control::OperationResult> ops;
            std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at_t) override
            {
                const auto id = ++next;
                control::OperationResult op;
                op.seq = id;
                op.request.writes = writes;
                op.request.at = at_t;
                for (const auto& w : writes)
                {
                    if (std::none_of(op.targets.begin(), op.targets.end(),
                                     [&](const auto& t) { return t.peer == w.peer; }))
                    {
                        const auto cnt = static_cast<std::uint32_t>(
                            std::count_if(writes.begin(), writes.end(), [&](const auto& x) { return x.peer == w.peer; }));
                        op.targets.push_back(
                            control::TargetResult{w.peer, control::TargetStatus::Applied, at_t, false, "", cnt});
                    }
                }
                ops[id] = std::move(op);
                return id;
            }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t ticket) override
            {
                const auto it = ops.find(ticket);
                return it == ops.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
            }
            std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
        } applied_port;

        TimelineRecord rec(sc);
        ScenarioEngine eng(sc, 10ms, applied_port, {}, &rec, std::nullopt, 20ms);
        eng.begin(connected_peers(sc));
        eng.sample(body, make_snapshot(at(0ms), 1, 0));
        eng.sample(door, make_snapshot(at(0ms), 1, 0));
        eng.sample(body, make_snapshot(at(10ms), 2, 10));
        eng.sample(door, make_snapshot(at(10ms), 2, 0));
        eng.peer_disconnected(door, at(20ms));
        eng.sample(body, make_snapshot(at(30ms), 3, 30));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(!eng.tick(at(30ms))); // fails at 20ms, enters FailingTail until 40ms
        CHECK(eng.in_failing_tail());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(20ms)));
        CHECK(eng.run().steps[0].message.find("participant 'Door' disconnected at 20 ms") != std::string::npos);
        CHECK(!eng.tick(at(40ms)));
        CHECK(eng.tick(at(50ms))); // past tail_end (40ms): finishes cleanly without crashing
        CHECK(eng.over());
    }
}
