// SPDX-License-Identifier: MIT
//
// Single-layer `any:` in `expect` and `wait_until`: syntax & static rejections, absent/variant
// step skipping, 3-state branch evaluation (Unhealthy / True / False), both branch orders
// ([True, Unhealthy] and [Unhealthy, True]), hold_for_ms handoff/failure/disconnect,
// wait_until/within_ms pass/timeout/restart generation bump, and stopped ECU rejection.
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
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
        CHECK(st.failure.has_value());
        CHECK_EQ(st.failure->conditions.size(), std::size_t{2});
        CHECK(st.failure->conditions[0].condition == std::optional<std::size_t>{0});
        CHECK(st.failure->conditions[1].condition == std::optional<std::size_t>{1});
        CHECK(rec.failures()[0].has_value());
        CHECK_EQ(rec.failures()[0]->conditions.size(), std::size_t{2});
        CHECK_EQ(rec.failures()[0]->conditions[0].condition, std::size_t{0});
        CHECK_EQ(rec.failures()[0]->conditions[1].condition, std::size_t{1});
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
            ScenarioEngine eng(s_peer, 10ms, port);
            eng.begin(make_peers(s_peer));
            eng.sample(body_p, make_snapshot(at(0ms), 1, 0, 0.8));
            eng.sample(door_p, make_snapshot(at(0ms), 1, 0, 0.0));
            eng.sample(body_p, make_snapshot(at(10ms), 2, 0, 0.8));
            eng.peer_disconnected(door_p, at(10ms));
            CHECK(!eng.tick(at(10ms)));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].failure.has_value());
            CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{1});
            CHECK(eng.run().steps[0].failure->conditions[0].condition == std::optional<std::size_t>{door_cond_idx});
            eng.superseded();
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
        }

        // C. Non-finite NaN -> Failed recording ONLY NaN branch, stays Failed under superseded()
        {
            DummyPort port;
            ScenarioEngine eng(s_peer, 10ms, port);
            eng.begin(make_peers(s_peer));
            eng.sample(body_p, make_snapshot(at(0ms), 1, 0, 0.8));
            eng.sample(door_p, make_snapshot(at(0ms), 1, 0, 0.0));
            eng.sample(body_p, make_snapshot(at(10ms), 2, 0, 0.8));
            eng.sample(door_p, make_snapshot(at(10ms), 2, 0, std::numeric_limits<double>::quiet_NaN()));
            CHECK(!eng.tick(at(10ms)));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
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
            ScenarioEngine eng(s, 10ms, port);
            eng.begin(make_peers(s, SimTime{}, at(20ms)));
            eng.sample(body_p, make_snapshot(at(0ms), 1, 0, 0.8));
            eng.sample(body_p, make_snapshot(at(10ms), 2, 0, 0.8));
            CHECK(!eng.tick(at(10ms)));
            CHECK(eng.tick(at(20ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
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
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 10));
        eng.sample(1, make_snapshot(at(0ms), 1, 0));
        eng.sample(0, make_snapshot(at(10ms), 2, 10));
        eng.sample(1, make_snapshot(at(10ms), 2, 0));
        eng.sample(0, make_snapshot(at(20ms), 3, 5));
        eng.sample(1, make_snapshot(at(20ms), 3, 5));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].at == at(20ms));
        CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{2});
    }

    // 3. Mid-hold disconnect of Door at 20ms while Body remains True -> immediate FAIL at 20ms
    {
        DummyPort port;
        ScenarioEngine eng(s, 10ms, port);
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
        CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{1});
        CHECK(eng.run().steps[0].failure->conditions[0].condition == std::optional<std::size_t>{1});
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

    // 2. wait_until timeout: all-false records all branches; unhealthy records unhealthy branch.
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
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 10));
        eng.sample(0, make_snapshot(at(10ms), 2, 12));
        eng.sample(0, make_snapshot(at(20ms), 3, 15));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-timeout");
        CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{2});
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
        ScenarioEngine eng(s, 10ms, port);
        eng.begin(make_peers(s));
        eng.sample(0, make_snapshot(at(0ms), 1, 10));
        eng.sample(1, make_snapshot(at(0ms), 1, 10));
        eng.sample(0, make_snapshot(at(10ms), 2, 10));
        eng.sample(1, make_snapshot(at(10ms), 2, 10));
        eng.sample(0, make_snapshot(at(20ms), 3, 10));
        eng.sample(1, make_snapshot(at(20ms), 3, 10));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK_EQ(eng.run().steps[0].failure->conditions.size(), std::size_t{2});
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
