// SPDX-License-Identifier: MIT
//
// Limited conditional `set` (`if:`): strict-<P read boundary, settle/arrival-order invariance,
// fail-closed missing/T=0/P=0/post-restart evidence, true/false write & ramp-base preservation,
// and mandatory explicit `check` rejection on `template` calls and all non-`set` actions.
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
