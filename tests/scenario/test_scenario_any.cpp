// SPDX-License-Identifier: MIT
//
// Single-layer `any:` in `expect` and `wait_until`: syntax & static rejections, absent/variant
// step skipping, 3-state branch evaluation (Unhealthy / True / False), both branch orders
// ([True, Unhealthy] and [Unhealthy, True]), hold_for_ms handoff/failure/disconnect,
// wait_until/within_ms pass/timeout/restart generation bump, and stopped ECU rejection.
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <initializer_list>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <utility>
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

class DummyPort : public ScenarioPort
{
public:
    std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return ++ticket_; }
    void settle() override {}
    std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
    std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }

    PeerActionResult peer_action(const ScenarioStep&, bool) override { return PeerActionResult::success(); }

private:
    std::uint64_t ticket_ = 0;
};

std::shared_ptr<const control::Snapshot> make_snapshot(SimTime t, std::uint64_t seq, std::int64_t level,
                                                       double ratio = 0.0, std::int64_t mode = 0, bool lamp = false,
                                                       double speed = 0.0)
{
    auto snap = std::make_shared<control::Snapshot>();
    snap->time = t;
    snap->sequence = seq;
    // Matches model_variables() order: level, gain, mode, lamp, ratio, level_changed_at_ms, gain_at_0, pulse, body.speed
    snap->values = {
        control::Value{level},
        control::Value{std::int64_t{0}},
        control::Value{mode},
        control::Value{lamp},
        control::Value{ratio},
        control::Value{std::int64_t{-1}},
        control::Value{std::int64_t{-1}},
        control::Value{false},
        control::Value{speed},
    };
    return snap;
}

std::vector<EnginePeer> make_peers(const Scenario& s, std::optional<SimTime> body_first = SimTime{},
                                   std::optional<SimTime> door_first = SimTime{}, bool body_connected = true,
                                   bool door_connected = true)
{
    std::vector<EnginePeer> peers;
    for (const ScenarioParticipant& p : s.participants)
    {
        EnginePeer ep;
        ep.schema = model_variables();
        if (p.name == "Body")
        {
            ep.connected = body_connected;
            ep.first_step = body_first;
        }
        else if (p.name == "Door")
        {
            ep.connected = door_connected;
            ep.first_step = door_first;
        }
        else
        {
            ep.connected = true;
            ep.first_step = SimTime{};
        }
        peers.push_back(std::move(ep));
    }
    return peers;
}

void check_failure_conditions(const TimelineRecord& record, std::initializer_list<TimelineFailedCondition> expected)
{
    CHECK(record.failures()[0].has_value());
    const auto& conditions = record.failures()[0]->conditions;
    CHECK_EQ(conditions.size(), expected.size());
    std::size_t index = 0;
    for (const auto& condition : expected)
    {
        const auto& actual = conditions[index++];
        CHECK_EQ(actual.condition, condition.condition);
        CHECK(actual.value == condition.value);
        CHECK(actual.sample == condition.sample);
    }
}

} // namespace

TEST_CASE(scenario_any_syntax_static_rejections_and_skip_rules)
{
    // Valid forms: point expect, hold_for_ms, within_ms, wait_until, same-variable 2-branch,
    // enum shorthand, ne, near+tolerance, ${param} in values/tolerance, and inside repeat.
    const Scenario s = read(
        "vehicle_sil_scenario: 2\n"
        "params: { low: 10, high: 20, tol: 0.5 }\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    expect:\n"
        "      any:\n"
        "        - Body.level: { lt: \"${low}\" }\n"
        "        - Body.level: { gt: \"${high}\" }\n"
        "  - after_ms: 10\n"
        "    expect:\n"
        "      any:\n"
        "        - Body.mode: off\n"
        "        - Body.mode: on\n"
        "    hold_for_ms: 30\n"
        "  - wait_until:\n"
        "      any:\n"
        "        - Body.ratio: { near: 0.5, tolerance: \"${tol}\" }\n"
        "        - Door.lamp: { ne: false }\n"
        "    timeout_ms: 100\n"
        "  - after_ms: 10\n"
        "    repeat: 2\n"
        "    steps:\n"
        "      - expect:\n"
        "          any:\n"
        "            - Body.level: 0\n"
        "            - Door.level: 10\n"
        "        within_ms: 20\n");

    CHECK_EQ(s.steps.size(), std::size_t{5});
    for (const ScenarioStep& step : s.steps)
    {
        CHECK(step.condition_combinator == ConditionCombinator::Any);
        CHECK_EQ(step.conditions.size(), std::size_t{2});
    }
    CHECK(s.steps[0].text == "expect any(Body.level lt 10 or Body.level gt 20)");
    CHECK(s.steps[1].text == "expect any(Body.mode eq off (0) or Body.mode eq on (1)) (for 30 ms)");
    CHECK(s.steps[2].text == "wait_until any(Body.ratio near 0.5 (tolerance 0.5) or Door.lamp ne false) (timeout 100 ms)");

    // Implicit AND keeps ConditionCombinator::All and identical text.
    const Scenario and_s = read(kHead + "  - expect: { Body.level: { ge: 10 }, Door.level: 5 }\n");
    CHECK(and_s.steps[0].condition_combinator == ConditionCombinator::All);
    CHECK(and_s.steps[0].text == "expect Body.level ge 10; Door.level eq 5");

    const auto check_rejected = [](const std::string& yaml, const std::string& expected_substr) {
        const ScenarioRead r = read_scenario(yaml, catalog());
        CHECK(!r.scenario.has_value());
        const std::string msg = lines(r.findings);
        if (msg.find(expected_substr) == std::string::npos)
        {
            throw unit::Failure("expected error containing '" + expected_substr + "', got:\n" + msg);
        }
        // Standalone check must also reject all static syntax violations!
        const ScenarioRead rs = check_scenario_standalone(yaml);
        CHECK(!rs.scenario.has_value());
    };

    // 1. samples: as_sent rejected
    check_rejected("vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n  - expect:\n      any:\n        - Body.level: 1\n",
                   "requires samples: every_step");
    // 2. sibling variable key mixed with any:
    check_rejected(kHead + "  - expect:\n      any:\n        - Body.level: 1\n      Door.level: 2\n",
                   "cannot be combined with sibling key");
    // 3. empty any: []
    check_rejected(kHead + "  - expect: { any: [] }\n", "must be a non-empty list");
    // 4. non-sequence any: {...} and scalar
    check_rejected(kHead + "  - expect: { any: { Body.level: 1 } }\n", "must be a non-empty list");
    check_rejected(kHead + "  - expect: { any: 1 }\n", "must be a non-empty list");
    // 5. nested any: / all: / not:
    check_rejected(kHead + "  - expect:\n      any:\n        - any:\n            - Body.level: 1\n",
                   "nested 'any:' is not allowed");
    check_rejected(kHead + "  - expect:\n      any:\n        - all:\n            - Body.level: 1\n",
                   "nested 'all:' is not allowed");
    check_rejected(kHead + "  - expect:\n      any:\n        - not: { Body.level: 1 }\n",
                   "nested 'not:' is not allowed");
    check_rejected(kHead + "  - expect:\n      any:\n        - Body.level: { any: [1] }\n",
                   "nested 'any:' is not allowed");
    // 6. multi-key item
    check_rejected(kHead + "  - expect:\n      any:\n        - { Body.level: 1, Door.level: 2 }\n",
                   "must contain exactly one variable");
    // 7. multiple comparison operators inside one item
    check_rejected(kHead + "  - expect:\n      any:\n        - Body.level: { ge: 10, le: 20 }\n",
                   "only one comparison operator");
    // 8. availability: inside any:
    check_rejected(kHead + "  - expect:\n      any:\n        - Body.level: { availability: active }\n",
                   "availability is not supported inside any:");
    check_rejected(kHead + "  - expect:\n      any:\n        - Body.level: { eq: 1, availability: active }\n",
                   "availability is not supported inside any:");
    // 8b. transition: inside any: (literal, ${param}, wait_until, repeat, template) and same-step mix
    check_rejected(kHead + "  - expect:\n      any:\n        - Body.level: { transition: changed }\n",
                   "transition is not supported inside any:");
    check_rejected(kHead + "  - expect:\n      any:\n        - Door.lamp: { transition: rising }\n",
                   "transition is not supported inside any:");
    check_rejected(kHead + "  - wait_until:\n      any:\n        - Door.lamp: { transition: falling }\n    timeout_ms: 50\n",
                   "transition is not supported inside any:");
    check_rejected(
        "vehicle_sil_scenario: 2\nparams: { tr: changed }\nsteps:\n  - expect:\n      any:\n        - Body.level: { transition: \"${tr}\" }\n",
        "transition is not supported inside any:");
    check_rejected(
        kHead + "  - repeat: 2\n    steps:\n      - expect:\n          any:\n            - Door.lamp: { transition: rising }\n",
        "transition is not supported inside any:");
    check_rejected(
        kHead + "  - expect:\n      any:\n        - Body.level: { lt: 10 }\n      Door.lamp: { transition: rising }\n",
        "cannot be combined with sibling key 'Door.lamp'");
    {
        ScenarioContext tctx;
        tctx.read_file = [](const std::string&, std::string&) -> std::optional<std::string> {
            return std::string(
                "vehicle_sil_scenario_template: 2\n"
                "parameters: { tr: { type: string, default: rising } }\n"
                "steps:\n"
                "  - expect:\n"
                "      any:\n"
                "        - Door.lamp: { transition: \"${tr}\" }\n");
        };
        const ScenarioRead r = read_scenario(
            kHead + "  - template: tpl_any_transition.yaml\n", catalog(), tctx);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.code == "scenario-any" && f.message.find("transition is not supported inside any:") != std::string::npos;
        }));
    }
    // 9. RHS variable comparison { variable: ... } inside any:
    check_rejected(kHead + "  - expect:\n      any:\n        - Body.level: { variable: Door.level }\n",
                   "variable comparison ({ variable: ... }) is not supported inside any:");
    check_rejected(kHead + "  - expect:\n      any:\n        - Body.level: { eq: { variable: Door.level } }\n",
                   "variable comparison ({ variable: ... }) is not supported inside any:");
    // 10. any: on expect beside ramp and wave
    check_rejected(kHead + "  - ramp: { Body.level: { from: 0, to: 10, over_ms: 20 } }\n    expect:\n      any:\n        - Body.level: { ge: 0 }\n",
                   "is not supported in expect beside ramp");
    check_rejected(kHead + "  - wave: { Body.level: { pulse: { value: 5, width_ms: 20 } } }\n    expect:\n      any:\n        - Body.level: { ge: 0 }\n",
                   "is not supported in expect beside wave");

    // 10b. any: inside conditional set `if:` (top-level and parallel branch)
    check_rejected(kHead + "  - at_ms: 20\n    if:\n      any:\n        - Body.level: { ge: 10 }\n    set: { Body.level: 5 }\n",
                   "only supported in standalone expect and wait_until");
    check_rejected(
        kHead + "  - at_ms: 20\n    parallel:\n      branches:\n        - steps:\n            - if:\n                any:\n                  - Body.level: { ge: 10 }\n              set: { Body.level: 5 }\n",
        "only supported in standalone expect and wait_until");

    // 11. Absent variable skips the ENTIRE step (both orders: [present, absent] and [absent, present]).
    {
        const ScenarioCatalog cat = catalog_without_boost();
        const ScenarioRead r1 = read_scenario(
            kHead + "  - expect:\n      any:\n        - Body.level: 10\n        - Body.boost: 1\n", cat);
        CHECK(r1.scenario.has_value());
        CHECK_EQ(r1.skipped, std::size_t{1});
        CHECK(!r1.scenario->steps[0].skipped.empty());
        CHECK(r1.scenario->steps[0].conditions.empty());

        const ScenarioRead r2 = read_scenario(
            kHead + "  - expect:\n      any:\n        - Body.boost: 1\n        - Body.level: 10\n", cat);
        CHECK(r2.scenario.has_value());
        CHECK_EQ(r2.skipped, std::size_t{1});
        CHECK(!r2.scenario->steps[0].skipped.empty());
        CHECK(r2.scenario->steps[0].conditions.empty());
    }

    // 12. Variant-disabled participant skips the ENTIRE step.
    {
        ScenarioCatalog cat = catalog();
        cat[1].not_in_variant = true; // Door left out by variant
        const ScenarioRead r = read_scenario(
            kHead + "  - expect:\n      any:\n        - Body.level: 10\n        - Door.level: 20\n", cat);
        CHECK(r.scenario.has_value());
        CHECK_EQ(r.skipped, std::size_t{1});
        CHECK(!r.scenario->steps[0].skipped.empty());
        CHECK(r.scenario->steps[0].conditions.empty());
    }
}

TEST_CASE(scenario_any_same_variable_pass_and_fail_all_branches_recorded)
{
    const std::string yaml =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    expect:\n"
        "      any:\n"
        "        - Body.level: { lt: 10 }\n"
        "        - Body.level: { gt: 20 }\n";
    const Scenario s = read(yaml);

    // Branch 0 true (5 < 10) -> PASS
    {
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 5));
        eng.sample(0, make_snapshot(at(10ms), 2, 5));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }
    // Branch 1 true (25 > 20) -> PASS
    {
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 25));
        eng.sample(0, make_snapshot(at(10ms), 2, 25));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }
    // Both false (15) -> FAIL recording BOTH condition indices 0 and 1!
    {
        DummyPort port;
        TimelineRecord rec(s);
        ScenarioEngine eng(s, 10ms, port, {}, &rec);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 15));
        eng.sample(0, make_snapshot(at(10ms), 2, 15));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        const auto& st = eng.run().steps[0];
        CHECK(st.status == StepStatus::Failed);
        CHECK_EQ(st.failed_line, std::size_t{0}); // All branches failed -> step line, not branch 0 line
        check_text(st.message, "not true at 10 ms: none of the any: conditions held: "
                               "Body.level lt 10 (line 6), but it was 15 (its sample of 10 ms); "
                               "Body.level gt 20 (line 7), but it was 15 (its sample of 10 ms)");
        CHECK(st.failure.has_value());
        CHECK_EQ(st.failure->conditions.size(), std::size_t{2});
        CHECK(st.failure->conditions[0].condition == std::optional<std::size_t>{0});
        CHECK(st.failure->conditions[1].condition == std::optional<std::size_t>{1});
        check_failure_conditions(rec, {{0, std::int64_t{15}, at(10ms)}, {1, std::int64_t{15}, at(10ms)}});
    }
}

TEST_CASE(scenario_any_true_never_hides_unhealthy_in_both_orders)
{
    const std::string order_tf =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    expect:\n"
        "      any:\n"
        "        - Body.ratio: { gt: 0.5 }\n"
        "        - Door.ratio: { gt: 0.5 }\n";
    const std::string order_ft =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    expect:\n"
        "      any:\n"
        "        - Door.ratio: { gt: 0.5 }\n"
        "        - Body.ratio: { gt: 0.5 }\n";

    // Test both orders where Body is True (ratio = 0.8) and Door is Unhealthy!
    // Include a trailing peer action so `superseded()` discriminates disconnect-only vs independent failures.
    const std::string order_tf_peer = order_tf + "  - after_ms: 100\n    stop: Door\n";
    const std::string order_ft_peer = order_ft + "  - after_ms: 100\n    stop: Door\n";
    for (int ord = 0; ord < 2; ++ord)
    {
        const Scenario s = read(ord == 0 ? order_tf : order_ft);
        const Scenario s_peer = read(ord == 0 ? order_tf_peer : order_ft_peer);
        const std::size_t body_p = s.participants[0].name == "Body" ? 0 : 1;
        const std::size_t door_p = 1 - body_p;
        const std::size_t door_cond_idx = (ord == 0) ? 1 : 0;
        const std::size_t door_line = (ord == 0) ? 7 : 6;
        const std::string door_failure =
            "not true at 10 ms: Door.ratio gt 0.5 (line " + std::to_string(door_line) + "), but ";

        // A. Missing sample under every_step -> Incomplete (never Passed)
        {
            DummyPort port;
            ScenarioEngine eng(s, 10ms, port);
            eng.begin(make_peers(s));
            eng.sample(body_p, make_snapshot(at(0ms), 1, 0, 0.8));
            eng.sample(door_p, make_snapshot(at(0ms), 1, 0, 0.0));
            eng.sample(body_p, make_snapshot(at(10ms), 2, 0, 0.8));
            // Door misses 10ms sample!
            CHECK(!eng.tick(at(10ms)));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
        }

        // B. Disconnected peer -> Failed recording ONLY disconnected branch, and superseded() -> Incomplete
        {
            DummyPort port;
            TimelineRecord rec(s_peer);
            ScenarioEngine eng(s_peer, 10ms, port, {}, &rec);
            eng.begin(make_peers(s_peer));
            eng.sample(body_p, make_snapshot(at(0ms), 1, 0, 0.8));
            eng.sample(door_p, make_snapshot(at(0ms), 1, 0, 0.0));
            eng.sample(body_p, make_snapshot(at(10ms), 2, 0, 0.8));
            eng.peer_disconnected(door_p, at(10ms));
            CHECK(!eng.tick(at(10ms)));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK_EQ(eng.run().steps[0].failed_line, door_line);
            check_text(eng.run().steps[0].message,
                       door_failure + "it was unavailable (participant 'Door' disconnected at 10 ms)");
            check_failure_conditions(rec, {{door_cond_idx}});
            CHECK(eng.run().steps[0].failure.has_value());
            CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{1});
            CHECK(eng.run().steps[0].failure->conditions[0].condition == std::optional<std::size_t>{door_cond_idx});
            eng.superseded();
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
        }

        // C. Non-finite NaN -> Failed recording ONLY NaN branch, stays Failed under superseded()
        {
            DummyPort port;
            TimelineRecord rec(s_peer);
            ScenarioEngine eng(s_peer, 10ms, port, {}, &rec);
            eng.begin(make_peers(s_peer));
            eng.sample(body_p, make_snapshot(at(0ms), 1, 0, 0.8));
            eng.sample(door_p, make_snapshot(at(0ms), 1, 0, 0.0));
            eng.sample(body_p, make_snapshot(at(10ms), 2, 0, 0.8));
            eng.sample(door_p, make_snapshot(at(10ms), 2, 0, std::numeric_limits<double>::quiet_NaN()));
            CHECK(!eng.tick(at(10ms)));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK_EQ(eng.run().steps[0].failed_line, door_line);
            check_text(eng.run().steps[0].message, door_failure + "it was nan (its sample of 10 ms)");
            check_failure_conditions(rec, {{door_cond_idx}});
            CHECK(eng.run().steps[0].failure.has_value());
            CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{1});
            CHECK(eng.run().steps[0].failure->conditions[0].condition == std::optional<std::size_t>{door_cond_idx});
            eng.superseded();
            CHECK(eng.run().status == ScenarioStatus::Failed);
        }

        // D. Unobserved first_step -> Incomplete (never Passed)
        {
            DummyPort port;
            ScenarioEngine eng(s, 10ms, port);
            eng.begin(make_peers(s, SimTime{}, std::nullopt));
            eng.sample(body_p, make_snapshot(at(0ms), 1, 0, 0.8));
            eng.sample(body_p, make_snapshot(at(10ms), 2, 0, 0.8));
            CHECK(!eng.tick(at(10ms)));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-first-step-unobserved");
        }

        // E. No sample yet (t < first_step) -> Failed (never Passed)
        {
            DummyPort port;
            TimelineRecord rec(s);
            ScenarioEngine eng(s, 10ms, port, {}, &rec);
            eng.begin(make_peers(s, SimTime{}, at(20ms)));
            eng.sample(body_p, make_snapshot(at(0ms), 1, 0, 0.8));
            eng.sample(body_p, make_snapshot(at(10ms), 2, 0, 0.8));
            CHECK(!eng.tick(at(10ms)));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK_EQ(eng.run().steps[0].failed_line, door_line);
            check_text(eng.run().steps[0].message, door_failure + "it had no value yet (no sample of its ECU had arrived)");
            check_failure_conditions(rec, {{door_cond_idx}});
            CHECK(eng.run().steps[0].failure.has_value());
            CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{1});
            CHECK(eng.run().steps[0].failure->conditions[0].condition == std::optional<std::size_t>{door_cond_idx});
        }
    }

    // F. Stopped ECU at bind (has_peer_actions) -> fails immediately with scenario-peer in BOTH orders!
    for (int ord = 0; ord < 2; ++ord)
    {
        const std::string stopped_yaml =
            ord == 0
                ? "vehicle_sil_scenario: 2\nsteps:\n"
                  "  - at_ms: 0\n    expect:\n      any:\n        - Body.level: 0\n        - Door.level: 0\n"
                  "  - after_ms: 10\n    start: Door\n"
                : "vehicle_sil_scenario: 2\nsteps:\n"
                  "  - at_ms: 0\n    expect:\n      any:\n        - Door.level: 0\n        - Body.level: 0\n"
                  "  - after_ms: 10\n    start: Door\n";
        const Scenario s = read(stopped_yaml);
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s, SimTime{}, std::nullopt, true, false));
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-peer");
    }
}

TEST_CASE(scenario_any_hold_for_ms_handoff_all_false_and_disconnect)
{
    const std::string yaml =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    expect:\n"
        "      any:\n"
        "        - Body.level: { ge: 10 }\n"
        "        - Door.level: { ge: 10 }\n"
        "    hold_for_ms: 20\n";
    const Scenario s = read(yaml);

    // 1. Healthy branch handoff: [T, F] at 10ms -> [F, T] at 20ms -> [T, F] at 30ms -> PASS
    {
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 10));
        eng.sample(1, make_snapshot(at(0ms), 1, 0));
        eng.sample(0, make_snapshot(at(10ms), 2, 10));
        eng.sample(1, make_snapshot(at(10ms), 2, 0));
        eng.sample(0, make_snapshot(at(20ms), 3, 0));
        eng.sample(1, make_snapshot(at(20ms), 3, 15));
        eng.sample(0, make_snapshot(at(30ms), 4, 12));
        eng.sample(1, make_snapshot(at(30ms), 4, 0));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(!eng.tick(at(30ms)));
        CHECK(eng.tick(at(40ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].at == at(30ms));
    }

    // 2. Mid-hold all-false at 20ms -> immediate FAIL at 20ms recording both branches
    {
        DummyPort port;
        TimelineRecord rec(s);
        ScenarioEngine eng(s, 10ms, port, {}, &rec);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 10));
        eng.sample(1, make_snapshot(at(0ms), 1, 0));
        eng.sample(0, make_snapshot(at(10ms), 2, 10));
        eng.sample(1, make_snapshot(at(10ms), 2, 0));
        eng.sample(0, make_snapshot(at(20ms), 3, 5));
        eng.sample(1, make_snapshot(at(20ms), 3, 7));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].at == at(20ms));
        check_text(eng.run().steps[0].message, "not true for 20 ms (from 10 ms to 30 ms): at 20 ms "
                                              "none of the any: conditions held: "
                                              "Body.level ge 10 (line 6), but it was 5 (its sample of 20 ms); "
                                              "Door.level ge 10 (line 7), but it was 7 (its sample of 20 ms)");
        check_failure_conditions(rec, {{0, std::int64_t{5}, at(20ms)}, {1, std::int64_t{7}, at(20ms)}});
    }

    // 3. Mid-hold disconnect of Door at 20ms while Body remains True -> immediate FAIL at 20ms
    {
        DummyPort port;
        TimelineRecord rec(s);
        ScenarioEngine eng(s, 10ms, port, {}, &rec);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 10));
        eng.sample(1, make_snapshot(at(0ms), 1, 0));
        eng.sample(0, make_snapshot(at(10ms), 2, 10));
        eng.sample(1, make_snapshot(at(10ms), 2, 0));
        eng.sample(0, make_snapshot(at(20ms), 3, 10));
        eng.peer_disconnected(1, at(20ms));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].at == at(20ms));
        check_text(eng.run().steps[0].message, "not true for 20 ms (from 10 ms to 30 ms): at 20 ms "
                                              "Door.level ge 10 (line 7), but it was unavailable "
                                              "(participant 'Door' disconnected at 20 ms)");
        check_failure_conditions(rec, {{1}});
    }
}

TEST_CASE(scenario_any_wait_until_within_ms_and_restart_generation_bump)
{
    // 1. wait_until passes at first healthy sample where a branch becomes True; preserves first_tick_after_t + tick_.
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    wait_until:\n"
            "      any:\n"
            "        - Body.level: { ge: 10 }\n"
            "        - Door.level: { ge: 10 }\n"
            "    timeout_ms: 50\n");
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 0));
        eng.sample(1, make_snapshot(at(0ms), 1, 0));
        // At 10ms Body=10 (True) but Door disconnected -> MUST NOT pass!
        eng.sample(0, make_snapshot(at(10ms), 2, 10));
        eng.peer_disconnected(1, at(10ms));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(!eng.over());
        // At 20ms Door reconnects with seq 1 (fresh post-restart sample, level=0) while Body=10 -> NOW passes!
        eng.sample(0, make_snapshot(at(20ms), 3, 10));
        eng.sample(1, make_snapshot(at(20ms), 1, 0));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].at == at(20ms));
        CHECK(eng.run().steps[0].end == at(40ms)); // first_tick_after_t (30ms) + tick (10ms)
    }

    // 2. wait_until timeout: all-false records all branches.
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    wait_until:\n"
            "      any:\n"
            "        - Body.level: { lt: 5 }\n"
            "        - Body.level: { gt: 20 }\n"
            "    timeout_ms: 20\n");
        DummyPort port;
        TimelineRecord rec(s);
        ScenarioEngine eng(s, 10ms, port, {}, &rec);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 10));
        eng.sample(0, make_snapshot(at(10ms), 2, 12));
        eng.sample(0, make_snapshot(at(20ms), 3, 15));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-timeout");
        check_text(eng.run().steps[0].message, "timed out at 20 ms (20 ms after 0 ms): none of the any: conditions held: "
                                              "Body.level lt 5 (line 6), but it was 15 (its sample of 20 ms); "
                                              "Body.level gt 20 (line 7), but it was 15 (its sample of 20 ms)");
        check_failure_conditions(rec, {{0, std::int64_t{15}, at(20ms)}, {1, std::int64_t{15}, at(20ms)}});
    }

    // 3. expect + within_ms timeout -> scenario-failed
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    expect:\n"
            "      any:\n"
            "        - Body.level: { lt: 5 }\n"
            "        - Door.level: { gt: 20 }\n"
            "    within_ms: 20\n");
        DummyPort port;
        TimelineRecord rec(s);
        ScenarioEngine eng(s, 10ms, port, {}, &rec);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 10));
        eng.sample(1, make_snapshot(at(0ms), 1, 10));
        eng.sample(0, make_snapshot(at(10ms), 2, 10));
        eng.sample(1, make_snapshot(at(10ms), 2, 10));
        eng.sample(0, make_snapshot(at(20ms), 3, 10));
        eng.sample(1, make_snapshot(at(20ms), 3, 11));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        check_text(eng.run().steps[0].message, "not true at any time within 20 ms (from 0 ms to 20 ms): at the end "
                                              "none of the any: conditions held: "
                                              "Body.level lt 5 (line 6), but it was 10 (its sample of 20 ms); "
                                              "Door.level gt 20 (line 7), but it was 11 (its sample of 20 ms)");
        check_failure_conditions(rec, {{0, std::int64_t{10}, at(20ms)}, {1, std::int64_t{11}, at(20ms)}});
    }

    // 4. ECU stop + start (generation bump) before wait_until: pre-restart sample must NEVER pass!
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    expect: { Body.level: { ge: 0 } }\n"
            "  - after_ms: 10\n"
            "    stop: Door\n"
            "  - after_ms: 10\n"
            "    start: Door\n"
            "  - after_ms: 0\n"
            "    wait_until:\n"
            "      any:\n"
            "        - Body.level: { ge: 10 }\n"
            "        - Door.level: { ge: 99 }\n"
            "    timeout_ms: 50\n");

        class RestartPort : public DummyPort
        {
        public:
            ScenarioEngine* eng = nullptr;
            bool started_rebound = false;
            PeerActionResult peer_action(const ScenarioStep& step, bool) override
            {
                if (step.kind == StepKind::Start && !started_rebound && eng != nullptr)
                {
                    started_rebound = true;
                    EnginePeer restarted;
                    restarted.connected = true;
                    restarted.schema = model_variables();
                    restarted.first_step = std::nullopt; // New generation hasn't stepped yet!
                    eng->peer_started("Door", restarted);
                }
                return PeerActionResult::success();
            }
        };

        RestartPort port;
        ScenarioEngine eng(s, 10ms, port);
        port.eng = &eng;
        eng.begin(make_peers(s));
        // Pre-restart samples: Door=100, Body=20 (both True before restart)
        eng.sample(0, make_snapshot(at(0ms), 1, 20));
        eng.sample(1, make_snapshot(at(0ms), 1, 100));
        // Step through until start: Door completes (peer actions end at now_ + tick_).
        std::int64_t t_ms = 10;
        std::uint64_t body_seq = 1;
        while (!port.started_rebound && t_ms <= 60)
        {
            eng.sample(0, make_snapshot(at(std::chrono::milliseconds(t_ms)), ++body_seq, 20));
            CHECK(!eng.tick(at(std::chrono::milliseconds(t_ms))));
            t_ms += 10;
        }
        CHECK(port.started_rebound);
        // Advance two more ticks with Body=20 (True) while restarted Door has NO post-restart sample yet!
        for (int k = 0; k < 2; ++k)
        {
            eng.sample(0, make_snapshot(at(std::chrono::milliseconds(t_ms)), ++body_seq, 20));
            CHECK(!eng.tick(at(std::chrono::milliseconds(t_ms))));
            CHECK(!eng.over()); // MUST NOT pass on Body=20 or stale Door=100 while restarted Door is unobserved!
            t_ms += 10;
        }
        // Now restarted Door delivers its first post-restart sample (seq=1, level=0) while Body=20!
        const SimTime pass_at = at(std::chrono::milliseconds(t_ms));
        eng.sample(0, make_snapshot(pass_at, ++body_seq, 20));
        eng.sample(1, make_snapshot(pass_at, 1, 0));
        CHECK(!eng.tick(pass_at));
        CHECK(eng.tick(at(std::chrono::milliseconds(t_ms + 10))));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[3].at == pass_at);
    }
}

TEST_CASE(scenario_any_derived_invalid_unobserved_stop_and_restart_never_hidden)
{
    const DerivedManifestRead mr = read_derived_manifest(
        R"({
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "eff_1",
      "plugin": "eff_plugin",
      "participant": "Derived",
      "step_ms": 10,
      "trigger": "Door.level",
      "inputs": ["Door.level"],
      "outputs": ["eff"]
    }
  ]
})",
        "derived.json");
    CHECK(mr.manifest.has_value());

    auto make_derived_var = []() {
        control::VariableInfo info{};
        info.name = "eff";
        info.type = control::ValueType::Real;
        info.causality = control::Causality::Output;
        return info;
    };

    auto make_derived_catalog = [&]() {
        ScenarioCatalog cat = catalog();
        ScenarioCatalog::value_type derived{};
        derived.name = "Derived";
        derived.step = 10ms;
        derived.variables = {make_derived_var()};
        cat.push_back(std::move(derived));
        return cat;
    };

    class TestDerivedEvaluator : public DerivedEvaluator
    {
    public:
        std::vector<std::string> dparts{"Derived"};
        std::vector<std::string> wparts{"Door"};
        std::vector<std::string> wvars{"Door.level"};
        bool force_invalid = false;
        bool hold_unobserved = false;
        bool need_post_restart_sample = false;
        std::uint64_t last_seen_gen = 1;

        const std::vector<std::string>& derived_participant_names() const override { return dparts; }
        const std::vector<std::string>& watched_participants() const override { return wparts; }
        const std::vector<std::string>& watched_variables() const override { return wvars; }

        DerivedEvalResult evaluate(std::int64_t, std::int64_t, const std::vector<DerivedInputSample>& inputs,
                                   std::vector<DerivedOutputValue>& outputs) override
        {
            outputs.clear();
            if (hold_unobserved)
            {
                outputs.push_back(DerivedOutputValue{"Derived", "eff", DerivedOutputState::Held, std::nullopt});
                return DerivedEvalResult{DerivedEvalStatus::Ok, {}, {}, {}, {}};
            }
            bool healthy = !force_invalid && !inputs.empty();
            double val = 0.0;
            if (healthy)
            {
                const DerivedInputSample& s = inputs[0];
                const bool conn = (s.flags & 1u) != 0;
                const bool stopped = (s.flags & 2u) != 0;
                const bool valid = (s.flags & 4u) != 0 && s.value.has_value() && s.sample_ns.has_value();
                if (!conn || stopped || !valid)
                {
                    healthy = false;
                    need_post_restart_sample = true;
                }
                else
                {
                    if (s.gen != last_seen_gen)
                    {
                        last_seen_gen = s.gen;
                        need_post_restart_sample = false;
                    }
                    else if (need_post_restart_sample)
                    {
                        need_post_restart_sample = false;
                    }
                    val = *s.value * 2.0;
                }
            }
            if (!healthy)
            {
                outputs.push_back(DerivedOutputValue{"Derived", "eff", DerivedOutputState::Invalid, std::nullopt});
            }
            else
            {
                outputs.push_back(DerivedOutputValue{"Derived", "eff", DerivedOutputState::NewSample, val});
            }
            return DerivedEvalResult{DerivedEvalStatus::Ok, {}, {}, {}, {}};
        }
    };

    auto make_derived_peers = [&](const Scenario& s) {
        std::vector<EnginePeer> peers;
        for (const ScenarioParticipant& p : s.participants)
        {
            EnginePeer ep;
            if (p.name == "Derived")
            {
                ep.connected = true;
                ep.schema = {make_derived_var()};
                ep.first_step = std::nullopt;
            }
            else
            {
                ep.connected = true;
                ep.schema = model_variables();
                ep.first_step = SimTime{};
            }
            peers.push_back(std::move(ep));
        }
        return peers;
    };

    const ScenarioCatalog cat = make_derived_catalog();
    ScenarioContext derived_ctx;
    derived_ctx.derived_manifest = &*mr.manifest;
    const auto read_derived = [&](const std::string& yaml) -> Scenario {
        const ScenarioRead r = read_scenario(yaml, cat, derived_ctx);
        CHECK(r.scenario.has_value());
        return *r.scenario;
    };
    const auto find_part = [](const Scenario& sc, std::string_view name) -> std::size_t {
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            if (sc.participants[i].name == name)
            {
                return i;
            }
        }
        CHECK(false);
        return sc.participants.size();
    };

    // 1. Point expect: BOTH orders [True_real, Invalid_derived] and [Invalid_derived, True_real] MUST NOT pass!
    for (const bool real_first : {true, false})
    {
        const std::string b_real = "        - Body.level: { ge: 10 }\n";
        const std::string b_der = "        - Derived.eff: { gt: 100 }\n";
        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    expect:\n"
            "      any:\n" +
            (real_first ? (b_real + b_der) : (b_der + b_real));
        const Scenario s = read_derived(yaml);
        const std::size_t body_idx = find_part(s, "Body");
        const std::size_t door_idx = find_part(s, "Door");

        // 1a. Derived emits Invalid while Body.level = 20 (True) -> Failed (never passes!)
        {
            DummyPort port;
            TestDerivedEvaluator eval;
            eval.force_invalid = true;
            ScenarioEngine eng(s, 10ms, port);
            eng.set_derived_evaluator(&eval);
            eng.begin(make_derived_peers(s));
            eng.sample(body_idx, make_snapshot(at(0ms), 1, 20));
            eng.sample(door_idx, make_snapshot(at(0ms), 1, 5));
            CHECK(!eng.tick(at(10ms)));
            eng.sample(body_idx, make_snapshot(at(10ms), 2, 20));
            eng.sample(door_idx, make_snapshot(at(10ms), 2, 5));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].failure.has_value());
            CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{1});
            CHECK(eng.run().steps[0].failure->conditions[0].variable == "Derived.eff");
            CHECK(eng.run().steps[0].message.find("derived variable invalid at 10 ms") != std::string::npos);
            CHECK(eng.run().steps[0].message.find("disconnected") == std::string::npos);
        }

        // 1b. Derived is unobserved (never emitted NewSample) while Body.level = 20 (True) -> Incomplete (never passes!)
        {
            DummyPort port;
            TestDerivedEvaluator eval;
            eval.hold_unobserved = true;
            ScenarioEngine eng(s, 10ms, port);
            eng.set_derived_evaluator(&eval);
            eng.begin(make_derived_peers(s));
            eng.sample(body_idx, make_snapshot(at(0ms), 1, 20));
            eng.sample(door_idx, make_snapshot(at(0ms), 1, 5));
            CHECK(!eng.tick(at(10ms)));
            eng.sample(body_idx, make_snapshot(at(10ms), 2, 20));
            eng.sample(door_idx, make_snapshot(at(10ms), 2, 5));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
        }
    }

    // 2. hold_for_ms: starts healthy (Body=20 True, Derived=10 False), then dependency Door disconnects mid-hold
    //    -> Derived becomes Invalid -> FAILS immediately in BOTH orders!
    for (const bool real_first : {true, false})
    {
        const std::string b_real = "        - Body.level: { ge: 10 }\n";
        const std::string b_der = "        - Derived.eff: { gt: 100 }\n";
        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    expect:\n"
            "      any:\n" +
            (real_first ? (b_real + b_der) : (b_der + b_real)) +
            "    hold_for_ms: 30\n";
        const Scenario s = read_derived(yaml);
        const std::size_t body_idx = find_part(s, "Body");
        const std::size_t door_idx = find_part(s, "Door");

        DummyPort port;
        TestDerivedEvaluator eval;
        ScenarioEngine eng(s, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_derived_peers(s));
        eng.sample(body_idx, make_snapshot(at(0ms), 1, 20));
        eng.sample(door_idx, make_snapshot(at(0ms), 1, 5));
        CHECK(!eng.tick(at(10ms)));
        eng.sample(body_idx, make_snapshot(at(10ms), 2, 20));
        eng.sample(door_idx, make_snapshot(at(10ms), 2, 5));
        CHECK(!eng.tick(at(20ms)));
        // At t=20ms Door disconnects -> Derived emits Invalid while Body stays 20 (True)
        eng.sample(body_idx, make_snapshot(at(20ms), 3, 20));
        eng.peer_disconnected(door_idx, at(20ms));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].at == at(20ms));
        CHECK(eng.run().steps[0].message.find("derived variable invalid at 20 ms") != std::string::npos);
        CHECK(eng.run().steps[0].message.find("disconnected") == std::string::npos);
    }

    // 3. wait_until across dependency stop + restart (Gen 1 -> Gen 2):
    //    Body=20 (True) MUST NOT pass while Door is stopped/restarting and Derived is Invalid;
    //    passes only after Door restarts in Gen 2 and Derived emits fresh NewSample!
    for (const bool real_first : {true, false})
    {
        const std::string b_real = "        - Body.level: { ge: 10 }\n";
        const std::string b_der = "        - Derived.eff: { gt: 100 }\n";
        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    stop: Door\n"
            "  - after_ms: 10\n"
            "    start: Door\n"
            "  - wait_until:\n"
            "      any:\n" +
            (real_first ? (b_real + b_der) : (b_der + b_real)) +
            "    timeout_ms: 60\n";
        const Scenario s = read_derived(yaml);
        const std::size_t body_idx = find_part(s, "Body");
        const std::size_t door_idx = find_part(s, "Door");

        class DerivedRestartPort : public DummyPort
        {
        public:
            ScenarioEngine* eng = nullptr;
            bool restarted = false;
            PeerActionResult peer_action(const ScenarioStep& step, bool) override
            {
                if (step.kind == StepKind::Start && !restarted && eng != nullptr)
                {
                    restarted = true;
                    EnginePeer ep;
                    ep.connected = true;
                    ep.schema = model_variables();
                    ep.first_step = std::nullopt;
                    eng->peer_started("Door", ep);
                }
                return PeerActionResult::success();
            }
        };

        DerivedRestartPort port;
        TestDerivedEvaluator eval;
        ScenarioEngine eng(s, 10ms, port);
        port.eng = &eng;
        eng.set_derived_evaluator(&eval);
        eng.begin(make_derived_peers(s));
        eng.sample(body_idx, make_snapshot(at(0ms), 1, 20));
        eng.sample(door_idx, make_snapshot(at(0ms), 1, 5));

        std::int64_t t_ms = 10;
        std::uint64_t body_seq = 1;
        while (!port.restarted && t_ms <= 60)
        {
            eng.sample(body_idx, make_snapshot(at(std::chrono::milliseconds(t_ms)), ++body_seq, 20));
            CHECK(!eng.tick(at(std::chrono::milliseconds(t_ms))));
            t_ms += 10;
        }
        CHECK(port.restarted);
        // Advance two ticks with Body=20 (True) while Door has NOT emitted a Gen-2 sample yet -> Derived stays Invalid!
        for (int k = 0; k < 2; ++k)
        {
            eng.sample(body_idx, make_snapshot(at(std::chrono::milliseconds(t_ms)), ++body_seq, 20));
            CHECK(!eng.tick(at(std::chrono::milliseconds(t_ms))));
            CHECK(!eng.over());
            t_ms += 10;
        }
        // Now Door delivers its first Gen-2 sample -> Derived emits NewSample(10.0) -> wait_until passes on Body=20!
        const SimTime pass_at = at(std::chrono::milliseconds(t_ms));
        eng.sample(body_idx, make_snapshot(pass_at, ++body_seq, 20));
        eng.sample(door_idx, make_snapshot(pass_at, 1, 5));
        CHECK(!eng.tick(pass_at));
        CHECK(eng.tick(at(std::chrono::milliseconds(t_ms + 10))));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[2].at == pass_at);
    }

    // 4. wait_until timeout while Body=20 (True) and Derived stays Invalid -> NEVER passes!
    {
        const Scenario s = read_derived(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    wait_until:\n"
            "      any:\n"
            "        - Body.level: { ge: 10 }\n"
            "        - Derived.eff: { gt: 100 }\n"
            "    timeout_ms: 20\n");
        const std::size_t body_idx = find_part(s, "Body");
        const std::size_t door_idx = find_part(s, "Door");
        DummyPort port;
        TestDerivedEvaluator eval;
        eval.force_invalid = true;
        ScenarioEngine eng(s, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_derived_peers(s));
        for (int k = 0; k <= 4; ++k)
        {
            const SimTime tk = at(std::chrono::milliseconds(k * 10));
            eng.sample(body_idx, make_snapshot(tk, static_cast<std::uint64_t>(k + 1), 20));
            eng.sample(door_idx, make_snapshot(tk, static_cast<std::uint64_t>(k + 1), 5));
            if (k > 0 && eng.tick(tk))
            {
                break;
            }
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-timeout");
        CHECK(eng.run().steps[0].message.find("derived variable invalid at 30 ms") != std::string::npos);
        CHECK(eng.run().steps[0].message.find("disconnected") == std::string::npos);
    }
}

TEST_CASE(scenario_any_and_transition_coexist_in_separate_steps)
{
    const std::string yaml =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    wait_until: { Door.lamp: { transition: rising } }\n"
        "    timeout_ms: 40\n"
        "  - after_ms: 10\n"
        "    expect:\n"
        "      any:\n"
        "        - Body.level: { lt: 10 }\n"
        "        - Body.level: { gt: 20 }\n";
    const Scenario s = read(yaml);
    CHECK(s.steps[0].condition_combinator == ConditionCombinator::All);
    CHECK(s.steps[0].conditions[0].transition == Transition::Rising);
    CHECK(s.steps[1].condition_combinator == ConditionCombinator::Any);

    const auto part_idx = [&](std::string_view name) -> std::size_t {
        for (std::size_t i = 0; i < s.participants.size(); ++i)
        {
            if (s.participants[i].name == name)
            {
                return i;
            }
        }
        CHECK(false);
        return s.participants.size();
    };
    const std::size_t body_idx = part_idx("Body");
    const std::size_t door_idx = part_idx("Door");

    // 1. Both steps PASS (Door.lamp rises at 20 ms -> wait_until ends at 40 ms -> any: passes at 50 ms on Body=5).
    {
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        for (int k = 0; k <= 7; ++k)
        {
            const SimTime tk = at(std::chrono::milliseconds(k * 10));
            const bool lamp = k >= 2;
            eng.sample(body_idx, make_snapshot(tk, static_cast<std::uint64_t>(k + 1), 5));
            eng.sample(door_idx, make_snapshot(tk, static_cast<std::uint64_t>(k + 1), 0, 0.0, 0, lamp));
            if (k > 0 && eng.tick(tk))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Passed);
    }

    // 2. Transition passes, any: FAILS (Body=15 -> both branches 0 and 1 recorded).
    {
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        for (int k = 0; k <= 7; ++k)
        {
            const SimTime tk = at(std::chrono::milliseconds(k * 10));
            const bool lamp = k >= 2;
            eng.sample(body_idx, make_snapshot(tk, static_cast<std::uint64_t>(k + 1), 15));
            eng.sample(door_idx, make_snapshot(tk, static_cast<std::uint64_t>(k + 1), 0, 0.0, 0, lamp));
            if (k > 0 && eng.tick(tk))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Failed);
        CHECK(eng.run().steps[1].failure.has_value());
        CHECK_EQ(eng.run().steps[1].failure->conditions.size(), std::size_t{2});
        CHECK(eng.run().steps[1].failure->conditions[0].condition == std::optional<std::size_t>{0});
        CHECK(eng.run().steps[1].failure->conditions[1].condition == std::optional<std::size_t>{1});
    }

    // 3. Transition FAILS (Door.lamp never rises -> step 0 times out, step 1 stays NotRun).
    {
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        for (int k = 0; k <= 7; ++k)
        {
            const SimTime tk = at(std::chrono::milliseconds(k * 10));
            eng.sample(body_idx, make_snapshot(tk, static_cast<std::uint64_t>(k + 1), 5));
            eng.sample(door_idx, make_snapshot(tk, static_cast<std::uint64_t>(k + 1), 0, 0.0, 0, false));
            if (k > 0 && eng.tick(tk))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-timeout");
        CHECK(eng.run().steps[1].status == StepStatus::NotRun);
    }
}
