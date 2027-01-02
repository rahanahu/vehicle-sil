// SPDX-License-Identifier: MIT
//
// Limited conditional `set` (`if:`): strict-<P read boundary, settle/arrival-order invariance,
// fail-closed missing/T=0/P=0/post-restart evidence, true/false write & ramp-base preservation,
// and mandatory explicit `check` rejection on `template` calls and all non-`set` actions.
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"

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
                             ScenarioCatalog cat = catalog(), ScenarioContext ctx = {})
{
    ctx.read_file = [&files](const std::string& path, std::string& problem) -> std::optional<std::string> {
        if (const auto it = files.find(path); it != files.end())
        {
            return it->second;
        }
        problem = "not found";
        return std::nullopt;
    };
    return read_scenario(text, cat, ctx);
}

} // namespace

TEST_CASE(scenario_if_rejects_template_calls_non_set_actions_and_static_time_zero)
{
    const std::map<std::string, std::string> files = {
        {"templates/guarded_set.yaml",
         "vehicle_sil_scenario_template: 2\n"
         "steps:\n"
         "  - after_ms: 20\n"
         "    if: { Body.level: { ge: 10 } }\n"
         "    set: { Body.level: 50 }\n"},
        {"templates/noop.yaml",
         "vehicle_sil_scenario_template: 2\n"
         "steps:\n"
         "  - set: { Body.level: 1 }\n"},
        {"templates/call_with_if.yaml",
         "vehicle_sil_scenario_template: 2\n"
         "steps:\n"
         "  - after_ms: 20\n"
         "    if: { Body.level: { ge: 10 } }\n"
         "    template: noop.yaml\n"},
    };

    // Owner binding rule: `if` on a `template` call step MUST be explicitly rejected (never silently ignored).
    {
        const ScenarioRead r = read_with_files(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 20\n"
            "    if: { Body.level: { ge: 10 } }\n"
            "    template: templates/noop.yaml\n",
            files);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("if cannot be used on a template call step") != std::string::npos);
    }

    // Nested `template` call with `if` inside a template MUST also be rejected.
    {
        const ScenarioRead r = read_with_files(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - template: templates/call_with_if.yaml\n",
            files);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("if cannot be used on a template call step") != std::string::npos);
    }

    // Individual `set` step INSIDE a template follows the exact same limited `if` rules and succeeds.
    {
        const ScenarioRead r = read_with_files(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 15 }\n"
            "  - template: templates/guarded_set.yaml\n",
            files);
        CHECK(r.scenario.has_value());
        CHECK(lines(r.findings).empty());
        CHECK(r.scenario->has_conditional_steps);
        CHECK_EQ(r.scenario->steps.size(), std::size_t{2});
        CHECK_EQ(r.scenario->steps[1].if_conditions.size(), std::size_t{1});
    }

    // All non-`set` actions reject `if:`.
    const std::vector<std::string> rejectedCases = {
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    ramp: { Body.level: { to: 10, over_ms: 20 } }\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    wave: { Body.level: { pulse: { value: 10, width_ms: 10 } } }\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    dither: { Body.level: none }\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    expect: { Body.level: 1 }\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    wait_until: { Body.level: 1 }\n    timeout_ms: 50\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    repeat: 2\n    steps:\n      - set: { Body.level: 2 }\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    parallel: { branches: [{ steps: [{ set: { Body.level: 2 } }] }] }\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    stop: Body\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n    start: Body\n",
        "  - at_ms: 20\n    if: { Body.level: 1 }\n",
    };
    for (const std::string& body : rejectedCases)
    {
        const ScenarioRead r = read_scenario("vehicle_sil_scenario: 2\nsteps:\n" + body, catalog());
        CHECK(!r.scenario.has_value());
        CHECK(!r.findings.empty());
    }

    // Static scenario time 0 is rejected by `check`, while dynamic scenario allows origin > 0.
    {
        const std::string atZero =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    if: { Body.level: { ge: 0 } }\n"
            "    set: { Body.level: 10 }\n";
        const ScenarioRead stat = read_scenario(atZero, catalog());
        CHECK(!stat.scenario.has_value());
        CHECK(lines(stat.findings).find("scenario-time:") != std::string::npos);

        ScenarioContext dynCtx;
        dynCtx.dynamic = true;
        const ScenarioRead dyn = read_scenario(atZero, catalog(), dynCtx);
        CHECK(dyn.scenario.has_value());
    }

    // participants_read() includes `if:` variables and does NOT assume a conditional `set` puts a base for later ramp.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 20\n"
            "    if: { Door.lamp: true }\n"
            "    set: { Body.level: 10 }\n"
            "  - after_ms: 20\n"
            "    ramp: { Body.level: { to: 50, over_ms: 20 } }\n",
            catalog());
        CHECK(r.scenario.has_value());
        const std::vector<bool> readFlags = participants_read(*r.scenario);
        CHECK_EQ(readFlags.size(), std::size_t{2});
        CHECK(readFlags[0]); // Body (from-less ramp might need sample if conditional set was false)
        CHECK(readFlags[1]); // Door (read by `if:`)
    }
}

TEST_CASE(scenario_if_strict_before_p_boundary_settle_invariance_and_multi_period)
{
    // Exact TL numerical example: tick = 5 ms, 0-origin 5 ms ECU, T = 20 ms -> window (15, 20], P = 15 ms -> reads 10 ms sample.
    // Body.level changes to 10 at t=0, to 50 at t=15 ms (applied at 15 ms!).
    // At t=10 ms, Body.level == 10; at t=15 ms, Body.level == 50.
    // Conditional set at T=20 ms checking `Body.level == 10` MUST see the 10 ms sample (true!), NOT 15 ms (50)!
    // Even when an unrelated `expect` at 15 ms forces settle(15 ms), the result MUST stay identical!
    const auto run_boundary_case = [](bool with_settle_at_15) {
        const std::string extraExpect =
            with_settle_at_15 ? "  - at_ms: 15\n    expect: { Body.level: 50 }\n" : "";
        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 10 }\n"
            "  - at_ms: 15\n"
            "    set: { Body.level: 50 }\n" +
            extraExpect +
            "  - at_ms: 20\n"
            "    if: { Body.level: 10 }\n"
            "    set: { Body.level: 99 }\n";
        const ScenarioCatalog cat = catalog(5ms, 5ms);
        const Scenario s = read(yaml, cat);
        World w;
        w.tick = 5ms;
        w.ecus[0].step = 5ms;
        w.ecus[1].step = 5ms;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        const std::size_t condIdx = with_settle_at_15 ? std::size_t{3} : std::size_t{2};
        CHECK(run.steps[condIdx].condition != nullptr);
        CHECK(run.steps[condIdx].condition->matched);
        CHECK(run.steps[condIdx].condition->evaluated_at == SimTime{15ms});
        CHECK_EQ(run.steps[condIdx].condition->samples.size(), std::size_t{1});
        CHECK(run.steps[condIdx].condition->samples[0].sample == SimTime{10ms});
        CHECK_EQ(run.steps[condIdx].condition->samples[0].generation, std::uint64_t{1});
        CHECK(applied(w, "Body.level").find("99@20") != std::string::npos);
        return applied(w, "Body.level");
    };
    const std::string withoutSettle = run_boundary_case(false);
    const std::string withSettle = run_boundary_case(true);
    CHECK(withoutSettle == withSettle);

    // Multi-period single evaluation: Body (5 ms) condition, Door (20 ms) write target at T = 15 ms.
    // Send window containing T=15 ms is (10, 15] (P=10 ms -> reads Body's 5 ms sample).
    // Target Door's due_at is 20 ms (window (15, 20]), where Body changes to 50 at 10 ms.
    // Condition MUST evaluate ONCE at P=10 ms (seeing Body.level=10 at 5 ms -> true), NOT re-evaluate at P=15 ms!
    {
        const ScenarioCatalog cat = catalog(5ms, 20ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 10 }\n"
            "  - at_ms: 10\n"
            "    set: { Body.level: 50 }\n"
            "  - at_ms: 15\n"
            "    if: { Body.level: 10 }\n"
            "    set: { Door.level: 77 }\n",
            cat);
        World w;
        w.tick = 5ms;
        w.ecus[0].step = 5ms;
        w.ecus[1].step = 20ms;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[2].condition != nullptr);
        CHECK(run.steps[2].condition->matched);
        CHECK(run.steps[2].condition->evaluated_at == SimTime{10ms});
        CHECK(run.steps[2].condition->samples[0].sample == SimTime{5ms});
        CHECK(applied(w, "Door.level") == "77@20 ");
    }
}

TEST_CASE(scenario_if_false_skips_write_and_preserves_ramp_base_and_repeat)
{
    // False branch: zero write, Line base unchanged (50 -> 100 ramp starts from 50, NOT 20!).
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 50 }\n"
            "  - at_ms: 20\n"
            "    if: { Body.level: { ge: 80 } }\n"
            "    set: { Body.level: 20 }\n"
            "  - at_ms: 30\n"
            "    ramp: { Body.level: { to: 70, over_ms: 20 } }\n");
        World w;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(!run.steps[1].issued);
        CHECK(run.steps[1].at == SimTime{20ms});
        CHECK(run.steps[1].end == SimTime{20ms});
        CHECK(run.steps[1].condition != nullptr);
        CHECK(!run.steps[1].condition->matched);
        CHECK(run.steps[1].condition->evaluated_at == SimTime{10ms});
        CHECK(run.steps[1].condition->reason.find("condition not met") != std::string::npos);
        // Ramp starts from 50 (not 20): 50@30, 60@40, 70@50!
        CHECK(applied(w, "Body.level") == "50@0 50@30 60@40 70@50 ");
        (void)one_result(s);
    }

    // True branch: writes 20, ramp starts from 20: 20@30, 45@40, 70@50!
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 50 }\n"
            "  - at_ms: 20\n"
            "    if: { Body.level: { ge: 40 } }\n"
            "    set: { Body.level: 20 }\n"
            "  - at_ms: 30\n"
            "    ramp: { Body.level: { to: 70, over_ms: 20 } }\n");
        World w;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[1].issued);
        CHECK(run.steps[1].condition != nullptr);
        CHECK(run.steps[1].condition->matched);
        CHECK(applied(w, "Body.level") == "50@0 20@20 20@30 45@40 70@50 ");
        (void)one_result(s);
    }

    // Conditional `set` inside `repeat`: evaluates fresh on each iteration (iter 1 false, iter 2 true).
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 10 }\n"
            "  - at_ms: 20\n"
            "    repeat: 2\n"
            "    steps:\n"
            "      - if: { Body.body.speed: { ge: 100 } }\n"
            "        set: { Door.level: 55 }\n"
            "      - after_ms: 30\n"
            "        set: { Body.level: 10 }\n");
        World w;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        // At T=20 ms (P=10 ms, sample at 0 ms): body.speed is 50 < 100 -> false!
        CHECK(run.steps[1].condition != nullptr);
        CHECK(!run.steps[1].condition->matched);
        // At T=50 ms (P=40 ms, sample at 30 ms): body.speed is 100 >= 100 -> true!
        CHECK(run.steps[3].condition != nullptr);
        CHECK(run.steps[3].condition->matched);
        CHECK(applied(w, "Door.level") == "55@50 ");
    }
}

TEST_CASE(scenario_if_fails_closed_on_p_zero_missing_samples_and_post_restart)
{
    // P = 0 (tick = 10 ms, T = 10 ms -> window (0, 10], P = 0 -> no sample strictly < 0): FAIL-CLOSED!
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    if: { Body.level: { ge: 0 } }\n"
            "    set: { Body.level: 20 }\n");
        World w;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(!run.steps[0].issued);
        CHECK(applied(w, "Body.level").empty());
        CHECK(run.steps[0].condition != nullptr);
        CHECK(!run.steps[0].condition->matched);
    }

    // Missing `every_step` sample before P (sample_period = 50 ms on 10 ms ECU -> missing sample at 10 ms before P=20): FAIL-CLOSED!
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 30\n"
            "    if: { Body.level: { ge: 0 } }\n"
            "    set: { Body.level: 20 }\n");
        World w;
        w.ecus[0].sample_period = 50ms;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-missing-sample");
        CHECK(applied(w, "Body.level").empty());
    }

    // Post-restart generation isolation: gen 1 sample at t=0 (level=50) MUST NOT be reused after peer_started (gen 2)
    // before gen 2 delivers a sample strictly < P!
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 30\n"
            "    if: { Body.level: 50 }\n"
            "    set: { Door.level: 99 }\n");
        struct NullPort : ScenarioPort
        {
            std::uint64_t next_ticket = 1;
            std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return next_ticket++; }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
            std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
        } port;
        ScenarioEngine engine(s, 10ms, port);
        std::vector<EnginePeer> peers = {
            EnginePeer{true, model_variables(), SimTime{0ms}},
            EnginePeer{true, model_variables(), SimTime{0ms}},
        };
        engine.begin(peers);
        // Deliver gen 1 samples at 0 ms and 10 ms with level=50.
        auto make_snap = [](SimTime at, std::int64_t lvl, std::uint64_t seq) {
            auto snap = std::make_shared<control::Snapshot>();
            snap->time = at;
            snap->sequence = seq;
            snap->values.resize(model_variables().size(), std::int64_t{0});
            snap->values[0] = lvl; // level
            return snap;
        };
        engine.sample(0, make_snap(SimTime{0ms}, 50, 1));
        engine.sample(0, make_snap(SimTime{10ms}, 50, 2));
        (void)engine.tick(SimTime{0ms});
        (void)engine.tick(SimTime{10ms});
        // Peer restarts at 20 ms -> gen 2 starts with first_step = 20 ms, NO sample strictly < 20 ms!
        engine.peer_started("Body", EnginePeer{true, model_variables(), SimTime{20ms}});
        (void)engine.tick(SimTime{20ms}); // window (20, 30] contains T=30 ms, boundary P=20 ms!
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].condition != nullptr);
        CHECK(!run.steps[0].condition->matched);
        CHECK_EQ(run.steps[0].condition->samples[0].generation, std::uint64_t{2});
        CHECK(!run.steps[0].condition->samples[0].sample.has_value());
    }
}

TEST_CASE(scenario_if_multiclause_compound_availability_order_invariance_and_unusable_line)
{
    // Regression 1: Under `samples: as_sent`, a compound `{ availability: active, ge: 5.0 }` clause
    // whose latest value predates `availability_since_time` MUST fail closed regardless of YAML key order
    // (never short-circuited to false by an earlier false clause).
    const auto run_order = [](const std::string& ifBlock) {
        control::VariableInfo bodyLevel;
        bodyLevel.name = "level";
        bodyLevel.type = control::ValueType::Integer;
        bodyLevel.causality = control::Causality::Input;

        control::VariableInfo doorAvail;
        doorAvail.name = "avail_real";
        doorAvail.type = control::ValueType::Real;
        doorAvail.causality = control::Causality::Output;
        doorAvail.availability = control::Availability::Unknown;
        doorAvail.reports_availability = true;

        control::VariableInfo doorOut;
        doorOut.name = "out";
        doorOut.type = control::ValueType::Integer;
        doorOut.causality = control::Causality::Input;

        ScenarioCatalog cat;
        CatalogParticipant bodyPart;
        bodyPart.name = "Body";
        bodyPart.step = 10ms;
        bodyPart.variables = {bodyLevel};
        cat.push_back(std::move(bodyPart));

        CatalogParticipant doorPart;
        doorPart.name = "Door";
        doorPart.step = 10ms;
        doorPart.variables = {doorAvail, doorOut};
        cat.push_back(std::move(doorPart));

        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "samples: as_sent\n"
            "steps:\n"
            "  - at_ms: 30\n"
            "    if:\n" +
                ifBlock +
                "    set: { Door.out: 7 }\n",
            cat);

        struct CountingPort : ScenarioPort
        {
            int writes = 0;
            std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return static_cast<std::uint64_t>(++writes); }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
            std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
        } port;

        ScenarioEngine engine(s, 10ms, port);
        std::vector<EnginePeer> peers;
        std::size_t bodyIdx = 0;
        std::size_t doorIdx = 1;
        for (std::size_t i = 0; i < s.participants.size(); ++i)
        {
            if (s.participants[i].name == "Body")
            {
                bodyIdx = i;
                peers.push_back(EnginePeer{true, {bodyLevel}, SimTime{0ms}});
            }
            else
            {
                doorIdx = i;
                peers.push_back(EnginePeer{true, {doorAvail, doorOut}, SimTime{0ms}});
            }
        }
        engine.begin(peers);

        auto bodySnap = std::make_shared<control::Snapshot>();
        bodySnap->time = SimTime{10ms};
        bodySnap->sequence = 1;
        bodySnap->values = {std::int64_t{1}}; // does NOT match `Body.level: 99`
        engine.sample(bodyIdx, bodySnap);

        // Door.avail_real value arrives at 0 ms, then availability transitions to active at 10 ms
        // WITHOUT a newer value sample at or after 10 ms.
        auto doorSnap = std::make_shared<control::Snapshot>();
        doorSnap->time = SimTime{0ms};
        doorSnap->sequence = 1;
        doorSnap->values = {10.0, std::int64_t{0}};
        engine.sample(doorIdx, doorSnap);

        auto availSnap = std::make_shared<control::AvailabilitySnapshot>();
        availSnap->time = SimTime{10ms};
        availSnap->version = 1;
        availSnap->states = {control::Availability::Active, control::Availability::Unknown};
        availSnap->since = {SimTime{10ms}, std::nullopt};
        engine.availability(doorIdx, availSnap);

        (void)engine.tick(SimTime{0ms});
        (void)engine.tick(SimTime{10ms});
        (void)engine.tick(SimTime{20ms}); // window (20, 30] contains T=30 ms, boundary P=20 ms
        CHECK_EQ(port.writes, 0);
        return engine.run();
    };

    const ScenarioRun orderA = run_order(
        "      Body.level: 99\n"
        "      Door.avail_real: { availability: active, ge: 5.0 }\n");
    const ScenarioRun orderB = run_order(
        "      Door.avail_real: { availability: active, ge: 5.0 }\n"
        "      Body.level: 99\n");

    CHECK(orderA.status == ScenarioStatus::Failed);
    CHECK(orderB.status == ScenarioStatus::Failed);
    CHECK(orderA.steps[0].status == StepStatus::Failed);
    CHECK(orderB.steps[0].status == StepStatus::Failed);
    CHECK(orderA.steps[0].message.find("since availability became active") != std::string::npos);
    CHECK(orderB.steps[0].message.find("since availability became active") != std::string::npos);

    // Regression 2: unusable() failure on an `if:` clause populates `failed_line` with the failing
    // `if:` clause line (distinct from the step line).
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 20\n"
            "    if:\n"
            "      Body.level: 10\n"
            "      Door.level: 20\n"
            "    set: { Body.level: 30 }\n");
        struct NullPort : ScenarioPort
        {
            std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 1; }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
            std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
        } port;
        ScenarioEngine engine(s, 10ms, port);
        // Door has no `level` variable at bind -> unusable() fails on Door.level clause (line 6)!
        std::vector<control::VariableInfo> doorMissing;
        for (const auto& v : model_variables())
        {
            if (v.name != "level")
            {
                doorMissing.push_back(v);
            }
        }
        engine.begin({EnginePeer{true, model_variables(), SimTime{0ms}},
                      EnginePeer{true, doorMissing, SimTime{0ms}}});
        CHECK(engine.over());
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK_EQ(run.steps[0].line, std::size_t{3});
        CHECK_EQ(run.steps[0].failed_line, std::size_t{6});
        CHECK(run.steps[0].failure.has_value());
        CHECK(!run.steps[0].failure->conditions.empty());
        CHECK(run.steps[0].failure->conditions[0].variable == "Door.level");
    }

    // Wide-set inheritance stays conservative when a conditional narrow `set` sits between a wide `set` and a `ramp`.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 3000000000 }\n"
            "  - at_ms: 20\n"
            "    if: { Door.lamp: true }\n"
            "    set: { Body.level: 10 }\n"
            "  - at_ms: 30\n"
            "    ramp: { Body.level: { to: 50, over_ms: 20 } }\n",
            catalog());
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("scenario-value:") != std::string::npos);
    }
}

TEST_CASE(scenario_if_same_window_chronological_ordering)
{
    // Regression 3A: Same send window (10 ms, 20 ms] with Step 0 valid `set` at 15 ms and Step 1
    // fail-closed conditional `set` at 20 ms -> Step 0 MUST still be sent before Step 1 fails closed.
    {
        const ScenarioCatalog cat = catalog(5ms, 5ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 15\n"
            "    set: { Body.level: 42 }\n"
            "  - at_ms: 20\n"
            "    if: { Door.level: 1 }\n"
            "    set: { Body.level: 99 }\n",
            cat);
        World w;
        w.tick = 10ms;
        w.ecus[0].step = 5ms;
        w.ecus[1].step = 5ms;
        w.ecus[1].sample_period = 50ms; // Door misses its 5 ms sample before P=10 ms -> Step 1 fails closed!
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(w.write_calls(), std::size_t{1});
        CHECK(run.steps[0].issued);
        CHECK(run.steps[0].status == StepStatus::Unfinished);
        CHECK(run.steps[1].status == StepStatus::Failed);
        CHECK(!run.steps[1].issued);
        CHECK(run.steps[1].condition != nullptr);
        CHECK(applied(w, "Body.level").find("99@20") == std::string::npos);
    }

    // Regression 3B: Same send window (10 ms, 20 ms] with Step 0 immediately refused at 15 ms and Step 1
    // `if: false` conditional `set` at 20 ms -> Step 0 fails, Step 1 stays NotRun with condition == nullptr.
    {
        const ScenarioCatalog cat = catalog(5ms, 5ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 15\n"
            "    set: { Body.level: 42 }\n"
            "  - at_ms: 20\n"
            "    if: { Body.level: 999 }\n"
            "    set: { Door.level: 77 }\n",
            cat);
        World w;
        w.tick = 10ms;
        w.ecus[0].step = 5ms;
        w.ecus[1].step = 5ms;
        w.refused_by_hub = true;
        w.refuse = [](const std::string& peer, SimTime at) -> std::optional<control::TargetResult> {
            if (peer == "Body" && at == SimTime{15ms})
            {
                control::TargetResult tr;
                tr.peer = peer;
                tr.status = control::TargetStatus::Rejected;
                tr.reason = "hub rejected write";
                return tr;
            }
            return std::nullopt;
        };
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK(run.steps[1].condition == nullptr);
    }

    // Regression 3C: Same timestamp t = 20 ms with Step 0 valid `set` and Step 1 fail-closed conditional `set`
    // -> Step 0 is sent before Step 1 fails closed.
    {
        const ScenarioCatalog cat = catalog(5ms, 5ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 20\n"
            "    set: { Body.level: 42 }\n"
            "  - at_ms: 20\n"
            "    if: { Door.level: 1 }\n"
            "    set: { Door.level: 99 }\n",
            cat);
        World w;
        w.tick = 10ms;
        w.ecus[0].step = 5ms;
        w.ecus[1].step = 5ms;
        w.ecus[1].sample_period = 50ms;
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(w.write_calls(), std::size_t{1});
        CHECK(run.steps[0].issued);
        CHECK(run.steps[1].status == StepStatus::Failed);
        CHECK(!run.steps[1].issued);
        CHECK(applied(w, "Door.level").find("99@20") == std::string::npos);
    }

    // Helper to record on_step transitions as "step<1-based>:<status>".
    const auto status_name = [](StepStatus st) -> std::string {
        switch (st)
        {
        case StepStatus::NotRun: return "not_run";
        case StepStatus::Running: return "running";
        case StepStatus::Passed: return "passed";
        case StepStatus::Failed: return "failed";
        case StepStatus::Unfinished: return "unfinished";
        case StepStatus::Skipped: return "skipped";
        }
        return "?";
    };
    const auto join_events = [](const std::vector<std::string>& evs) {
        std::string out;
        for (std::size_t i = 0; i < evs.size(); ++i)
        {
            if (i > 0) out += " -> ";
            out += evs[i];
        }
        return out;
    };

    // Regression 4A: Delayed ECU apply-time rejection at judge(20 ms) after earlier `if: false` at 15 ms:
    // Step 0 (`if: false`) MUST pass at 15 ms with its `condition` intact before Step 1 (`Body.level: 13`) fails.
    {
        const ScenarioCatalog cat = catalog(5ms, 5ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 15\n"
            "    if: { Body.level: 999 }\n"
            "    set: { Door.level: 77 }\n"
            "  - at_ms: 15\n"
            "    set: { Body.level: 13 }\n",
            cat);
        World w;
        w.tick = 10ms;
        w.ecus[0].step = 5ms;
        w.ecus[1].step = 5ms;
        std::vector<std::string> evs;
        w.on_step = [&](const ScenarioStepRun& st) {
            evs.push_back("step" + std::to_string(st.index) + ":" + status_name(st.status));
        };
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(!run.steps[0].issued);
        CHECK(run.steps[0].at == SimTime{15ms});
        CHECK(run.steps[0].condition != nullptr);
        CHECK(!run.steps[0].condition->matched);
        CHECK(run.steps[1].status == StepStatus::Failed);
        CHECK(join_events(evs) == "step1:running -> step2:running -> step1:passed -> step2:failed");
    }

    // Regression 4B: Same-window 3-step failure (Step 0 @ 15 ms `if: false` + Step 1 @ 16 ms valid `set` +
    // Step 2 @ 20 ms `FailClosed`) -> Step 0 is Unfinished (NOT not_run) with `condition` intact.
    {
        const ScenarioCatalog cat = catalog(5ms, 5ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 15\n"
            "    if: { Body.level: 999 }\n"
            "    set: { Door.level: 77 }\n"
            "  - at_ms: 16\n"
            "    set: { Body.level: 42 }\n"
            "  - at_ms: 20\n"
            "    if: { Door.level: 1 }\n"
            "    set: { Door.level: 99 }\n",
            cat);
        World w;
        w.tick = 10ms;
        w.ecus[0].step = 5ms;
        w.ecus[1].step = 5ms;
        w.ecus[1].sample_period = 50ms;
        std::vector<std::string> evs;
        w.on_step = [&](const ScenarioStepRun& st) {
            evs.push_back("step" + std::to_string(st.index) + ":" + status_name(st.status));
        };
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Unfinished);
        CHECK(run.steps[0].condition != nullptr);
        CHECK(!run.steps[0].condition->matched);
        CHECK(run.steps[1].status == StepStatus::Unfinished);
        CHECK(run.steps[1].issued);
        CHECK(run.steps[2].status == StepStatus::Failed);
        CHECK(join_events(evs) == "step1:running -> step2:running -> step3:running -> step3:failed");
    }

    // Regression 4C: Same-timestamp t = 20 ms (Step 0 `if: true` + Step 1 `if: false` + Step 2 `if: FailClosed`)
    // -> Step 0 and Step 1 both started in step order and finalize Unfinished with `condition` intact.
    {
        const ScenarioCatalog cat = catalog(5ms, 5ms);
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 20\n"
            "    if: { Body.level: 0 }\n"
            "    set: { Body.level: 42 }\n"
            "  - at_ms: 20\n"
            "    if: { Body.level: 999 }\n"
            "    set: { Door.level: 77 }\n"
            "  - at_ms: 20\n"
            "    if: { Door.level: 1 }\n"
            "    set: { Door.level: 99 }\n",
            cat);
        World w;
        w.tick = 10ms;
        w.ecus[0].step = 5ms;
        w.ecus[1].step = 5ms;
        w.ecus[1].sample_period = 50ms;
        std::vector<std::string> evs;
        w.on_step = [&](const ScenarioStepRun& st) {
            evs.push_back("step" + std::to_string(st.index) + ":" + status_name(st.status));
        };
        const ScenarioRun run = w.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Unfinished);
        CHECK(run.steps[0].condition != nullptr);
        CHECK(run.steps[0].condition->matched);
        CHECK(run.steps[1].status == StepStatus::Unfinished);
        CHECK(run.steps[1].condition != nullptr);
        CHECK(!run.steps[1].condition->matched);
        CHECK(run.steps[2].status == StepStatus::Failed);
        CHECK(join_events(evs) == "step1:running -> step2:running -> step3:running -> step3:failed");
    }

    // Regression 4D: Passing sequential `if: false` + valid `set` emits strictly ordered `on_step_` events
    // in both legacy single-phase `tick()` and two-phase `settle_before_write` modes (at 15 ms and 20 ms).
    for (const bool two_phase : {false, true})
    {
        for (const int t_ms : {15, 20})
        {
            const ScenarioCatalog cat = catalog(5ms, 5ms);
            const std::string t = std::to_string(t_ms);
            const Scenario s = read(
                "vehicle_sil_scenario: 2\n"
                "steps:\n"
                "  - at_ms: " + t + "\n"
                "    if: { Body.level: 999 }\n"
                "    set: { Door.level: 77 }\n"
                "  - at_ms: " + t + "\n"
                "    set: { Body.level: 42 }\n",
                cat);
            World w;
            w.tick = 10ms;
            w.ecus[0].step = 5ms;
            w.ecus[1].step = 5ms;
            w.settle_before_write = two_phase;
            std::vector<std::string> evs;
            w.on_step = [&](const ScenarioStepRun& st) {
                evs.push_back("step" + std::to_string(st.index) + ":" + status_name(st.status));
            };
            const ScenarioRun run = w.run(s);
            CHECK(run.status == ScenarioStatus::Passed);
            CHECK(run.steps[0].condition != nullptr);
            CHECK(!run.steps[0].condition->matched);
            CHECK(join_events(evs) == "step1:running -> step2:running -> step1:passed -> step2:passed");
        }
    }
}

namespace {

ScenarioCatalog restart_conditional_catalog()
{
    using control::Causality;
    using control::ValueType;

    control::VariableInfo engineSpeed;
    engineSpeed.name = "engine.speed";
    engineSpeed.type = ValueType::Real;
    engineSpeed.causality = Causality::Output;

    control::VariableInfo engineThrottle;
    engineThrottle.name = "engine.throttle";
    engineThrottle.type = ValueType::Integer;
    engineThrottle.causality = Causality::Input;
    engineThrottle.min = 0.0;
    engineThrottle.max = 100.0;

    control::VariableInfo dashMode;
    dashMode.name = "dash.mode";
    dashMode.type = ValueType::Integer;
    dashMode.causality = Causality::Output;

    control::VariableInfo dashCmd;
    dashCmd.name = "dash.cmd";
    dashCmd.type = ValueType::Integer;
    dashCmd.causality = Causality::Input;
    dashCmd.min = 0.0;
    dashCmd.max = 100.0;

    ScenarioCatalog cat;
    cat.push_back(CatalogParticipant{"Engine", "", 10ms, {engineSpeed, engineThrottle}});
    cat.push_back(CatalogParticipant{"Dashboard", "", 5ms, {dashMode, dashCmd}});
    return cat;
}

std::shared_ptr<const control::Snapshot> make_engine_snap(SimTime at, double speed, std::int64_t throttle,
                                                          std::uint64_t seq)
{
    auto snap = std::make_shared<control::Snapshot>();
    snap->time = at;
    snap->sequence = seq;
    snap->values = {speed, throttle};
    return snap;
}

std::shared_ptr<const control::Snapshot> make_dash_snap(SimTime at, std::int64_t mode, std::int64_t cmd,
                                                        std::uint64_t seq)
{
    auto snap = std::make_shared<control::Snapshot>();
    snap->time = at;
    snap->sequence = seq;
    snap->values = {mode, cmd};
    return snap;
}

struct RestartConditionalPort : ScenarioPort
{
    struct RecordedWrite
    {
        std::uint64_t ticket = 0;
        SimTime at{};
        std::vector<control::PeerWrite> writes;
    };

    std::function<PeerActionResult(const ScenarioStep&, bool)> on_peer_action;
    std::function<SimTime(const std::string&, SimTime)> applied_at_for;
    std::uint64_t next_ticket = 1;
    std::vector<RecordedWrite> writes;
    std::map<std::uint64_t, control::OperationResult> results;

    PeerActionResult peer_action(const ScenarioStep& step, bool submit) override
    {
        return on_peer_action ? on_peer_action(step, submit) : PeerActionResult::success();
    }

    std::uint64_t write(std::vector<control::PeerWrite> w, SimTime at) override
    {
        const std::uint64_t ticket = next_ticket++;
        control::OperationResult op;
        op.seq = ticket;
        op.request.writes = w;
        op.request.at = at;
        for (const auto& item : w)
        {
            auto it = std::find_if(op.targets.begin(), op.targets.end(),
                                   [&](const control::TargetResult& tr) { return tr.peer == item.peer; });
            if (it == op.targets.end())
            {
                control::TargetResult tr;
                tr.peer = item.peer;
                tr.status = control::TargetStatus::Applied;
                tr.applied_at = applied_at_for ? applied_at_for(item.peer, at) : at;
                tr.applied_writes = 1U;
                op.targets.push_back(std::move(tr));
            }
            else
            {
                it->applied_writes = it->applied_writes.value_or(0U) + 1U;
            }
        }
        writes.push_back(RecordedWrite{ticket, at, std::move(w)});
        results.emplace(ticket, std::move(op));
        return ticket;
    }

    void settle() override {}

    std::optional<control::OperationResult> result(std::uint64_t ticket) override
    {
        if (const auto it = results.find(ticket); it != results.end())
        {
            return it->second;
        }
        return std::nullopt;
    }

    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
};

std::size_t participant_index(const Scenario& s, std::string_view name)
{
    for (std::size_t i = 0; i < s.participants.size(); ++i)
    {
        if (s.participants[i].name == name)
        {
            return i;
        }
    }
    throw unit::Failure("participant not found: " + std::string(name));
}

} // namespace

TEST_CASE(scenario_if_after_start_observes_gen2_samples_and_fails_closed_when_absent)
{
    const ScenarioCatalog cat = restart_conditional_catalog();
    const auto engineSchema = cat[0].variables;

    // Cases 1 & 2: stop: Engine -> start: Engine -> after_ms: 0 conditional set when gen 2 has a < P sample.
    // Both true and false branches must evaluate against generation 2 strictly before P (not stale gen 1).
    for (const bool expectMatch : {true, false})
    {
        const std::string threshold = expectMatch ? "100" : "500";
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    stop: Engine\n"
            "  - after_ms: 10\n"
            "    start: Engine\n"
            "  - after_ms: 0\n"
            "    if: { Engine.engine.speed: { ge: " +
                threshold +
                " } }\n"
                "    set: { Engine.engine.throttle: 25 }\n",
            cat);

        const std::size_t engIdx = participant_index(s, "Engine");
        RestartConditionalPort port;
        port.applied_at_for = [](const std::string& peer, SimTime at) -> SimTime {
            if (peer == "Engine")
            {
                const std::int64_t ns = to_ns(at);
                const std::int64_t step_ns = 10'000'000;
                const std::int64_t rem = ns % step_ns;
                return rem == 0 ? at : SimTime{SimDuration{ns + (step_ns - rem)}};
            }
            return at;
        };
        ScenarioEngine engine(s, 5ms, port);

        SimTime curTick{};
        int startPolls = 0;
        port.on_peer_action = [&](const ScenarioStep& step, bool submit) -> PeerActionResult {
            if (step.kind == StepKind::Stop)
            {
                return PeerActionResult::success();
            }
            if (submit)
            {
                startPolls = 0;
                return PeerActionResult::pending();
            }
            ++startPolls;
            if (curTick < SimTime{40ms})
            {
                return PeerActionResult::pending();
            }
            // Complete start at P = 40 ms after gen 2 already stepped at 30 ms (< P).
            engine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{30ms}});
            engine.sample(engIdx, make_engine_snap(SimTime{30ms}, 120.0, 0, 1));
            return PeerActionResult::success();
        };

        engine.begin({EnginePeer{true, engineSchema, SimTime{0ms}}});
        engine.sample(engIdx, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
        for (int ms = 0; ms <= 80 && !engine.over(); ms += 5)
        {
            curTick = SimTime{std::chrono::milliseconds(ms)};
            if (ms == 45)
            {
                engine.sample(engIdx, make_engine_snap(SimTime{40ms}, 130.0, 0, 2));
            }
            if (ms == 55)
            {
                engine.sample(engIdx, make_engine_snap(SimTime{50ms}, 140.0, expectMatch ? 25 : 0, 3));
            }
            (void)engine.tick(curTick);
        }

        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.steps[2].status == StepStatus::Passed);
        CHECK(run.steps[2].condition != nullptr);
        CHECK_EQ(run.steps[2].condition->matched, expectMatch);
        CHECK(run.steps[2].condition->evaluated_at == SimTime{40ms});
        CHECK_EQ(run.steps[2].condition->samples.size(), std::size_t{1});
        CHECK_EQ(run.steps[2].condition->samples[0].generation, std::uint64_t{2});
        CHECK(run.steps[2].condition->samples[0].sample == SimTime{30ms});
        CHECK_EQ(run.steps[2].issued, expectMatch);
        CHECK_EQ(port.writes.size(), expectMatch ? std::size_t{1} : std::size_t{0});
        if (expectMatch)
        {
            CHECK(port.writes[0].at == SimTime{45ms});
        }
    }

    // Case 3: Restart followed immediately by after_ms: 0 conditional set where gen 2 first step == P
    // (no sample strictly < P exists): MUST fail closed with gen 2 no-step-<P error, NOT gen 1 scenario-peer.
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    stop: Engine\n"
            "  - after_ms: 10\n"
            "    start: Engine\n"
            "  - after_ms: 0\n"
            "    if: { Engine.engine.speed: { ge: 0 } }\n"
            "    set: { Engine.engine.throttle: 25 }\n",
            cat);

        const std::size_t engIdx = participant_index(s, "Engine");
        RestartConditionalPort port;
        ScenarioEngine engine(s, 5ms, port);

        SimTime curTick{};
        port.on_peer_action = [&](const ScenarioStep& step, bool submit) -> PeerActionResult {
            if (step.kind == StepKind::Stop)
            {
                return PeerActionResult::success();
            }
            if (submit || curTick < SimTime{40ms})
            {
                return PeerActionResult::pending();
            }
            // Gen 2 starts at P = 40 ms and even delivers its t == P sample; strictly < P has no step.
            engine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{40ms}});
            engine.sample(engIdx, make_engine_snap(SimTime{40ms}, 120.0, 0, 1));
            return PeerActionResult::success();
        };

        engine.begin({EnginePeer{true, engineSchema, SimTime{0ms}}});
        engine.sample(engIdx, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
        for (int ms = 0; ms <= 60 && !engine.over(); ms += 5)
        {
            curTick = SimTime{std::chrono::milliseconds(ms)};
            (void)engine.tick(curTick);
        }

        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[2].status == StepStatus::Failed);
        CHECK(!run.steps[2].issued);
        CHECK_EQ(port.writes.size(), std::size_t{0});
        CHECK(run.steps[2].code == "scenario-failed");
        CHECK(run.steps[2].message.find("no ECU step scheduled strictly before 40 ms (generation 2") != std::string::npos);
        CHECK(run.steps[2].condition != nullptr);
        CHECK(!run.steps[2].condition->matched);
        CHECK(run.steps[2].condition->evaluated_at == SimTime{40ms});
        CHECK_EQ(run.steps[2].condition->samples.size(), std::size_t{1});
        CHECK_EQ(run.steps[2].condition->samples[0].generation, std::uint64_t{2});
        CHECK(!run.steps[2].condition->samples[0].sample.has_value());
    }

    // Case 4: Strict < P boundary when gen 2 delivers both t = P - 10 ms (100) and t = P (200) during start.
    // Conditional set at after_ms: 0 MUST read 100 and NEVER 200, while leaving t = P (200) intact for later ticks.
    for (const bool checkHundred : {true, false})
    {
        const std::string expectedSpeed = checkHundred ? "100" : "200";
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    stop: Engine\n"
            "  - after_ms: 10\n"
            "    start: Engine\n"
            "  - after_ms: 0\n"
            "    if: { Engine.engine.speed: " +
                expectedSpeed +
                " }\n"
                "    set: { Engine.engine.throttle: 33 }\n"
                "  - after_ms: 5\n"
                "    if: { Engine.engine.speed: 200 }\n"
                "    set: { Engine.engine.throttle: 44 }\n",
            cat);

        const std::size_t engIdx = participant_index(s, "Engine");
        RestartConditionalPort port;
        port.applied_at_for = [](const std::string& peer, SimTime at) -> SimTime {
            if (peer == "Engine")
            {
                const std::int64_t ns = to_ns(at);
                const std::int64_t step_ns = 10'000'000;
                const std::int64_t rem = ns % step_ns;
                return rem == 0 ? at : SimTime{SimDuration{ns + (step_ns - rem)}};
            }
            return at;
        };
        ScenarioEngine engine(s, 5ms, port);

        SimTime curTick{};
        port.on_peer_action = [&](const ScenarioStep& step, bool submit) -> PeerActionResult {
            if (step.kind == StepKind::Stop)
            {
                return PeerActionResult::success();
            }
            if (submit || curTick < SimTime{40ms})
            {
                return PeerActionResult::pending();
            }
            engine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{30ms}});
            engine.sample(engIdx, make_engine_snap(SimTime{30ms}, 100.0, 0, 1));
            engine.sample(engIdx, make_engine_snap(SimTime{40ms}, 200.0, 0, 2));
            return PeerActionResult::success();
        };

        engine.begin({EnginePeer{true, engineSchema, SimTime{0ms}}});
        engine.sample(engIdx, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
        for (int ms = 0; ms <= 80 && !engine.over(); ms += 5)
        {
            curTick = SimTime{std::chrono::milliseconds(ms)};
            if (ms == 55)
            {
                engine.sample(engIdx, make_engine_snap(SimTime{50ms}, 200.0, 44, 3));
            }
            (void)engine.tick(curTick);
        }

        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Passed);
        // Step 2 (at T = 45 ms, boundary P = 40 ms): MUST see 100 @ 30 ms, never 200 @ 40 ms.
        CHECK(run.steps[2].condition != nullptr);
        CHECK_EQ(run.steps[2].condition->matched, checkHundred);
        CHECK(run.steps[2].condition->evaluated_at == SimTime{40ms});
        CHECK_EQ(run.steps[2].condition->samples[0].generation, std::uint64_t{2});
        CHECK(run.steps[2].condition->samples[0].sample == SimTime{30ms});
        CHECK(run.steps[2].condition->samples[0].value == std::optional<control::Value>(100.0));
        CHECK_EQ(run.steps[2].issued, checkHundred);
        // Step 3 (at T = 50 ms, boundary P = 45 ms): MUST see the untouched 200 @ 40 ms sample!
        CHECK(run.steps[3].condition != nullptr);
        CHECK(run.steps[3].condition->matched);
        CHECK(run.steps[3].condition->evaluated_at == SimTime{45ms});
        CHECK_EQ(run.steps[3].condition->samples[0].generation, std::uint64_t{2});
        CHECK(run.steps[3].condition->samples[0].sample == SimTime{40ms});
        CHECK(run.steps[3].condition->samples[0].value == std::optional<control::Value>(200.0));
        CHECK(run.steps[3].issued);
    }
}

TEST_CASE(scenario_if_after_start_multi_ecu_preserves_other_peer_before_p_single_and_two_phase)
{
    const ScenarioCatalog cat = restart_conditional_catalog();
    const auto engineSchema = cat[0].variables;
    const auto dashSchema = cat[1].variables;

    // Case 5A: Both single-phase tick() and two-phase tick_begin()/tick_after_settle() with
    // Dashboard (5 ms) running continuously alongside restarted Engine (10 ms).
    // Dashboard delivers mode=10 at 35 ms (< P) and mode=99 at 40 ms (== P); Engine gen 2 delivers
    // speed=100 at 30 ms (< P) and speed=200 at 40 ms (== P). Condition must read Engine=100@30ms
    // (gen 2) and Dashboard=10@35ms (gen 1).
    for (const bool twoPhase : {false, true})
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    stop: Engine\n"
            "  - after_ms: 10\n"
            "    start: Engine\n"
            "  - after_ms: 0\n"
            "    if:\n"
            "      Engine.engine.speed: 100\n"
            "      Dashboard.dash.mode: 10\n"
            "    set: { Dashboard.dash.cmd: 77 }\n",
            cat);

        const std::size_t engIdx = participant_index(s, "Engine");
        const std::size_t dashIdx = participant_index(s, "Dashboard");
        std::vector<EnginePeer> initPeers(s.participants.size());
        initPeers[engIdx] = EnginePeer{true, engineSchema, SimTime{0ms}};
        initPeers[dashIdx] = EnginePeer{true, dashSchema, SimTime{0ms}};

        RestartConditionalPort port;
        port.applied_at_for = [](const std::string& peer, SimTime at) -> SimTime {
            if (peer == "Engine")
            {
                const std::int64_t ns = to_ns(at);
                const std::int64_t step_ns = 10'000'000;
                const std::int64_t rem = ns % step_ns;
                return rem == 0 ? at : SimTime{SimDuration{ns + (step_ns - rem)}};
            }
            return at;
        };
        ScenarioEngine engine(s, 5ms, port);

        SimTime curTick{};
        port.on_peer_action = [&](const ScenarioStep& step, bool submit) -> PeerActionResult {
            if (step.kind == StepKind::Stop)
            {
                return PeerActionResult::success();
            }
            if (submit || curTick < SimTime{40ms})
            {
                return PeerActionResult::pending();
            }
            engine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{30ms}});
            engine.sample(engIdx, make_engine_snap(SimTime{30ms}, 100.0, 0, 1));
            engine.sample(engIdx, make_engine_snap(SimTime{40ms}, 200.0, 0, 2));
            return PeerActionResult::success();
        };

        engine.begin(initPeers);
        engine.sample(engIdx, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
        std::uint64_t dashSeq = 0;
        for (int ms = 0; ms <= 60 && !engine.over(); ms += 5)
        {
            curTick = SimTime{std::chrono::milliseconds(ms)};
            const std::int64_t dashMode = (ms >= 40) ? 99 : 10;
            engine.sample(dashIdx, make_dash_snap(curTick, dashMode, 0, ++dashSeq));
            if (twoPhase)
            {
                if (const auto req = engine.tick_begin(curTick))
                {
                    (void)engine.tick_after_settle(curTick);
                }
            }
            else
            {
                (void)engine.tick(curTick);
            }
        }

        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[2].status == StepStatus::Passed);
        CHECK(run.steps[2].issued);
        CHECK(run.steps[2].condition != nullptr);
        CHECK(run.steps[2].condition->matched);
        CHECK(run.steps[2].condition->evaluated_at == SimTime{40ms});
        CHECK_EQ(run.steps[2].condition->samples.size(), std::size_t{2});
        CHECK(run.steps[2].condition->samples[0].variable == "Engine.engine.speed");
        CHECK_EQ(run.steps[2].condition->samples[0].generation, std::uint64_t{2});
        CHECK(run.steps[2].condition->samples[0].sample == SimTime{30ms});
        CHECK(run.steps[2].condition->samples[0].value == std::optional<control::Value>(100.0));
        CHECK(run.steps[2].condition->samples[1].variable == "Dashboard.dash.mode");
        CHECK_EQ(run.steps[2].condition->samples[1].generation, std::uint64_t{1});
        CHECK(run.steps[2].condition->samples[1].sample == SimTime{35ms});
        CHECK(run.steps[2].condition->samples[1].value == std::optional<control::Value>(std::int64_t{10}));
        CHECK_EQ(port.writes.size(), std::size_t{1});
        CHECK(port.writes[0].at == SimTime{45ms});
    }

    // Case 5B: Two-phase tick_begin()/tick_after_settle() where Dashboard's t == P (40 ms, mode=99)
    // sample is settled and observed BEFORE start: Engine completes inside tick_after_settle(40 ms).
    // Partial refresh for Engine MUST NOT leak Dashboard's settled t == P sample into before_p_vars_.
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Dashboard.dash.cmd: { dither: { triangle: { amplitude: 1, period_ms: 20 } } }\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Dashboard.dash.cmd: 5 }\n"
            "  - at_ms: 10\n"
            "    stop: Engine\n"
            "  - after_ms: 25\n"
            "    expect: { Dashboard.dash.mode: 99 }\n"
            "  - after_ms: 0\n"
            "    start: Engine\n"
            "  - after_ms: 0\n"
            "    if:\n"
            "      Engine.engine.speed: 100\n"
            "      Dashboard.dash.mode: 10\n"
            "    set: { Dashboard.dash.cmd: 77 }\n",
            cat);

        const std::size_t engIdx = participant_index(s, "Engine");
        const std::size_t dashIdx = participant_index(s, "Dashboard");
        std::vector<EnginePeer> initPeers(s.participants.size());
        initPeers[engIdx] = EnginePeer{true, engineSchema, SimTime{0ms}};
        initPeers[dashIdx] = EnginePeer{true, dashSchema, SimTime{0ms}};

        RestartConditionalPort port;
        ScenarioEngine engine(s, 5ms, port);

        port.on_peer_action = [&](const ScenarioStep& step, bool) -> PeerActionResult {
            if (step.kind == StepKind::Stop)
            {
                return PeerActionResult::success();
            }
            // Start completes inside tick_after_settle(40 ms), right after Dashboard settled at 40 ms.
            engine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{30ms}});
            engine.sample(engIdx, make_engine_snap(SimTime{30ms}, 100.0, 0, 1));
            engine.sample(engIdx, make_engine_snap(SimTime{40ms}, 200.0, 0, 2));
            return PeerActionResult::success();
        };

        engine.begin(initPeers);
        engine.sample(engIdx, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
        std::uint64_t dashSeq = 0;
        bool settledAt40 = false;
        for (int ms = 0; ms <= 60 && !engine.over(); ms += 5)
        {
            const SimTime p{std::chrono::milliseconds(ms)};
            if (ms < 40)
            {
                engine.sample(dashIdx, make_dash_snap(p, 10, 5, ++dashSeq));
            }
            else if (ms > 40)
            {
                engine.sample(dashIdx, make_dash_snap(p, 99, 77, ++dashSeq));
            }
            const auto req = engine.tick_begin(p);
            if (req)
            {
                if (ms == 40)
                {
                    settledAt40 = true;
                    // Deliver Dashboard's t == 40 ms (mode=99) sample during targeted settle at P = 40 ms.
                    engine.sample(dashIdx, make_dash_snap(SimTime{40ms}, 99, 5, ++dashSeq));
                }
                (void)engine.tick_after_settle(p);
            }
        }

        CHECK(settledAt40);
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[2].status == StepStatus::Passed); // expect Dashboard.dash.mode == 99 at 40 ms
        CHECK(run.steps[3].status == StepStatus::Passed); // start: Engine inside tick_after_settle(40 ms)
        CHECK(run.steps[4].status == StepStatus::Passed);
        CHECK(run.steps[4].issued);
        CHECK(run.steps[4].condition != nullptr);
        CHECK(run.steps[4].condition->matched);
        CHECK(run.steps[4].condition->evaluated_at == SimTime{40ms});
        CHECK_EQ(run.steps[4].condition->samples.size(), std::size_t{2});
        CHECK(run.steps[4].condition->samples[0].variable == "Engine.engine.speed");
        CHECK_EQ(run.steps[4].condition->samples[0].generation, std::uint64_t{2});
        CHECK(run.steps[4].condition->samples[0].sample == SimTime{30ms});
        CHECK(run.steps[4].condition->samples[0].value == std::optional<control::Value>(100.0));
        CHECK(run.steps[4].condition->samples[1].variable == "Dashboard.dash.mode");
        CHECK_EQ(run.steps[4].condition->samples[1].generation, std::uint64_t{1});
        CHECK(run.steps[4].condition->samples[1].sample == SimTime{35ms});
        CHECK(run.steps[4].condition->samples[1].value == std::optional<control::Value>(std::int64_t{10}));
    }
}

namespace {

class StatefulTestDerivedEvaluator : public DerivedEvaluator
{
public:
    struct PluginSpec
    {
        std::string derived_participant;
        std::string output_name;
        std::string trigger_var;
        std::vector<std::string> input_vars;
        std::function<double(const std::vector<double>&)> compute;
        bool has_consumed_trigger = false;
        std::tuple<std::uint64_t, std::uint64_t, std::int64_t> last_trigger_key{0, 0, -1};
        bool need_new_trigger_after_reset = false;
        bool was_healthy = false;
    };

    std::vector<std::string> derived_names;
    std::vector<std::string> source_parts;
    std::vector<std::string> source_vars;
    std::vector<PluginSpec> plugins;

    const std::vector<std::string>& derived_participant_names() const override { return derived_names; }
    const std::vector<std::string>& watched_participants() const override { return source_parts; }
    const std::vector<std::string>& watched_variables() const override { return source_vars; }

    DerivedEvalResult evaluate(std::int64_t, std::int64_t, const std::vector<DerivedInputSample>& inputs,
                               std::vector<DerivedOutputValue>& outputs) override
    {
        outputs.clear();
        for (PluginSpec& pl : plugins)
        {
            eval_plugin(pl, inputs, outputs);
        }
        return {};
    }

private:
    static void eval_plugin(PluginSpec& pl, const std::vector<DerivedInputSample>& inputs,
                            std::vector<DerivedOutputValue>& outputs)
    {
        const auto find_input = [&](std::string_view name) -> const DerivedInputSample* {
            for (const auto& s : inputs)
            {
                if (s.name == name)
                {
                    return &s;
                }
            }
            return nullptr;
        };
        bool all_healthy = true;
        std::vector<double> vals;
        vals.reserve(pl.input_vars.size());
        for (const std::string& vname : pl.input_vars)
        {
            const DerivedInputSample* s = find_input(vname);
            const bool ok = s != nullptr && (s->flags & 1u) != 0 && (s->flags & 2u) == 0 && (s->flags & 4u) != 0 &&
                            s->value.has_value() && s->sample_ns.has_value();
            if (!ok)
            {
                all_healthy = false;
                break;
            }
            vals.push_back(*s->value);
        }
        if (!all_healthy)
        {
            pl.was_healthy = false;
            pl.need_new_trigger_after_reset = true;
            if (const DerivedInputSample* trig = find_input(pl.trigger_var))
            {
                const bool trig_ok = (trig->flags & 1u) != 0 && (trig->flags & 2u) == 0 && (trig->flags & 4u) != 0 &&
                                     trig->value.has_value() && trig->sample_ns.has_value();
                if (trig_ok)
                {
                    pl.has_consumed_trigger = true;
                    pl.last_trigger_key = {trig->gen, trig->seq, *trig->sample_ns};
                }
            }
            outputs.push_back(DerivedOutputValue{pl.derived_participant, pl.output_name,
                                                 DerivedOutputState::Invalid, std::nullopt});
            return;
        }
        const DerivedInputSample* trig = find_input(pl.trigger_var);
        const std::tuple<std::uint64_t, std::uint64_t, std::int64_t> trig_key{
            trig->gen, trig->seq, trig->sample_ns.value_or(-1)};
        const bool is_new = !pl.has_consumed_trigger || trig_key != pl.last_trigger_key;
        if (!is_new)
        {
            outputs.push_back(DerivedOutputValue{
                pl.derived_participant, pl.output_name,
                pl.need_new_trigger_after_reset ? DerivedOutputState::Invalid : DerivedOutputState::Held,
                std::nullopt});
            return;
        }
        pl.has_consumed_trigger = true;
        pl.last_trigger_key = trig_key;
        pl.need_new_trigger_after_reset = false;
        pl.was_healthy = true;
        outputs.push_back(DerivedOutputValue{pl.derived_participant, pl.output_name,
                                             DerivedOutputState::NewSample, pl.compute(vals)});
    }
};

} // namespace

TEST_CASE(scenario_if_after_start_derived_uses_other_peer_before_p_across_tick_after_settle)
{
    using control::Causality;
    using control::ValueType;

    ScenarioCatalog cat = restart_conditional_catalog();
    control::VariableInfo derivedOut;
    derivedOut.name = "out";
    derivedOut.type = ValueType::Real;
    derivedOut.causality = Causality::Output;
    cat.push_back(CatalogParticipant{"Derived", "", 10ms, {derivedOut}});

    const auto engineSchema = cat[0].variables;
    const auto dashSchema = cat[1].variables;
    const auto derivedSchema = cat[2].variables;

    const DerivedManifestRead mr = read_derived_manifest(
        R"({
          "vehicle_sil_derived": 1,
          "plugins": [{
            "id": "sum_plugin",
            "plugin": "sum",
            "participant": "Derived",
            "step_ms": 10,
            "trigger": "Engine.engine.speed",
            "inputs": ["Engine.engine.speed", "Dashboard.dash.mode"],
            "outputs": ["out"]
          }]
        })",
        "derived.json");
    CHECK(mr.findings.empty());
    CHECK(mr.manifest.has_value());
    ScenarioContext ctx;
    ctx.derived_manifest = &*mr.manifest;

    const ScenarioRead sr = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "inputs:\n"
        "  Dashboard.dash.cmd: { dither: { triangle: { amplitude: 1, period_ms: 20 } } }\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set: { Dashboard.dash.cmd: 5 }\n"
        "  - at_ms: 10\n"
        "    stop: Engine\n"
        "  - after_ms: 25\n"
        "    expect: { Dashboard.dash.mode: 99 }\n"
        "  - after_ms: 0\n"
        "    start: Engine\n"
        "  - after_ms: 0\n"
        "    if: { Derived.out: 110 }\n"
        "    set: { Dashboard.dash.cmd: 77 }\n"
        "  - after_ms: 5\n"
        "    if: { Derived.out: 299 }\n"
        "    set: { Dashboard.dash.cmd: 88 }\n",
        cat, ctx);
    CHECK(sr.scenario.has_value());
    const Scenario& s = *sr.scenario;

    const std::size_t engIdx = participant_index(s, "Engine");
    const std::size_t dashIdx = participant_index(s, "Dashboard");
    const std::size_t derIdx = participant_index(s, "Derived");

    std::vector<EnginePeer> initPeers(s.participants.size());
    initPeers[engIdx] = EnginePeer{true, engineSchema, SimTime{0ms}};
    initPeers[dashIdx] = EnginePeer{true, dashSchema, SimTime{0ms}};
    initPeers[derIdx] = EnginePeer{true, derivedSchema, SimTime{0ms}};

    StatefulTestDerivedEvaluator eval;
    eval.derived_names = {"Derived"};
    eval.source_parts = {"Engine", "Dashboard"};
    eval.source_vars = {"Engine.engine.speed", "Dashboard.dash.mode"};
    eval.plugins.push_back(StatefulTestDerivedEvaluator::PluginSpec{
        "Derived",
        "out",
        "Engine.engine.speed",
        {"Engine.engine.speed", "Dashboard.dash.mode"},
        [](const std::vector<double>& xs) { return xs[0] + xs[1]; },
    });

    RestartConditionalPort port;
    ScenarioEngine engine(s, 5ms, port);
    engine.set_derived_evaluator(&eval);

    port.on_peer_action = [&](const ScenarioStep& step, bool) -> PeerActionResult {
        if (step.kind == StepKind::Stop)
        {
            return PeerActionResult::success();
        }
        // Start completes inside tick_after_settle(40 ms) AFTER Dashboard settled mode=99 at 40 ms.
        engine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{30ms}});
        engine.sample(engIdx, make_engine_snap(SimTime{30ms}, 100.0, 0, 1));
        engine.sample(engIdx, make_engine_snap(SimTime{40ms}, 200.0, 0, 2));
        return PeerActionResult::success();
    };

    engine.begin(initPeers);
    engine.sample(engIdx, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
    std::uint64_t dashSeq = 0;
    bool settledAt40 = false;
    for (int ms = 0; ms <= 60 && !engine.over(); ms += 5)
    {
        const SimTime p{std::chrono::milliseconds(ms)};
        if (ms < 40)
        {
            engine.sample(dashIdx, make_dash_snap(p, 10, 5, ++dashSeq));
        }
        else if (ms > 40)
        {
            engine.sample(dashIdx, make_dash_snap(p, 99, 77, ++dashSeq));
        }
        const auto req = engine.tick_begin(p);
        if (req)
        {
            if (ms == 40)
            {
                settledAt40 = true;
                engine.sample(dashIdx, make_dash_snap(SimTime{40ms}, 99, 5, ++dashSeq));
            }
            (void)engine.tick_after_settle(p);
        }
    }

    CHECK(settledAt40);
    const ScenarioRun& run = engine.run();
    CHECK(run.status == ScenarioStatus::Passed);
    CHECK(run.steps[4].status == StepStatus::Passed);
    CHECK(run.steps[4].issued);
    CHECK(run.steps[4].condition != nullptr);
    CHECK(run.steps[4].condition->matched);
    CHECK(run.steps[4].condition->evaluated_at == SimTime{40ms});
    CHECK_EQ(run.steps[4].condition->samples.size(), std::size_t{1});
    CHECK(run.steps[4].condition->samples[0].variable == "Derived.out");
    CHECK(run.steps[4].condition->samples[0].sample == SimTime{30ms});
    CHECK(run.steps[4].condition->samples[0].value == std::optional<control::Value>(110.0));
    // Subsequent tick (P' = 45 ms) observes Engine @ 40 ms (200) + live Dashboard @ 40 ms (99) = 299 @ 40 ms.
    CHECK(run.steps[5].status == StepStatus::Passed);
    CHECK(run.steps[5].issued);
    CHECK(run.steps[5].condition != nullptr);
    CHECK(run.steps[5].condition->matched);
    CHECK(run.steps[5].condition->evaluated_at == SimTime{45ms});
    CHECK(run.steps[5].condition->samples[0].sample == SimTime{40ms});
    CHECK(run.steps[5].condition->samples[0].value == std::optional<control::Value>(299.0));
}

TEST_CASE(scenario_if_after_start_unrelated_derived_before_p_survives_peer_disconnect_at_p)
{
    using control::Causality;
    using control::ValueType;

    ScenarioCatalog cat = restart_conditional_catalog();
    control::VariableInfo helperFlag;
    helperFlag.name = "flag";
    helperFlag.type = ValueType::Integer;
    helperFlag.causality = Causality::Output;

    control::VariableInfo helperCmd;
    helperCmd.name = "cmd";
    helperCmd.type = ValueType::Integer;
    helperCmd.causality = Causality::Input;

    control::VariableInfo valVar;
    valVar.name = "val";
    valVar.type = ValueType::Real;
    valVar.causality = Causality::Output;

    cat.push_back(CatalogParticipant{"Helper", "", 5ms, {helperFlag, helperCmd}});
    cat.push_back(CatalogParticipant{"DerivedA", "", 10ms, {valVar}});
    cat.push_back(CatalogParticipant{"DerivedB", "", 5ms, {valVar}});

    const auto engineSchema = cat[0].variables;
    const auto dashSchema = cat[1].variables;
    const auto helperSchema = cat[2].variables;
    const auto derASchema = cat[3].variables;
    const auto derBSchema = cat[4].variables;

    const DerivedManifestRead mr = read_derived_manifest(
        R"({
          "vehicle_sil_derived": 1,
          "plugins": [
            {
              "id": "plugin_a",
              "plugin": "pass_a",
              "participant": "DerivedA",
              "step_ms": 10,
              "trigger": "Engine.engine.speed",
              "inputs": ["Engine.engine.speed"],
              "outputs": ["val"]
            },
            {
              "id": "plugin_b",
              "plugin": "pass_b",
              "participant": "DerivedB",
              "step_ms": 5,
              "trigger": "Dashboard.dash.mode",
              "inputs": ["Dashboard.dash.mode"],
              "outputs": ["val"]
            }
          ]
        })",
        "derived_ab.json");
    CHECK(mr.findings.empty());
    CHECK(mr.manifest.has_value());
    ScenarioContext ctx;
    ctx.derived_manifest = &*mr.manifest;

    const ScenarioRead sr = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "inputs:\n"
        "  Helper.cmd: { dither: { triangle: { amplitude: 1, period_ms: 20 } } }\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set: { Helper.cmd: 5 }\n"
        "  - at_ms: 10\n"
        "    stop: Engine\n"
        "  - after_ms: 25\n"
        "    expect: { Helper.flag: 1 }\n"
        "  - after_ms: 0\n"
        "    start: Engine\n"
        "  - after_ms: 0\n"
        "    if:\n"
        "      Engine.engine.speed: 100\n"
        "      DerivedB.val: 10\n"
        "    set: { Helper.cmd: 77 }\n",
        cat, ctx);
    CHECK(sr.scenario.has_value());
    const Scenario& s = *sr.scenario;

    const std::size_t engIdx = participant_index(s, "Engine");
    const std::size_t dashIdx = participant_index(s, "Dashboard");
    const std::size_t helperIdx = participant_index(s, "Helper");
    const std::size_t derAIdx = participant_index(s, "DerivedA");
    const std::size_t derBIdx = participant_index(s, "DerivedB");

    std::vector<EnginePeer> initPeers(s.participants.size());
    initPeers[engIdx] = EnginePeer{true, engineSchema, SimTime{0ms}};
    initPeers[dashIdx] = EnginePeer{true, dashSchema, SimTime{0ms}};
    initPeers[helperIdx] = EnginePeer{true, helperSchema, SimTime{0ms}};
    initPeers[derAIdx] = EnginePeer{true, derASchema, SimTime{0ms}};
    initPeers[derBIdx] = EnginePeer{true, derBSchema, SimTime{0ms}};

    // Deliberately does NOT override derived_participants_for_source() to verify ScenarioEngine
    // protects unrelated healthy-before-P derived participants even with minimal evaluators.
    StatefulTestDerivedEvaluator eval;
    eval.derived_names = {"DerivedA", "DerivedB"};
    eval.source_parts = {"Engine", "Dashboard"};
    eval.source_vars = {"Engine.engine.speed", "Dashboard.dash.mode"};
    eval.plugins.push_back(StatefulTestDerivedEvaluator::PluginSpec{
        "DerivedA",
        "val",
        "Engine.engine.speed",
        {"Engine.engine.speed"},
        [](const std::vector<double>& xs) { return xs[0]; },
    });
    eval.plugins.push_back(StatefulTestDerivedEvaluator::PluginSpec{
        "DerivedB",
        "val",
        "Dashboard.dash.mode",
        {"Dashboard.dash.mode"},
        [](const std::vector<double>& xs) { return xs[0]; },
    });

    RestartConditionalPort port;
    ScenarioEngine engine(s, 5ms, port);
    engine.set_derived_evaluator(&eval);

    port.on_peer_action = [&](const ScenarioStep& step, bool) -> PeerActionResult {
        if (step.kind == StepKind::Stop)
        {
            return PeerActionResult::success();
        }
        engine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{30ms}});
        engine.sample(engIdx, make_engine_snap(SimTime{30ms}, 100.0, 0, 1));
        return PeerActionResult::success();
    };

    auto make_helper_snap = [](SimTime at, std::int64_t flag, std::int64_t cmd, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = at;
        snap->sequence = seq;
        snap->values = {flag, cmd};
        return snap;
    };

    engine.begin(initPeers);
    engine.sample(engIdx, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
    std::uint64_t dashSeq = 0;
    std::uint64_t helperSeq = 0;
    bool settledAt40 = false;
    for (int ms = 0; ms <= 60 && !engine.over(); ms += 5)
    {
        const SimTime p{std::chrono::milliseconds(ms)};
        if (ms < 40)
        {
            engine.sample(dashIdx, make_dash_snap(p, 10, 0, ++dashSeq));
            engine.sample(helperIdx, make_helper_snap(p, 0, 5, ++helperSeq));
        }
        else if (ms > 40)
        {
            engine.sample(helperIdx, make_helper_snap(p, 1, 77, ++helperSeq));
        }
        const auto req = engine.tick_begin(p);
        if (req)
        {
            if (ms == 40)
            {
                settledAt40 = true;
                // Dashboard disconnects at t == 40 ms while Helper settles flag=1 at 40 ms.
                engine.peer_disconnected(dashIdx, SimTime{40ms});
                engine.sample(helperIdx, make_helper_snap(SimTime{40ms}, 1, 5, ++helperSeq));
            }
            (void)engine.tick_after_settle(p);
        }
    }

    CHECK(settledAt40);
    const ScenarioRun& run = engine.run();
    CHECK(run.status == ScenarioStatus::Passed);
    CHECK(run.steps[4].status == StepStatus::Passed);
    CHECK(run.steps[4].issued);
    CHECK(run.steps[4].condition != nullptr);
    CHECK(run.steps[4].condition->matched);
    CHECK(run.steps[4].condition->evaluated_at == SimTime{40ms});
    CHECK_EQ(run.steps[4].condition->samples.size(), std::size_t{2});
    CHECK(run.steps[4].condition->samples[0].variable == "Engine.engine.speed");
    CHECK_EQ(run.steps[4].condition->samples[0].generation, std::uint64_t{2});
    CHECK(run.steps[4].condition->samples[0].sample == SimTime{30ms});
    CHECK(run.steps[4].condition->samples[0].value == std::optional<control::Value>(100.0));
    CHECK(run.steps[4].condition->samples[1].variable == "DerivedB.val");
    CHECK(run.steps[4].condition->samples[1].sample == SimTime{35ms});
    CHECK(run.steps[4].condition->samples[1].value == std::optional<control::Value>(10.0));

    // Subcase: When a dependent derived participant (Derived) reads BOTH Engine and Dashboard,
    // and Dashboard disconnects at t == 40 ms during tick_after_settle(40 ms), the after_ms: 0
    // conditional set at P = 40 ms succeeds on < 40 ms state (110 @ 30 ms) while live Derived is
    // reconciled to invalidated at 40 ms so a subsequent check at P' = 45 ms fails closed.
    {
        ScenarioCatalog depCat = restart_conditional_catalog();
        depCat.push_back(CatalogParticipant{"Helper", "", 5ms, {helperFlag, helperCmd}});
        depCat.push_back(CatalogParticipant{"Derived", "", 10ms, {valVar}});

        const DerivedManifestRead depMr = read_derived_manifest(
            R"({
              "vehicle_sil_derived": 1,
              "plugins": [{
                "id": "sum_dep",
                "plugin": "sum",
                "participant": "Derived",
                "step_ms": 10,
                "trigger": "Engine.engine.speed",
                "inputs": ["Engine.engine.speed", "Dashboard.dash.mode"],
                "outputs": ["val"]
              }]
            })",
            "derived_dep_disc.json");
        CHECK(depMr.findings.empty());
        CHECK(depMr.manifest.has_value());
        ScenarioContext depCtx;
        depCtx.derived_manifest = &*depMr.manifest;

        const ScenarioRead depSr = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  Helper.cmd: { dither: { triangle: { amplitude: 1, period_ms: 20 } } }\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Helper.cmd: 5 }\n"
            "  - at_ms: 10\n"
            "    stop: Engine\n"
            "  - after_ms: 25\n"
            "    expect: { Helper.flag: 1 }\n"
            "  - after_ms: 0\n"
            "    start: Engine\n"
            "  - after_ms: 0\n"
            "    if: { Derived.val: 110 }\n"
            "    set: { Helper.cmd: 77 }\n"
            "  - after_ms: 5\n"
            "    if: { Derived.val: { ge: 0 } }\n"
            "    set: { Helper.cmd: 88 }\n",
            depCat, depCtx);
        CHECK(depSr.scenario.has_value());
        const Scenario& depS = *depSr.scenario;

        const std::size_t dEng = participant_index(depS, "Engine");
        const std::size_t dDash = participant_index(depS, "Dashboard");
        const std::size_t dHelper = participant_index(depS, "Helper");
        const std::size_t dDer = participant_index(depS, "Derived");

        std::vector<EnginePeer> dPeers(depS.participants.size());
        dPeers[dEng] = EnginePeer{true, engineSchema, SimTime{0ms}};
        dPeers[dDash] = EnginePeer{true, dashSchema, SimTime{0ms}};
        dPeers[dHelper] = EnginePeer{true, helperSchema, SimTime{0ms}};
        dPeers[dDer] = EnginePeer{true, derASchema, SimTime{0ms}};

        StatefulTestDerivedEvaluator depEval;
        depEval.derived_names = {"Derived"};
        depEval.source_parts = {"Engine", "Dashboard"};
        depEval.source_vars = {"Engine.engine.speed", "Dashboard.dash.mode"};
        depEval.plugins.push_back(StatefulTestDerivedEvaluator::PluginSpec{
            "Derived",
            "val",
            "Engine.engine.speed",
            {"Engine.engine.speed", "Dashboard.dash.mode"},
            [](const std::vector<double>& xs) { return xs[0] + xs[1]; },
        });

        RestartConditionalPort depPort;
        ScenarioEngine depEngine(depS, 5ms, depPort);
        depEngine.set_derived_evaluator(&depEval);

        depPort.on_peer_action = [&](const ScenarioStep& step, bool) -> PeerActionResult {
            if (step.kind == StepKind::Stop)
            {
                return PeerActionResult::success();
            }
            depEngine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{30ms}});
            depEngine.sample(dEng, make_engine_snap(SimTime{30ms}, 100.0, 0, 1));
            return PeerActionResult::success();
        };

        depEngine.begin(dPeers);
        depEngine.sample(dEng, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
        std::uint64_t dDashSeq = 0;
        std::uint64_t dHelperSeq = 0;
        bool dSettledAt40 = false;
        for (int ms = 0; ms <= 60 && !depEngine.over(); ms += 5)
        {
            const SimTime p{std::chrono::milliseconds(ms)};
            if (ms < 40)
            {
                depEngine.sample(dDash, make_dash_snap(p, 10, 0, ++dDashSeq));
                depEngine.sample(dHelper, make_helper_snap(p, 0, 5, ++dHelperSeq));
            }
            else if (ms > 40)
            {
                depEngine.sample(dHelper, make_helper_snap(p, 1, 77, ++dHelperSeq));
            }
            const auto req = depEngine.tick_begin(p);
            if (req)
            {
                if (ms == 40)
                {
                    dSettledAt40 = true;
                    depEngine.peer_disconnected(dDash, SimTime{40ms});
                    depEngine.sample(dHelper, make_helper_snap(SimTime{40ms}, 1, 5, ++dHelperSeq));
                }
                (void)depEngine.tick_after_settle(p);
            }
        }

        CHECK(dSettledAt40);
        const ScenarioRun& dRun = depEngine.run();
        CHECK(dRun.status == ScenarioStatus::Failed);
        CHECK(dRun.steps[4].status == StepStatus::Passed);
        CHECK(dRun.steps[4].issued);
        CHECK(dRun.steps[4].condition != nullptr);
        CHECK(dRun.steps[4].condition->matched);
        CHECK(dRun.steps[4].condition->samples[0].sample == SimTime{30ms});
        CHECK(dRun.steps[4].condition->samples[0].value == std::optional<control::Value>(110.0));
        // Step 5 (P' = 45 ms) MUST fail closed because Dashboard disconnected at 40 ms -> Derived invalidated!
        CHECK(dRun.steps[5].status == StepStatus::Failed);
        CHECK(!dRun.steps[5].issued);
        CHECK(dRun.steps[5].condition != nullptr);
        CHECK(!dRun.steps[5].condition->matched);
        CHECK(dRun.steps[5].message.find("derived variable invalid at 40 ms") != std::string::npos);
        CHECK(dRun.steps[5].message.find("disconnected") == std::string::npos);
    }
}

TEST_CASE(scenario_if_after_start_shared_derived_participant_updates_started_output_and_preserves_sibling_before_p)
{
    using control::Causality;
    using control::ValueType;

    ScenarioCatalog cat = restart_conditional_catalog();
    // Use 10 ms step on Dashboard to match shared Derived step_ms=10 cleanly on grid.
    cat[1].step = 10ms;

    control::VariableInfo engRatio;
    engRatio.name = "eng_ratio";
    engRatio.type = ValueType::Real;
    engRatio.causality = Causality::Output;

    control::VariableInfo dashRatio;
    dashRatio.name = "dash_ratio";
    dashRatio.type = ValueType::Real;
    dashRatio.causality = Causality::Output;

    cat.push_back(CatalogParticipant{"Derived", "", 10ms, {engRatio, dashRatio}});

    const auto engineSchema = cat[0].variables;
    const auto dashSchema = cat[1].variables;
    const auto derivedSchema = cat[2].variables;

    const DerivedManifestRead mr = read_derived_manifest(
        R"({
          "vehicle_sil_derived": 1,
          "plugins": [
            {
              "id": "p_eng",
              "plugin": "pass_eng",
              "participant": "Derived",
              "step_ms": 10,
              "trigger": "Engine.engine.speed",
              "inputs": ["Engine.engine.speed"],
              "outputs": ["eng_ratio"]
            },
            {
              "id": "p_dash",
              "plugin": "pass_dash",
              "participant": "Derived",
              "step_ms": 10,
              "trigger": "Dashboard.dash.mode",
              "inputs": ["Dashboard.dash.mode"],
              "outputs": ["dash_ratio"]
            }
          ]
        })",
        "shared_derived.json");
    CHECK(mr.findings.empty());
    CHECK(mr.manifest.has_value());
    ScenarioContext ctx;
    ctx.derived_manifest = &*mr.manifest;

    const ScenarioRead sr = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "inputs:\n"
        "  Dashboard.dash.cmd: { dither: { triangle: { amplitude: 1, period_ms: 20 } } }\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set: { Dashboard.dash.cmd: 5 }\n"
        "  - at_ms: 10\n"
        "    stop: Engine\n"
        "  - after_ms: 25\n"
        "    expect: { Dashboard.dash.mode: 99 }\n"
        "  - after_ms: 0\n"
        "    start: Engine\n"
        "  - after_ms: 0\n"
        "    if:\n"
        "      Derived.eng_ratio: 100\n"
        "      Derived.dash_ratio: 10\n"
        "    set: { Dashboard.dash.cmd: 77 }\n"
        "  - after_ms: 5\n"
        "    if:\n"
        "      Derived.eng_ratio: 200\n"
        "      Derived.dash_ratio: 99\n"
        "    set: { Dashboard.dash.cmd: 88 }\n",
        cat, ctx);
    CHECK(sr.scenario.has_value());
    const Scenario& s = *sr.scenario;

    const std::size_t engIdx = participant_index(s, "Engine");
    const std::size_t dashIdx = participant_index(s, "Dashboard");
    const std::size_t derIdx = participant_index(s, "Derived");

    std::vector<EnginePeer> initPeers(s.participants.size());
    initPeers[engIdx] = EnginePeer{true, engineSchema, SimTime{0ms}};
    initPeers[dashIdx] = EnginePeer{true, dashSchema, SimTime{0ms}};
    initPeers[derIdx] = EnginePeer{true, derivedSchema, SimTime{0ms}};

    StatefulTestDerivedEvaluator eval;
    eval.derived_names = {"Derived"};
    eval.source_parts = {"Engine", "Dashboard"};
    eval.source_vars = {"Engine.engine.speed", "Dashboard.dash.mode"};
    eval.plugins.push_back(StatefulTestDerivedEvaluator::PluginSpec{
        "Derived",
        "eng_ratio",
        "Engine.engine.speed",
        {"Engine.engine.speed"},
        [](const std::vector<double>& xs) { return xs[0]; },
    });
    eval.plugins.push_back(StatefulTestDerivedEvaluator::PluginSpec{
        "Derived",
        "dash_ratio",
        "Dashboard.dash.mode",
        {"Dashboard.dash.mode"},
        [](const std::vector<double>& xs) { return xs[0]; },
    });

    RestartConditionalPort port;
    port.applied_at_for = [](const std::string& peer, SimTime at) -> SimTime {
        if (peer == "Dashboard")
        {
            const std::int64_t ns = to_ns(at);
            const std::int64_t step_ns = 10'000'000;
            const std::int64_t rem = ns % step_ns;
            return rem == 0 ? at : SimTime{SimDuration{ns + (step_ns - rem)}};
        }
        return at;
    };
    ScenarioEngine engine(s, 5ms, port);
    engine.set_derived_evaluator(&eval);

    port.on_peer_action = [&](const ScenarioStep& step, bool) -> PeerActionResult {
        if (step.kind == StepKind::Stop)
        {
            return PeerActionResult::success();
        }
        engine.peer_started("Engine", EnginePeer{true, engineSchema, SimTime{30ms}});
        engine.sample(engIdx, make_engine_snap(SimTime{30ms}, 100.0, 0, 1));
        engine.sample(engIdx, make_engine_snap(SimTime{40ms}, 200.0, 0, 2));
        return PeerActionResult::success();
    };

    engine.begin(initPeers);
    engine.sample(engIdx, make_engine_snap(SimTime{0ms}, 50.0, 0, 1));
    std::uint64_t dashSeq = 0;
    bool settledAt40 = false;
    for (int ms = 0; ms <= 60 && !engine.over(); ms += 5)
    {
        const SimTime p{std::chrono::milliseconds(ms)};
        if (ms % 10 == 0 && ms < 40)
        {
            engine.sample(dashIdx, make_dash_snap(p, 10, 5, ++dashSeq));
        }
        else if (ms % 10 == 0 && ms > 40)
        {
            engine.sample(dashIdx, make_dash_snap(p, 99, 77, ++dashSeq));
        }
        const auto req = engine.tick_begin(p);
        if (req)
        {
            if (ms == 40)
            {
                settledAt40 = true;
                // Dashboard settles 99 @ 40 ms BEFORE start: Engine runs inside tick_after_settle(40 ms),
                // advancing sibling Derived.dash_ratio to 99 @ 40 ms and sampling_[Derived] to 40 ms.
                engine.sample(dashIdx, make_dash_snap(SimTime{40ms}, 99, 5, ++dashSeq));
            }
            (void)engine.tick_after_settle(p);
        }
    }

    CHECK(settledAt40);
    const ScenarioRun& run = engine.run();
    CHECK(run.status == ScenarioStatus::Passed);
    // Step 4 (P = 40 ms): Derived.eng_ratio reads gen 2 Engine (100 @ 30 ms) while sibling
    // Derived.dash_ratio preserves strictly < 40 ms value (10 @ 30 ms), never leaking 99 @ 40 ms.
    CHECK(run.steps[4].status == StepStatus::Passed);
    CHECK(run.steps[4].issued);
    CHECK(run.steps[4].condition != nullptr);
    CHECK(run.steps[4].condition->matched);
    CHECK(run.steps[4].condition->evaluated_at == SimTime{40ms});
    CHECK_EQ(run.steps[4].condition->samples.size(), std::size_t{2});
    CHECK(run.steps[4].condition->samples[0].variable == "Derived.eng_ratio");
    CHECK(run.steps[4].condition->samples[0].sample == SimTime{30ms});
    CHECK(run.steps[4].condition->samples[0].value == std::optional<control::Value>(100.0));
    CHECK(run.steps[4].condition->samples[1].variable == "Derived.dash_ratio");
    CHECK(run.steps[4].condition->samples[1].sample == SimTime{30ms});
    CHECK(run.steps[4].condition->samples[1].value == std::optional<control::Value>(10.0));
    // Step 5 (P' = 45 ms): live sampling_[Derived] must NOT have regressed from 40 ms, and both
    // outputs at 40 ms (eng_ratio = 200, dash_ratio = 99) are cleanly visible strictly < 45 ms.
    CHECK(run.steps[5].status == StepStatus::Passed);
    CHECK(run.steps[5].issued);
    CHECK(run.steps[5].condition != nullptr);
    CHECK(run.steps[5].condition->matched);
    CHECK(run.steps[5].condition->evaluated_at == SimTime{45ms});
    CHECK(run.steps[5].condition->samples[0].sample == SimTime{40ms});
    CHECK(run.steps[5].condition->samples[0].value == std::optional<control::Value>(200.0));
    CHECK(run.steps[5].condition->samples[1].sample == SimTime{40ms});
    CHECK(run.steps[5].condition->samples[1].value == std::optional<control::Value>(99.0));
}


