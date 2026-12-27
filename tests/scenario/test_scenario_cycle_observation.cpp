// SPDX-License-Identifier: MIT
//
// Full-cycle every_step sample completeness and Incomplete vs normal Failed separation in
// ScenarioEngine (pure C++, zero SIL Kit dependencies).
#include "../../libs/scenario/src/scenario_run_internal.hpp"
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

constexpr std::int64_t kMsNs = 1'000'000LL;

std::shared_ptr<const control::Snapshot> make_snap(SimTime t, std::uint64_t seq, std::int64_t level = 0,
                                                   bool lamp = false, bool pulse = false)
{
    auto s = std::make_shared<control::Snapshot>();
    s->time = t;
    s->sequence = seq;
    s->values = {
        control::Value{level},
        control::Value{std::int64_t{0}},
        control::Value{std::int64_t{0}},
        control::Value{lamp},
        control::Value{0.0},
        control::Value{std::int64_t{0}},
        control::Value{std::int64_t{0}},
        control::Value{pulse},
        control::Value{0.0},
    };
    return s;
}

std::vector<EnginePeer> connected_peers(const Scenario& sc, std::optional<SimTime> default_first_step = SimTime{})
{
    std::vector<EnginePeer> peers(sc.participants.size());
    for (EnginePeer& p : peers)
    {
        p.connected = true;
        p.schema = model_variables();
        p.first_step = default_first_step;
    }
    return peers;
}

std::size_t participant_index(const Scenario& sc, const std::string& name)
{
    for (std::size_t i = 0; i < sc.participants.size(); ++i)
    {
        if (sc.participants[i].name == name)
        {
            return i;
        }
    }
    throw unit::Failure("participant not found: " + name);
}

/// Minimal ScenarioPort that immediately marks every submitted write Applied at its target ECU step.
struct ImmediateAppliedPort final : ScenarioPort
{
    std::uint64_t next = 0;
    std::map<std::uint64_t, control::OperationResult> ops;
    std::function<SimTime(const std::string& peer, SimTime at_t)> applied_at_for{};

    std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at_t) override
    {
        const std::uint64_t id = ++next;
        control::OperationResult op;
        op.seq = id;
        op.request.writes = writes;
        op.request.at = at_t;
        for (const auto& w : writes)
        {
            if (std::none_of(op.targets.begin(), op.targets.end(), [&](const auto& t) { return t.peer == w.peer; }))
            {
                const auto cnt = static_cast<std::uint32_t>(
                    std::count_if(writes.begin(), writes.end(), [&](const auto& x) { return x.peer == w.peer; }));
                const SimTime applied = applied_at_for ? applied_at_for(w.peer, at_t) : at_t;
                op.targets.push_back(control::TargetResult{w.peer, control::TargetStatus::Applied, applied, false, "", cnt});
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
};

} // namespace

TEST_CASE(scenario_every_step_grid_helpers_are_exact_and_overflow_safe)
{
    namespace sdetail = vehicle_sil::scenario::detail;
    // step_at_or_before_ns
    CHECK(!sdetail::step_at_or_before_ns(5 * kMsNs, 10 * kMsNs, 10 * kMsNs).has_value());
    CHECK(!sdetail::step_at_or_before_ns(10 * kMsNs, -1, 10 * kMsNs).has_value());
    CHECK(!sdetail::step_at_or_before_ns(10 * kMsNs, 0, 0).has_value());
    CHECK(sdetail::step_at_or_before_ns(0, 0, 10 * kMsNs) == std::optional<std::int64_t>(0));
    CHECK(sdetail::step_at_or_before_ns(25 * kMsNs, 0, 10 * kMsNs) == std::optional<std::int64_t>(20 * kMsNs));
    CHECK(sdetail::step_at_or_before_ns(805 * kMsNs, 805 * kMsNs, 100 * kMsNs) == std::optional<std::int64_t>(805 * kMsNs));
    CHECK(sdetail::step_at_or_before_ns(1004 * kMsNs, 805 * kMsNs, 100 * kMsNs) == std::optional<std::int64_t>(905 * kMsNs));
    CHECK(sdetail::step_at_or_before_ns(1005 * kMsNs, 805 * kMsNs, 100 * kMsNs) == std::optional<std::int64_t>(1005 * kMsNs));

    // expected_steps_in_closed_range & expected_steps_in_half_open_range
    CHECK_EQ(sdetail::expected_steps_in_closed_range(0, 20 * kMsNs, 0, 10 * kMsNs), std::uint64_t{3});
    CHECK_EQ(sdetail::expected_steps_in_half_open_range(0, 20 * kMsNs, 0, 10 * kMsNs), std::uint64_t{2});
    CHECK_EQ(sdetail::expected_steps_in_closed_range(900 * kMsNs, 1005 * kMsNs, 805 * kMsNs, 100 * kMsNs), std::uint64_t{2});
    CHECK_EQ(sdetail::expected_steps_in_closed_range(61 * kMsNs, 80 * kMsNs, 0, 30 * kMsNs), std::uint64_t{0});
    CHECK_EQ(sdetail::expected_steps_in_half_open_range(800 * kMsNs, 900 * kMsNs, 805 * kMsNs, 100 * kMsNs), std::uint64_t{1});
    CHECK_EQ(sdetail::expected_steps_in_half_open_range(std::numeric_limits<std::int64_t>::max(),
                                                        std::numeric_limits<std::int64_t>::max(), 0, 10 * kMsNs),
             std::uint64_t{0});
}

TEST_CASE(scenario_every_step_single_cycle_anomaly_fails_immediately_with_tail)
{
    // 10ms ECU sets flag (lamp) ON only at 1010ms, OFF at 1020ms -> normal Failed at 1010ms (NOT Incomplete),
    // and enters FailingTail when record_after_fail is set.
    const Scenario sc = read(kHead +
                             "  - at_ms: 1000\n"
                             "    expect: { Body.lamp: false }\n"
                             "    hold_for_ms: 30\n");
    ImmediateAppliedPort port;
    TimelineRecord rec(sc);
    ScenarioEngine eng(sc, 10ms, port, {}, &rec, std::nullopt, 20ms);
    eng.begin(connected_peers(sc));
    const std::size_t body = participant_index(sc, "Body");

    std::uint64_t seq = 0;
    for (std::int64_t ms = 0; ms <= 1040; ms += 10)
    {
        const bool anomaly = (ms == 1010);
        eng.sample(body, make_snap(at(std::chrono::milliseconds(ms)), ++seq, 0, anomaly));
    }

    for (std::int64_t ms = 0; ms <= 1040; ms += 10)
    {
        const bool over = eng.tick(at(std::chrono::milliseconds(ms)));
        if (ms == 1020)
        {
            CHECK(!over);
            CHECK(eng.in_failing_tail());
            CHECK(eng.had_failing_tail());
        }
        if (over)
        {
            break;
        }
    }
    CHECK(eng.over());
    const ScenarioRun& run = eng.run();
    CHECK(run.status == ScenarioStatus::Failed);
    CHECK(run.failed_at == std::optional<SimTime>(at(1010ms)));
    CHECK(run.steps[0].status == StepStatus::Failed);
    CHECK(run.steps[0].code == "scenario-failed");
    CHECK(run.steps[0].at == std::optional<SimTime>(at(1010ms)));
}

TEST_CASE(scenario_every_step_hold_missing_sample_or_seq_gap_is_incomplete)
{
    const Scenario sc = read(kHead +
                             "  - at_ms: 0\n"
                             "    expect: { Body.level: 5 }\n"
                             "    hold_for_ms: 20\n");

    // 1. Missing 0ms, 10ms, or 20ms sample -> Incomplete (scenario-missing-sample), never Passed/Failed/FailingTail.
    for (const std::int64_t dropped_ms : {std::int64_t{0}, std::int64_t{10}, std::int64_t{20}})
    {
        ImmediateAppliedPort port;
        TimelineRecord rec(sc);
        ScenarioEngine eng(sc, 10ms, port, {}, &rec, std::nullopt, 30ms);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        std::uint64_t seq = 0;
        for (const std::int64_t ms : {0, 10, 20})
        {
            ++seq;
            if (ms == dropped_ms)
            {
                continue;
            }
            eng.sample(body, make_snap(at(std::chrono::milliseconds(ms)), seq, 5));
        }

        bool finished = false;
        for (std::int64_t ms = 0; ms <= 40; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                finished = true;
                break;
            }
        }
        CHECK(finished);
        CHECK(!eng.had_failing_tail());
        CHECK(!eng.in_failing_tail());
        const ScenarioRun& run = eng.run();
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(run.code == "scenario-missing-sample");
        CHECK(!run.failed_at.has_value());
        CHECK(run.steps[0].status == StepStatus::Unfinished);
        CHECK(run.steps[0].code == "scenario-missing-sample");
        // Post-transition idempotency: subsequent tick() and cut_short() keep state intact.
        CHECK(eng.tick(at(50ms)));
        eng.cut_short();
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
    }

    // 2. Sequence gap (1 -> 2 -> 4) even when all expected grid timestamps (0, 10, 20ms) are present -> Incomplete.
    {
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(10ms), 2, 5));
        eng.sample(body, make_snap(at(20ms), 4, 5)); // seq 3 jumped

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
        CHECK(eng.run().message.find("sequence jumped from 2 to 4") != std::string::npos);
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
    }

    // 3. Observed fresh anomaly at 20ms after a dropped 10ms still fails immediately as Failed (defect is never hidden).
    {
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(20ms), 3, 99));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(20ms)));
    }
}

TEST_CASE(scenario_every_step_point_expect_stale_sample_is_incomplete_not_pass_or_fail)
{
    const Scenario sc = read(kHead +
                             "  - at_ms: 20\n"
                             "    expect: { Body.level: 5 }\n");

    // Both stale-matching (level=5 at 0ms) and stale-mismatching (level=99 at 0ms) must be Incomplete!
    for (const std::int64_t stale_level : {std::int64_t{5}, std::int64_t{99}})
    {
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, stale_level));
        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[0].code == "scenario-missing-sample");
    }

    // Two conditions: Body is fresh at 20ms with wrong value (99), Door is stale from 0ms -> Failed on Body only.
    {
        const Scenario sc2 = read(kHead +
                                  "  - at_ms: 20\n"
                                  "    expect: { Body.level: 5, Door.level: 1 }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc2, 10ms, port);
        eng.begin(connected_peers(sc2));
        const std::size_t body = participant_index(sc2, "Body");
        const std::size_t door = participant_index(sc2, "Door");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(door, make_snap(at(0ms), 1, 0));
        eng.sample(body, make_snap(at(10ms), 2, 5));
        eng.sample(body, make_snap(at(20ms), 3, 99)); // fresh anomaly on Body; Door missed 10ms & 20ms

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].message.find("Body.level") != std::string::npos);
        CHECK(eng.run().steps[0].message.find("Door.level") == std::string::npos);
    }
}

TEST_CASE(scenario_every_step_beside_expect_zero_origin_and_offset_first_step)
{
    // 1. 0-origin ramp / wave / CSV beside-expect on [0, 20ms]: missing 10ms or 20ms -> Incomplete; all -> Passed.
    const std::string csv_content = "time_ms,value\n0,0\n10,5\n20,10\n";
    const ScenarioContext csv_ctx = with_files({{"curve.csv", csv_content}});
    const std::vector<Scenario> beside_scenarios = {
        read(kHead +
             "  - at_ms: 0\n"
             "    ramp: { Body.level: { from: 0, to: 10, over_ms: 20 } }\n"
             "    expect: { Body.level: { le: 10 } }\n"),
        read(kHead +
             "  - at_ms: 0\n"
             "    wave: { Body.level: { square: { low: 0, high: 10, period_ms: 20 }, for_ms: 20 } }\n"
             "    expect: { Body.level: { le: 10 } }\n"),
        *read_scenario(kHead +
                           "  - at_ms: 0\n"
                           "    wave: { Body.level: { points: { file: curve.csv, value: value, time: time_ms } } }\n"
                           "    expect: { Body.level: { le: 10 } }\n",
                       catalog(), csv_ctx)
             .scenario,
    };

    for (const Scenario& sc : beside_scenarios)
    {
        for (const std::optional<std::int64_t> drop_ms :
             {std::optional<std::int64_t>{}, std::optional<std::int64_t>{10}, std::optional<std::int64_t>{20}})
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc));
            const std::size_t body = participant_index(sc, "Body");

            std::uint64_t seq = 0;
            for (const std::int64_t ms : {0, 10, 20})
            {
                ++seq;
                if (drop_ms == ms)
                {
                    continue;
                }
                eng.sample(body, make_snap(at(std::chrono::milliseconds(ms)), seq, ms / 2));
            }
            for (std::int64_t ms = 0; ms <= 40; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            if (!drop_ms)
            {
                CHECK(eng.run().status == ScenarioStatus::Passed);
            }
            else
            {
                CHECK(eng.run().status == ScenarioStatus::Incomplete);
                CHECK(eng.run().code == "scenario-missing-sample");
                CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            }
        }
    }

    // 2. Offset first_step = 805ms (step 100ms), dynamic origin = 900ms, nominal end = 1000ms, actual end = 1005ms.
    //    Expected steps in [900ms, 1005ms] are 905ms and 1005ms. Missing 1005ms -> Incomplete; both -> Passed.
    {
        ScenarioCatalog cat;
        cat.push_back(CatalogParticipant{"EcuB", "", 100ms, model_variables()});
        const Scenario sc = read(kHead +
                                     "  - at_ms: 0\n"
                                     "    ramp: { EcuB.level: { from: 0, to: 10, over_ms: 100 } }\n"
                                     "    expect: { EcuB.level: { le: 10 } }\n",
                                 cat);
        for (const bool drop_1005 : {false, true})
        {
            ImmediateAppliedPort port;
            port.applied_at_for = [](const std::string&, SimTime at_t) {
                const auto s = parallel_conflict::checked_step_at_or_after(to_ns(at_t), 805 * kMsNs, 100 * kMsNs);
                return s ? SimTime{SimDuration{*s}} : at_t;
            };
            ScenarioEngine eng(sc, 10ms, port, {}, nullptr, std::nullopt, std::nullopt, at(900ms));
            std::vector<EnginePeer> peers = connected_peers(sc, at(805ms));
            std::vector<std::shared_ptr<const control::Snapshot>> seeds = {make_snap(at(805ms), 1, 0)};
            eng.begin_at(at(890ms), peers, seeds);
            const std::size_t ecub = participant_index(sc, "EcuB");

            eng.sample(ecub, make_snap(at(905ms), 2, 0));
            if (!drop_1005)
            {
                eng.sample(ecub, make_snap(at(1005ms), 3, 10));
            }
            for (std::int64_t ms = 900; ms <= 1050; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            if (!drop_1005)
            {
                CHECK(eng.run().status == ScenarioStatus::Passed);
            }
            else
            {
                CHECK(eng.run().status == ScenarioStatus::Incomplete);
                CHECK(eng.run().code == "scenario-missing-sample");
                CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            }
        }
    }

    // 3. N_exp == 0 (Door 30ms has no grid step inside [61ms, 80ms]) still fails as normal Failed ("not checked").
    {
        const Scenario sc = read(kHead +
                                     "  - at_ms: 61\n"
                                     "    ramp: { Body.level: { from: 0, to: 5, over_ms: 10 } }\n"
                                     "    expect: { Door.level: 0 }\n",
                                 catalog(10ms, 30ms));
        World w;
        w.ecus[1].step = 30ms;
        const ScenarioRun run = w.run(sc);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].code == "scenario-failed");
        CHECK(run.steps[0].message.find("not checked during the ramp") != std::string::npos);
    }
}

TEST_CASE(scenario_every_step_wait_until_and_within_stale_guard_and_late_first_step_latch)
{
    // 1. Stale-value match prevented: Body had level=42 at 0ms, wait_until opens at 20ms without 20ms sample ->
    //    must NOT falsely pass on stale 0ms value, and times out as Incomplete (scenario-missing-sample).
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 20\n"
                                 "    wait_until: { Body.level: 42 }\n"
                                 "    timeout_ms: 20\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 42));
        for (std::int64_t ms = 0; ms <= 50; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
    }

    // 2. wait_until timeout with dropped intermediate cycle -> Incomplete (cannot prove condition never held).
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 0\n"
                                 "    wait_until: { Body.level: 42 }\n"
                                 "    timeout_ms: 20\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 0));
        // 10ms dropped
        eng.sample(body, make_snap(at(20ms), 3, 0));

        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
    }

    // 3. Late first_step latch edge case: wait_until & within_ms open at from=800ms while peer_first_step == nullopt;
    //    peer later latches seq==1 at f=805ms (> from) and never matches through until=900ms (all steps in (800,900]
    //    arrived: only 805ms). Must NOT falsely trigger scenario-missing-sample; must end as normal Failed (timeout).
    {
        ScenarioCatalog cat;
        cat.push_back(CatalogParticipant{"EcuB", "", 100ms, model_variables()});
        for (const bool is_wait : {true, false})
        {
            const Scenario sc = read(
                kHead + (is_wait ? "  - at_ms: 800\n    wait_until: { EcuB.level: 42 }\n    timeout_ms: 100\n"
                                 : "  - at_ms: 800\n    expect: { EcuB.level: 42 }\n    within_ms: 100\n"),
                cat);
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, std::nullopt));
            const std::size_t ecub = participant_index(sc, "EcuB");

            eng.sample(ecub, make_snap(at(805ms), 1, 0));
            for (std::int64_t ms = 0; ms <= 920; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].status == StepStatus::Failed);
            CHECK(eng.run().steps[0].code == (is_wait ? "scenario-timeout" : "scenario-failed"));
        }
    }
}

TEST_CASE(scenario_every_step_unobserved_first_step_never_falls_back_to_zero)
{
    ScenarioCatalog cat;
    cat.push_back(CatalogParticipant{"EcuA", "", 10ms, model_variables()});
    cat.push_back(CatalogParticipant{"EcuB", "", 100ms, model_variables()});

    // 1. Unobserved first_step == nullopt (no seq == 1 ever arrives): point expect, hold_for_ms, wait_until,
    //    and beside-expect all end Incomplete with scenario-first-step-unobserved (never silently falling back to 0).
    const std::vector<std::string> yamls = {
        kHead + "  - at_ms: 0\n    expect: { EcuB.level: 0 }\n",
        kHead + "  - at_ms: 0\n    expect: { EcuB.level: 0 }\n    hold_for_ms: 20\n",
        kHead + "  - at_ms: 0\n    wait_until: { EcuB.level: 42 }\n    timeout_ms: 20\n",
        kHead + "  - at_ms: 0\n    ramp: { EcuA.level: { from: 0, to: 10, over_ms: 20 } }\n    expect: { EcuB.level: 0 }\n",
    };
    for (const std::string& yaml : yamls)
    {
        const Scenario sc = read(yaml, cat);
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        std::vector<EnginePeer> peers = connected_peers(sc, SimTime{});
        const std::size_t ecub = participant_index(sc, "EcuB");
        peers[ecub].first_step = std::nullopt;
        eng.begin(peers);

        // Even if a seq==2 sample arrives at 0ms, first_step is NOT latched (only seq==1 latches first_step).
        eng.sample(ecub, make_snap(at(0ms), 2, 0));
        for (std::int64_t ms = 0; ms <= 40; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-first-step-unobserved");
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[0].code == "scenario-first-step-unobserved");
    }

    // 2. Mid-run seq==1 latches first_step and passes once all cycles arrive.
    {
        const Scenario sc = read(kHead +
                                     "  - at_ms: 800\n"
                                     "    wait_until: { EcuB.level: 7 }\n"
                                     "    timeout_ms: 250\n"
                                     "  - after_ms: 0\n"
                                     "    expect: { EcuB.level: 7 }\n"
                                     "    hold_for_ms: 100\n",
                                 cat);
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc, std::nullopt));
        const std::size_t ecub = participant_index(sc, "EcuB");

        eng.sample(ecub, make_snap(at(805ms), 1, 7)); // latches first_step = 805ms, passes wait_until (base=820ms)
        eng.sample(ecub, make_snap(at(905ms), 2, 7));
        for (std::int64_t ms = 0; ms <= 950; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }
}

TEST_CASE(scenario_every_step_off_grid_and_duplicate_samples_cannot_forge_coverage)
{
    const Scenario sc = read(kHead +
                             "  - at_ms: 0\n"
                             "    expect: { Body.level: 5 }\n"
                             "    hold_for_ms: 20\n");

    // 1. Off-grid sample at 15ms cannot forge missing 10ms grid step.
    {
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(15ms), 2, 5)); // off-grid!
        eng.sample(body, make_snap(at(20ms), 3, 5));

        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
    }

    // 2. Duplicate timestamp 10ms cannot forge missing 20ms grid step.
    {
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(10ms), 2, 5));
        eng.sample(body, make_snap(at(10ms), 3, 5)); // duplicate timestamp!

        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
    }

    // 3. Point expect at 20ms with off-grid 15ms sample (no 20ms sample) -> Incomplete.
    {
        const Scenario pt = read(kHead + "  - at_ms: 20\n    expect: { Body.level: 5 }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(pt, 10ms, port);
        eng.begin(connected_peers(pt));
        const std::size_t body = participant_index(pt, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(10ms), 2, 5));
        eng.sample(body, make_snap(at(15ms), 3, 5)); // off-grid, 20ms missing

        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
    }
}

TEST_CASE(scenario_as_sent_mode_remains_unaffected_by_every_step_completeness)
{
    const std::string as_sent_head = "vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n";

    // 1. hold_for_ms with skipped 10ms & 20ms samples still passes under as_sent.
    {
        const Scenario sc = read(as_sent_head +
                                 "  - at_ms: 0\n"
                                 "    expect: { Body.level: 5 }\n"
                                 "    hold_for_ms: 20\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        eng.sample(participant_index(sc, "Body"), make_snap(at(0ms), 1, 5));
        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }

    // 2. Point expect at 20ms with only 0ms sample still passes under as_sent.
    {
        const Scenario sc = read(as_sent_head + "  - at_ms: 20\n    expect: { Body.level: 5 }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        eng.sample(participant_index(sc, "Body"), make_snap(at(0ms), 1, 5));
        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }

    // 3. Beside expect with only 0ms sample (missing 10ms & 20ms) still passes under as_sent.
    {
        const Scenario sc = read(as_sent_head +
                                 "  - at_ms: 0\n"
                                 "    ramp: { Body.level: { from: 0, to: 10, over_ms: 20 } }\n"
                                 "    expect: { Body.level: { le: 10 } }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        eng.sample(participant_index(sc, "Body"), make_snap(at(0ms), 1, 0));
        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }
}

TEST_CASE(scenario_disconnect_only_condition_failure_yields_incomplete_on_superseded)
{
    // In a parallel scenario, a condition failure caused solely by peer_disconnected() must NOT set
    // independent_failure_established_, so superseded() reclassifies Failed -> Incomplete; whereas an
    // observed value anomaly in the same scenario sets independent_failure_established_ = true and
    // superseded() preserves Failed.
    const Scenario sc = read(kHead +
                             "  - at_ms: 0\n"
                             "    parallel:\n"
                             "      branches:\n"
                             "        - steps:\n"
                             "            - set: { Body.level: 5 }\n"
                             "        - steps:\n"
                             "            - set: { Door.level: 0 }\n"
                             "  - after_ms: 0\n"
                             "    expect: { Body.level: 5 }\n"
                             "    hold_for_ms: 30\n");

    // 1. Disconnect-only failure -> initially Failed (Option A), superseded() yields Incomplete.
    {
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");
        const std::size_t door = participant_index(sc, "Door");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(door, make_snap(at(0ms), 1, 0));
        eng.peer_disconnected(body, at(10ms));
        eng.sample(door, make_snap(at(10ms), 2, 0));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);
        CHECK(eng.run().steps[2].code == "scenario-failed");

        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().steps[2].status == StepStatus::Unfinished);
    }

    // 2. Control: observed fresh value anomaly (Body.level == 99) -> superseded() preserves Failed!
    {
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");
        const std::size_t door = participant_index(sc, "Door");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(door, make_snap(at(0ms), 1, 0));
        eng.sample(body, make_snap(at(10ms), 2, 99));
        eng.sample(door, make_snap(at(10ms), 2, 0));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);

        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);
    }

    // 3. Cross-variable A.x == B.y with missing A (dropped cycle) + disconnected B -> superseded() yields Incomplete!
    {
        const Scenario sc_cross = read(kHead +
                                       "  - at_ms: 0\n"
                                       "    parallel:\n"
                                       "      branches:\n"
                                       "        - steps:\n"
                                       "            - set: { Body.level: 5 }\n"
                                       "        - steps:\n"
                                       "            - set: { Door.level: 5 }\n"
                                       "  - after_ms: 10\n"
                                       "    expect: { Body.level: { eq: { variable: Door.level } } }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_cross, 10ms, port);
        eng.begin(connected_peers(sc_cross));
        const std::size_t door = participant_index(sc_cross, "Door");

        // Body drops 0ms & 10ms (no sample yet), Door disconnects at 10ms.
        eng.peer_disconnected(door, at(10ms));
        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);

        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().steps[2].status == StepStatus::Unfinished);
    }

    // 4. Beside watch with multi-rate healthy unstepped LHS (Body 20ms, 0ms=5) + disconnected RHS (Door 10ms @ 10ms)
    //    must treat the failure as disconnect-only so superseded() yields Incomplete (not Failed).
    {
        const Scenario sc_beside = read(kHead +
                                            "  - at_ms: 0\n"
                                            "    parallel:\n"
                                            "      branches:\n"
                                            "        - steps:\n"
                                            "            - set: { Body.level: 5 }\n"
                                            "        - steps:\n"
                                            "            - set: { Door.level: 5 }\n"
                                            "  - after_ms: 10\n"
                                            "    ramp: { Door.level: { from: 5, to: 10, over_ms: 20 } }\n"
                                            "    expect: { Body.level: { eq: { variable: Door.level } } }\n",
                                        catalog(20ms, 10ms));
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_beside, 10ms, port);
        eng.begin(connected_peers(sc_beside));
        const std::size_t body = participant_index(sc_beside, "Body");
        const std::size_t door = participant_index(sc_beside, "Door");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(door, make_snap(at(0ms), 1, 5));
        eng.peer_disconnected(door, at(10ms));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);

        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().steps[2].status == StepStatus::Unfinished);
    }

    // 5. Beside watch with late first_step healthy LHS (Body first_step=20ms) + disconnected RHS (Door @ 10ms)
    //    must also yield Incomplete on superseded().
    {
        const Scenario sc_beside = read(kHead +
                                        "  - at_ms: 0\n"
                                        "    parallel:\n"
                                        "      branches:\n"
                                        "        - steps:\n"
                                        "            - set: { Door.level: 0 }\n"
                                        "        - steps:\n"
                                        "            - set: { Door.lamp: false }\n"
                                        "  - after_ms: 0\n"
                                        "    ramp: { Door.level: { from: 0, to: 10, over_ms: 20 } }\n"
                                        "    expect: { Body.level: { eq: { variable: Door.level } } }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_beside, 10ms, port);
        std::vector<EnginePeer> peers = connected_peers(sc_beside, at(0ms));
        const std::size_t body = participant_index(sc_beside, "Body");
        const std::size_t door = participant_index(sc_beside, "Door");
        peers[body].first_step = at(20ms);
        eng.begin(peers);

        eng.sample(door, make_snap(at(0ms), 1, 0));
        eng.peer_disconnected(door, at(10ms));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);

        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().steps[2].status == StepStatus::Unfinished);
    }

    // 6. Control: beside watch where LHS actually observed a fresh anomaly inside [from, t] alongside RHS disconnect
    //    establishes an independent failure, so superseded() preserves Failed.
    {
        const Scenario sc_beside = read(kHead +
                                        "  - at_ms: 0\n"
                                        "    parallel:\n"
                                        "      branches:\n"
                                        "        - steps:\n"
                                        "            - set: { Body.level: 5 }\n"
                                        "        - steps:\n"
                                        "            - set: { Door.level: 5 }\n"
                                        "  - after_ms: 10\n"
                                        "    ramp: { Door.level: { from: 5, to: 10, over_ms: 20 } }\n"
                                        "    expect: { Body.level: { le: 10, eq: { variable: Door.level } } }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_beside, 10ms, port);
        eng.begin(connected_peers(sc_beside));
        const std::size_t body = participant_index(sc_beside, "Body");
        const std::size_t door = participant_index(sc_beside, "Door");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(door, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(10ms), 2, 99)); // fresh literal violation inside [10ms, 30ms]
        eng.peer_disconnected(door, at(10ms));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);

        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);
    }
}

TEST_CASE(scenario_every_step_disconnect_same_name_restart_relatches_first_step)
{
    ScenarioCatalog cat;
    cat.push_back(CatalogParticipant{"EcuB", "", 100ms, model_variables()});

    // 1. Disconnect -> same-name restart at shifted phase (seq == 1 at 205ms) re-latches observed_first_step,
    //    resets open watch window counts so pre-disconnect samples cannot mask a post-restart drop, and passes
    //    subsequent watches on the new 205ms + 100ms*n grid.
    {
        const Scenario sc = read(kHead +
                                     "  - at_ms: 0\n"
                                     "    wait_until: { EcuB.level: 42 }\n"
                                     "    timeout_ms: 350\n"
                                     "  - after_ms: 0\n"
                                     "    expect: { EcuB.level: 42 }\n"
                                     "    hold_for_ms: 100\n",
                                 cat);
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc, at(0ms)));
        const std::size_t ecub = participant_index(sc, "EcuB");

        eng.sample(ecub, make_snap(at(0ms), 1, 0));
        eng.peer_disconnected(ecub, at(100ms));
        // Same-name restart at shifted phase 205ms (seq == 1): matches wait_until at 205ms (base -> 220ms).
        eng.sample(ecub, make_snap(at(205ms), 1, 42));
        eng.sample(ecub, make_snap(at(305ms), 2, 42));

        for (std::int64_t ms = 0; ms <= 350; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(205ms)));
        CHECK(eng.run().steps[1].status == StepStatus::Passed);
    }

    // 2. Pre-disconnect samples cannot mask a post-restart dropped cycle inside an active wait_until.
    {
        const Scenario sc = read(kHead +
                                     "  - at_ms: 0\n"
                                     "    wait_until: { EcuB.level: 42 }\n"
                                     "    timeout_ms: 450\n",
                                 cat);
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc, at(0ms)));
        const std::size_t ecub = participant_index(sc, "EcuB");

        eng.sample(ecub, make_snap(at(0ms), 1, 0));
        eng.sample(ecub, make_snap(at(100ms), 2, 0));
        eng.peer_disconnected(ecub, at(150ms));
        // Restart at 205ms (seq=1), then drop 305ms, then match at 405ms (seq=3) -> Incomplete!
        eng.sample(ecub, make_snap(at(205ms), 1, 0));
        eng.sample(ecub, make_snap(at(405ms), 3, 42));

        for (std::int64_t ms = 0; ms <= 460; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
    }

    // 3. Same-generation reconnect (seq > 1) preserves original grid (0ms + 100ms*n), does NOT re-latch to 205ms.
    {
        const Scenario sc = read(kHead +
                                     "  - at_ms: 210\n"
                                     "    expect: { EcuB.level: 42 }\n",
                                 cat);
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc, at(0ms)));
        const std::size_t ecub = participant_index(sc, "EcuB");

        eng.sample(ecub, make_snap(at(0ms), 1, 0));
        eng.peer_disconnected(ecub, at(100ms));
        // Same-generation reconnect with seq=3 on original 200ms grid -> fresh for 210ms expect -> Passed.
        eng.sample(ecub, make_snap(at(200ms), 3, 42));

        for (std::int64_t ms = 0; ms <= 220; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }
}

TEST_CASE(scenario_every_step_live_anomalies_are_never_suppressed_as_incomplete)
{
    // 1. Unobserved first_step (nullopt) emitting live anomalous sample (seq >= 2) -> immediate Failed (point & beside).
    {
        const Scenario sc_pt = read(kHead + "  - at_ms: 10\n    expect: { Door.lamp: false }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_pt, 10ms, port);
        std::vector<EnginePeer> peers = connected_peers(sc_pt, SimTime{});
        const std::size_t door = participant_index(sc_pt, "Door");
        peers[door].first_step = std::nullopt;
        eng.begin(peers);

        eng.sample(door, make_snap(at(10ms), 2, 0, true));
        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(10ms)));
    }
    {
        const Scenario sc_beside = read(kHead +
                                        "  - at_ms: 0\n"
                                        "    ramp: { Body.level: { from: 0, to: 10, over_ms: 30 } }\n"
                                        "    expect: { Door.lamp: false }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_beside, 10ms, port);
        std::vector<EnginePeer> peers = connected_peers(sc_beside, SimTime{});
        const std::size_t door = participant_index(sc_beside, "Door");
        peers[door].first_step = std::nullopt;
        eng.begin(peers);

        eng.sample(door, make_snap(at(10ms), 2, 0, true));
        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(10ms)));
    }

    // 2. Single-key compound condition mixing literal + cross-variable: fresh LHS violates literal while RHS is stale ->
    //    immediate Failed (omitting stale RHS from compared); when literal holds and RHS is stale -> Incomplete.
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 20\n"
                                 "    expect: { Body.level: { le: 10, eq: { variable: Door.level } } }\n");
        {
            ImmediateAppliedPort port;
            TimelineRecord rec(sc);
            ScenarioEngine eng(sc, 10ms, port, {}, &rec);
            eng.begin(connected_peers(sc));
            const std::size_t body = participant_index(sc, "Body");
            const std::size_t door = participant_index(sc, "Door");

            eng.sample(body, make_snap(at(0ms), 1, 5));
            eng.sample(door, make_snap(at(0ms), 1, 5));
            eng.sample(body, make_snap(at(10ms), 2, 5));
            eng.sample(body, make_snap(at(20ms), 3, 99)); // fresh literal violation; Door stale at 0ms

            for (std::int64_t ms = 0; ms <= 30; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].code == "scenario-failed");
            CHECK(eng.run().steps[0].message.find(" while Door.level") == std::string::npos);
            CHECK(eng.run().steps[0].failure.has_value());
            CHECK(eng.run().steps[0].failure->conditions.at(0).compared.empty());
        }
        {
            // Control: literal holds (5 <= 10), Door stale at 0ms with 0 -> must NOT falsely fail, yields Incomplete.
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc));
            const std::size_t body = participant_index(sc, "Body");
            const std::size_t door = participant_index(sc, "Door");

            eng.sample(body, make_snap(at(0ms), 1, 5));
            eng.sample(door, make_snap(at(0ms), 1, 0));
            eng.sample(body, make_snap(at(10ms), 2, 5));
            eng.sample(body, make_snap(at(20ms), 3, 5));

            for (std::int64_t ms = 0; ms <= 30; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
        }
    }

    // 3. Live off-grid anomaly (15ms=99) after a dropped grid step (10ms) fails immediately as Failed at 15ms.
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 0\n"
                                 "    expect: { Body.level: 5 }\n"
                                 "    hold_for_ms: 20\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        // 10ms dropped
        eng.sample(body, make_snap(at(15ms), 2, 99)); // live off-grid anomaly!
        eng.sample(body, make_snap(at(20ms), 3, 5));

        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(15ms)));
    }

    // 4. Fresh non-finite RHS (NaN) fails immediately as Failed even when LHS dropped a step (stale LHS).
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    expect: { Body.ratio: { eq: { variable: Door.ratio } } }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");
        const std::size_t door = participant_index(sc, "Door");

        eng.sample(body, make_snap(at(0ms), 1, 0));
        eng.sample(door, make_snap(at(0ms), 1, 0));
        // Body drops 10ms (stale); Door emits fresh NaN at 10ms.
        auto nan_snap = std::make_shared<control::Snapshot>(*make_snap(at(10ms), 2, 0));
        nan_snap->values[4] = control::Value{std::numeric_limits<double>::quiet_NaN()};
        eng.sample(door, nan_snap);

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(10ms)));
    }
}

TEST_CASE(scenario_every_step_stopped_at_boundary_and_superseded_incomplete_consistency)
{
    const Scenario sc = read(kHead +
                             "  - at_ms: 0\n"
                             "    expect: { Body.level: 5 }\n"
                             "    hold_for_ms: 20\n");

    // 1. hold_for_ms with until == P on stopped_at(P) decides at P using strictly < P samples:
    //    when all < P steps arrived, last-step hold_for_ms passes at P; identical whether exact t == P
    //    sample is omitted or delivered (even anomalous), with AND without stop_at_ configured.
    for (const bool with_stop_at : {true, false})
    {
        for (const bool deliver_at_p : {false, true})
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port, {}, nullptr,
                               with_stop_at ? std::optional<SimTime>(at(20ms)) : std::nullopt);
            eng.begin(connected_peers(sc));
            const std::size_t body = participant_index(sc, "Body");

            eng.sample(body, make_snap(at(0ms), 1, 5));
            eng.sample(body, make_snap(at(10ms), 2, 5));
            if (deliver_at_p)
            {
                // Exact t == P sample must never be consumed by stopped_at(P) even when anomalous.
                eng.sample(body, make_snap(at(20ms), 3, 999));
            }

            CHECK(!eng.tick(at(0ms)));
            CHECK(!eng.tick(at(10ms)));
            eng.stopped_at(at(20ms));
            CHECK(eng.run().status == ScenarioStatus::Passed);
            CHECK(eng.run().code.empty());
            CHECK(eng.run().steps[0].status == StepStatus::Passed);
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(20ms)));
            CHECK(eng.run().steps[0].code.empty());
        }
    }

    // 1b. hold_for_ms (until == P) followed by a set step at P: step 0 passes at P, next set stays NotRun
    //     with 0 writes, and overall run is Incomplete (code == "").
    {
        const Scenario sc_next = read(kHead +
                                      "  - at_ms: 0\n"
                                      "    expect: { Body.level: 5 }\n"
                                      "    hold_for_ms: 20\n"
                                      "  - set: { Body.level: 13 }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_next, 10ms, port, {}, nullptr, at(20ms));
        eng.begin(connected_peers(sc_next));
        const std::size_t body = participant_index(sc_next, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(10ms), 2, 5));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        eng.stopped_at(at(20ms));
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code.empty());
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(20ms)));
        CHECK(eng.run().steps[1].status == StepStatus::NotRun);
        CHECK(port.next == 0);
    }

    // 1c. wait_until and within_ms (until == P) with all < P steps present and unmet fail at P
    //     (scenario-timeout / scenario-failed), invariant to exact t == P matching sample (with/without stop_at_).
    for (const bool is_wait : {true, false})
    {
        const Scenario sc_wait = read(
            kHead + (is_wait ? "  - at_ms: 0\n    wait_until: { Body.level: 42 }\n    timeout_ms: 20\n"
                             : "  - at_ms: 0\n    expect: { Body.level: 42 }\n    within_ms: 20\n"));
        for (const bool with_stop_at : {true, false})
        {
            for (const bool deliver_at_p : {false, true})
            {
                ImmediateAppliedPort port;
                ScenarioEngine eng(sc_wait, 10ms, port, {}, nullptr,
                                   with_stop_at ? std::optional<SimTime>(at(20ms)) : std::nullopt);
                eng.begin(connected_peers(sc_wait));
                const std::size_t body = participant_index(sc_wait, "Body");

                eng.sample(body, make_snap(at(0ms), 1, 5));
                eng.sample(body, make_snap(at(10ms), 2, 5));
                if (deliver_at_p)
                {
                    // Exact t == P matching sample must never be consumed by stopped_at(P).
                    eng.sample(body, make_snap(at(20ms), 3, 42));
                }

                CHECK(!eng.tick(at(0ms)));
                CHECK(!eng.tick(at(10ms)));
                eng.stopped_at(at(20ms));
                CHECK(eng.run().status == ScenarioStatus::Failed);
                CHECK(eng.run().steps[0].status == StepStatus::Failed);
                CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(20ms)));
                CHECK(eng.run().steps[0].code == (is_wait ? "scenario-timeout" : "scenario-failed"));
            }
        }
    }

    // 2. Missing < P step, seq_gap < P, or unobserved first_step at stopped_at(P) yields Incomplete with diagnostic.
    {
        // 2a. Missing 10ms step before stopped_at(20ms) -> scenario-missing-sample.
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port, {}, nullptr, at(20ms));
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        // 10ms dropped!

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        eng.stopped_at(at(20ms));
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[0].code == "scenario-missing-sample");
    }
    {
        // 2b. Sequence gap strictly < P before stopped_at(20ms) -> scenario-missing-sample.
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port, {}, nullptr, at(20ms));
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(10ms), 3, 5)); // sequence jumped 1 -> 3

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        eng.stopped_at(at(20ms));
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[0].code == "scenario-missing-sample");
    }
    {
        // 2c. Unobserved first_step reaching close() at stopped_at(20ms) -> scenario-first-step-unobserved.
        const Scenario sc_wait = read(kHead +
                                      "  - at_ms: 0\n"
                                      "    wait_until: { Body.level: 42 }\n"
                                      "    timeout_ms: 20\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_wait, 10ms, port, {}, nullptr, at(20ms));
        std::vector<EnginePeer> peers = connected_peers(sc_wait);
        const std::size_t body = participant_index(sc_wait, "Body");
        peers[body].first_step = std::nullopt;
        eng.begin(peers);

        eng.sample(body, make_snap(at(10ms), 2, 5)); // seq != 1 -> first_step stays unobserved

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        eng.stopped_at(at(20ms));
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-first-step-unobserved");
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[0].code == "scenario-first-step-unobserved");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(20ms)));
    }

    // 2d. stopped_at(P) strictly before watch.until (P < *watch.until) yields plain Incomplete (code == "").
    {
        const Scenario sc_long = read(kHead +
                                      "  - at_ms: 0\n"
                                      "    expect: { Body.level: 5 }\n"
                                      "    hold_for_ms: 30\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_long, 10ms, port, {}, nullptr, at(20ms));
        eng.begin(connected_peers(sc_long));
        const std::size_t body = participant_index(sc_long, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(10ms), 2, 5));

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        eng.stopped_at(at(20ms));
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code.empty());
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[0].code.empty());
    }

    // 2e. Point expect at from == P on stopped_at(P) was NOT already open before P, so it must NOT open or run
    //     (both standalone and chained after hold_for_ms, with and without stop_at_ / exact t == P sample).
    for (const bool with_stop_at : {true, false})
    {
        for (const bool deliver_at_p : {false, true})
        {
            const Scenario sc_pt = read(kHead +
                                        "  - at_ms: 20\n"
                                        "    expect: { Body.level: 99 }\n");
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_pt, 10ms, port, {}, nullptr,
                               with_stop_at ? std::optional<SimTime>(at(20ms)) : std::nullopt);
            eng.begin(connected_peers(sc_pt));
            const std::size_t body = participant_index(sc_pt, "Body");

            eng.sample(body, make_snap(at(0ms), 1, 5));
            eng.sample(body, make_snap(at(10ms), 2, 5));
            if (deliver_at_p)
            {
                eng.sample(body, make_snap(at(20ms), 3, 99));
            }

            CHECK(!eng.tick(at(0ms)));
            CHECK(!eng.tick(at(10ms)));
            eng.stopped_at(at(20ms));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code.empty());
            CHECK(eng.run().steps[0].status == StepStatus::NotRun);
            CHECK(eng.run().steps[0].code.empty());
        }
        {
            const Scenario sc_chain = read(kHead +
                                           "  - at_ms: 0\n"
                                           "    expect: { Body.level: 5 }\n"
                                           "    hold_for_ms: 20\n"
                                           "  - after_ms: 0\n"
                                           "    expect: { Body.level: 99 }\n");
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_chain, 10ms, port, {}, nullptr,
                               with_stop_at ? std::optional<SimTime>(at(20ms)) : std::nullopt);
            eng.begin(connected_peers(sc_chain));
            const std::size_t body = participant_index(sc_chain, "Body");

            eng.sample(body, make_snap(at(0ms), 1, 5));
            eng.sample(body, make_snap(at(10ms), 2, 5));
            eng.sample(body, make_snap(at(20ms), 3, 5));

            CHECK(!eng.tick(at(0ms)));
            CHECK(!eng.tick(at(10ms)));
            eng.stopped_at(at(20ms));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code.empty());
            CHECK(eng.run().steps[0].status == StepStatus::Passed);
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(20ms)));
            CHECK(eng.run().steps[1].status == StepStatus::NotRun);
            CHECK(eng.run().steps[1].code.empty());
        }
    }

    // 2f. Adjacent beside watch (ramp + expect) at stopped_at(P) with until == P (0-origin and offset 805ms):
    //     all < P steps in [from, P) present (N_exp >= 1) closes the watch cleanly without missing-sample/failure
    //     (step stays plain Unfinished because the final write at P cannot apply before stop); missing < P step
    //     reports scenario-missing-sample; N_exp == 0 preserves unseen-var Failed; P < until stays plain Incomplete.
    {
        const Scenario sc_beside = read(kHead +
                                        "  - at_ms: 0\n"
                                        "    ramp: { Body.level: { from: 0, to: 20, over_ms: 20 } }\n"
                                        "    expect: { Door.lamp: false }\n");
        // 0-origin: all < 20ms steps (0ms, 10ms) present, invariant to exact t == 20ms anomalous sample.
        for (const bool with_stop_at : {true, false})
        {
            for (const bool deliver_at_p : {false, true})
            {
                ImmediateAppliedPort port;
                ScenarioEngine eng(sc_beside, 10ms, port, {}, nullptr,
                                   with_stop_at ? std::optional<SimTime>(at(20ms)) : std::nullopt);
                eng.begin(connected_peers(sc_beside));
                const std::size_t door = participant_index(sc_beside, "Door");

                eng.sample(door, make_snap(at(0ms), 1, 0, false));
                eng.sample(door, make_snap(at(10ms), 2, 0, false));
                if (deliver_at_p)
                {
                    eng.sample(door, make_snap(at(20ms), 3, 0, true)); // anomalous at P, must not be consumed
                }

                CHECK(!eng.tick(at(0ms)));
                CHECK(!eng.tick(at(10ms)));
                eng.stopped_at(at(20ms));
                CHECK(eng.run().status == ScenarioStatus::Incomplete);
                CHECK(eng.run().code.empty());
                CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
                CHECK(eng.run().steps[0].code.empty());
            }
        }
        // 0-origin: missing 10ms step before stopped_at(20ms) -> scenario-missing-sample.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_beside, 10ms, port, {}, nullptr, at(20ms));
            eng.begin(connected_peers(sc_beside));
            const std::size_t door = participant_index(sc_beside, "Door");

            eng.sample(door, make_snap(at(0ms), 1, 0, false));
            // 10ms dropped!

            CHECK(!eng.tick(at(0ms)));
            CHECK(!eng.tick(at(10ms)));
            eng.stopped_at(at(20ms));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            CHECK(eng.run().steps[0].code == "scenario-missing-sample");
        }
        // 0-origin: P < until (stopped_at(10ms) with until == 20ms) -> plain Incomplete (code == "").
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_beside, 10ms, port, {}, nullptr, at(10ms));
            eng.begin(connected_peers(sc_beside));
            const std::size_t door = participant_index(sc_beside, "Door");

            eng.sample(door, make_snap(at(0ms), 1, 0, false));

            CHECK(!eng.tick(at(0ms)));
            eng.stopped_at(at(10ms));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code.empty());
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            CHECK(eng.run().steps[0].code.empty());
        }
        // 0-origin: N_exp == 0 in [10ms, 30ms) for 30ms Door -> unseen-var Failed at 30ms.
        {
            const Scenario sc_unseen = read(kHead +
                                                "  - at_ms: 10\n"
                                                "    ramp: { Body.level: { from: 0, to: 20, over_ms: 20 } }\n"
                                                "    expect: { Door.lamp: false }\n",
                                            catalog(10ms, 30ms));
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_unseen, 10ms, port, {}, nullptr, at(30ms));
            eng.begin(connected_peers(sc_unseen));
            const std::size_t door = participant_index(sc_unseen, "Door");

            eng.sample(door, make_snap(at(0ms), 1, 0, false));

            CHECK(!eng.tick(at(0ms)));
            CHECK(!eng.tick(at(10ms)));
            CHECK(!eng.tick(at(20ms)));
            eng.stopped_at(at(30ms));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].status == StepStatus::Failed);
            CHECK(eng.run().steps[0].code == "scenario-failed");
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(30ms)));
        }
    }
    // Offset first_step = 805ms (100ms Door, 5ms Body) beside watch at stopped_at(P) with until == P.
    {
        ScenarioCatalog cat;
        cat.push_back(CatalogParticipant{"Body", "", 5ms, model_variables()});
        cat.push_back(CatalogParticipant{"Door", "", 100ms, model_variables()});

        // [800ms, 1005ms): Door steps strictly < 1005ms are {805ms, 905ms} (N_exp == 2).
        const Scenario sc_off = read(kHead +
                                         "  - at_ms: 800\n"
                                         "    ramp: { Body.level: { from: 0, to: 10, over_ms: 205 } }\n"
                                         "    expect: { Door.lamp: false }\n",
                                     cat);
        for (const bool deliver_at_p : {false, true})
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_off, 5ms, port);
            std::vector<EnginePeer> peers = connected_peers(sc_off);
            const std::size_t door = participant_index(sc_off, "Door");
            peers[door].first_step = at(805ms);
            eng.begin(peers);

            eng.sample(door, make_snap(at(805ms), 1, 0, false));
            eng.sample(door, make_snap(at(905ms), 2, 0, false));
            if (deliver_at_p)
            {
                eng.sample(door, make_snap(at(1005ms), 3, 0, true)); // anomalous at P, must not be consumed
            }

            for (std::int64_t ms = 0; ms < 1005; ms += 5)
            {
                CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
            }
            eng.stopped_at(at(1005ms));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code.empty());
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            CHECK(eng.run().steps[0].code.empty());
        }
        // Offset 805ms: missing 905ms step -> scenario-missing-sample.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_off, 5ms, port, {}, nullptr, at(1005ms));
            std::vector<EnginePeer> peers = connected_peers(sc_off);
            const std::size_t door = participant_index(sc_off, "Door");
            peers[door].first_step = at(805ms);
            eng.begin(peers);

            eng.sample(door, make_snap(at(805ms), 1, 0, false));
            // 905ms dropped!

            for (std::int64_t ms = 0; ms < 1005; ms += 5)
            {
                CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
            }
            eng.stopped_at(at(1005ms));
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            CHECK(eng.run().steps[0].code == "scenario-missing-sample");
        }
        // Offset 805ms: [810ms, 905ms) has N_exp == 0 -> unseen-var Failed at 905ms.
        {
            const Scenario sc_off_unseen = read(kHead +
                                                    "  - at_ms: 810\n"
                                                    "    ramp: { Body.level: { from: 0, to: 10, over_ms: 95 } }\n"
                                                    "    expect: { Door.lamp: false }\n",
                                                cat);
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_off_unseen, 5ms, port, {}, nullptr, at(905ms));
            std::vector<EnginePeer> peers = connected_peers(sc_off_unseen);
            const std::size_t door = participant_index(sc_off_unseen, "Door");
            peers[door].first_step = at(805ms);
            eng.begin(peers);

            eng.sample(door, make_snap(at(805ms), 1, 0, false));

            for (std::int64_t ms = 0; ms < 905; ms += 5)
            {
                CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
            }
            eng.stopped_at(at(905ms));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].status == StepStatus::Failed);
            CHECK(eng.run().steps[0].code == "scenario-failed");
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(905ms)));
        }
    }

    // 3. superseded() after incomplete_observation() clears both run_ and Unfinished step diagnostics consistently.
    {
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        // 10ms dropped
        eng.sample(body, make_snap(at(20ms), 3, 5));

        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
        CHECK(eng.run().steps[0].code == "scenario-missing-sample");

        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code.empty());
        CHECK(eng.run().message.empty());
        CHECK(!eng.run().over_at.has_value());
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        CHECK(eng.run().steps[0].code.empty());
        CHECK(eng.run().steps[0].message.empty());
        CHECK(!eng.run().steps[0].at.has_value());
    }
}

TEST_CASE(scenario_every_step_wait_until_prior_drop_is_incomplete_while_as_sent_passes)
{
    for (const bool is_wait : {true, false})
    {
        const std::string body_yaml = is_wait
                                          ? "  - at_ms: 0\n    wait_until: { Body.level: 42 }\n    timeout_ms: 30\n"
                                          : "  - at_ms: 0\n    expect: { Body.level: 42 }\n    within_ms: 30\n";
        // Under EveryStep: 0ms=0 (seq 1), 10ms dropped, 20ms=42 (seq 3) -> Incomplete (scenario-missing-sample).
        {
            const Scenario sc = read(kHead + body_yaml);
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc));
            const std::size_t body = participant_index(sc, "Body");

            eng.sample(body, make_snap(at(0ms), 1, 0));
            // 10ms dropped
            eng.sample(body, make_snap(at(20ms), 3, 42));

            for (std::int64_t ms = 0; ms <= 40; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        }
        // Under AsSent: existential match at 20ms still passes.
        {
            const Scenario sc = read("vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n" + body_yaml);
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc));
            const std::size_t body = participant_index(sc, "Body");

            eng.sample(body, make_snap(at(0ms), 1, 0));
            eng.sample(body, make_snap(at(20ms), 3, 42));

            for (std::int64_t ms = 0; ms <= 40; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Passed);
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(20ms)));
        }
    }
}

TEST_CASE(scenario_every_step_cross_participant_and_write_first_step_separation)
{
    // 1. Cross-participant A.x == B.y: dropped RHS -> Incomplete (not false Failed).
    {
        const Scenario sc = read(kHead +
                                 "  - at_ms: 20\n"
                                 "    expect: { Body.level: { eq: { variable: Door.level } } }\n");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");
        const std::size_t door = participant_index(sc, "Door");

        eng.sample(body, make_snap(at(0ms), 1, 1));
        eng.sample(door, make_snap(at(0ms), 1, 1));
        eng.sample(body, make_snap(at(10ms), 2, 5));
        eng.sample(body, make_snap(at(20ms), 3, 5)); // Door dropped 10ms & 20ms

        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
    }

    // 2. Multi-rate cross-participant A (10ms) == B (20ms): fresh anomaly at 10ms (B is fresh from 0ms) -> Failed.
    {
        const Scenario sc = read(kHead +
                                     "  - at_ms: 0\n"
                                     "    expect: { Body.level: { eq: { variable: Door.level } } }\n"
                                     "    hold_for_ms: 20\n",
                                 catalog(10ms, 20ms));
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc));
        const std::size_t body = participant_index(sc, "Body");
        const std::size_t door = participant_index(sc, "Door");

        eng.sample(body, make_snap(at(0ms), 1, 5));
        eng.sample(door, make_snap(at(0ms), 1, 5));
        eng.sample(body, make_snap(at(10ms), 2, 9)); // fresh mismatch against Door's fresh 0ms sample
        eng.sample(body, make_snap(at(20ms), 3, 5));
        eng.sample(door, make_snap(at(20ms), 2, 5));

        for (std::int64_t ms = 0; ms <= 30; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(10ms)));
    }

    // 3. Write-side peer_first_step_ == std::nullopt rejection remains enforced even after read-side seq == 1
    //    latches observed_first_step in an earlier read step.
    {
        ScenarioCatalog cat;
        cat.push_back(CatalogParticipant{"EcuB", "", 100ms, model_variables()});
        const Scenario sc = read(kHead +
                                     "  - at_ms: 0\n"
                                     "    wait_until: { EcuB.level: 7 }\n"
                                     "    timeout_ms: 100\n"
                                     "  - after_ms: 0\n"
                                     "    set: { EcuB.level: 9 }\n",
                                 cat);
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc, 10ms, port);
        eng.begin(connected_peers(sc, std::nullopt));
        const std::size_t ecub = participant_index(sc, "EcuB");

        eng.sample(ecub, make_snap(at(5ms), 1, 7)); // latches read-side observed_first_step = 5ms, passes wait_until
        for (std::int64_t ms = 0; ms <= 50; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Failed);
        CHECK(eng.run().steps[1].code == "scenario-write");
        CHECK(eng.run().steps[1].message.find("no observed first step time") != std::string::npos);
    }
}

TEST_CASE(scenario_every_step_pre_disconnect_missing_sample_survives_restart_and_reconnect)
{
    ScenarioCatalog cat;
    cat.push_back(CatalogParticipant{"EcuA", "", 10ms, model_variables()});
    cat.push_back(CatalogParticipant{"EcuB", "", 100ms, model_variables()});

    const auto make_wait_yaml = [](bool is_wait, const std::string& expr, std::int64_t ms) {
        return is_wait ? "  - at_ms: 0\n    wait_until: { " + expr + " }\n    timeout_ms: " + std::to_string(ms) + "\n"
                       : "  - at_ms: 0\n    expect: { " + expr + " }\n    within_ms: " + std::to_string(ms) + "\n";
    };

    // 1. Pre-disconnect dropped cycle (both sequence-jump and timestamp-only seq==0) before 250ms disconnect
    //    and 305ms same-name restart (seq==1, level==42) -> Incomplete; complete pre-disconnect control -> Passed at 305ms.
    for (const bool is_wait : {true, false})
    {
        const Scenario sc = read(kHead + make_wait_yaml(is_wait, "EcuB.level: 42", 500), cat);
        const std::size_t ecub = participant_index(sc, "EcuB");

        // 1a. Missing 100ms (seq 1 -> 3) -> Incomplete (scenario-missing-sample).
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            // 100ms dropped
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            CHECK(eng.run().steps[0].code == "scenario-missing-sample");
        }

        // 1b. Control: 100ms present -> Passed at 305ms (disconnected [250ms, 305ms) is never missing).
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Passed);
            CHECK(eng.run().steps[0].status == StepStatus::Passed);
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(305ms)));
        }

        // 1c. Timestamp-only (seq == 0) with 100ms omitted before disconnect -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 0, 0));
            // 100ms omitted
            eng.sample(ecub, make_snap(at(200ms), 0, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        }

        // 1d. Timestamp-only (seq == 0) with 100ms omitted and 200ms sample tying with 200ms disconnect -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 0, 0));
            // 100ms omitted; 200ms arrives at the exact disconnect timestamp and must not mask the 100ms drop.
            eng.sample(ecub, make_snap(at(200ms), 0, 0));
            eng.peer_disconnected(ecub, at(200ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
        }

        // 1e. Missing sample at `from` (0ms dropped) before disconnect + restart -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            // 0ms dropped
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
        }

        // 2. Non-matching through timeout (500ms):
        // 2a. Pre-disconnect missing + complete post-restart (305ms, 405ms) -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            // 100ms dropped
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 0));
            eng.sample(ecub, make_snap(at(405ms), 2, 0));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        }

        // 2b. Complete pre-disconnect + disconnect [250ms, 305ms) + complete post-restart -> Failed (timeout).
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 0));
            eng.sample(ecub, make_snap(at(405ms), 2, 0));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].status == StepStatus::Failed);
            CHECK(eng.run().steps[0].code == (is_wait ? "scenario-timeout" : "scenario-failed"));
        }

        // 2c. Complete pre-disconnect + post-restart drop (405ms omitted) -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 0));
            // 405ms dropped

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
        }

        // 3. Same-generation reconnect (seq > 1):
        // 3a. Complete pre-disconnect + disconnect [150ms, 300ms) + reconnect at 300ms (seq 4, val 42) -> Passed.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.peer_disconnected(ecub, at(150ms));
            // 200ms fell inside [150ms, 300ms) disconnect and must NOT be treated as missing.
            eng.sample(ecub, make_snap(at(300ms), 4, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Passed);
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(300ms)));
        }

        // 3b. Same-generation reconnect non-matching through timeout with complete segments -> Failed (timeout).
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.peer_disconnected(ecub, at(150ms));
            eng.sample(ecub, make_snap(at(300ms), 4, 0));
            eng.sample(ecub, make_snap(at(400ms), 5, 0));
            eng.sample(ecub, make_snap(at(500ms), 6, 0));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].code == (is_wait ? "scenario-timeout" : "scenario-failed"));
        }

        // 3c. Same-generation reconnect after pre-disconnect drop -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            // 100ms dropped
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(300ms), 4, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
        }

        // 3d. Same-generation reconnect with post-reconnect drop (400ms omitted) -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc, 10ms, port);
            eng.begin(connected_peers(sc, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.peer_disconnected(ecub, at(150ms));
            eng.sample(ecub, make_snap(at(300ms), 4, 0));
            // 400ms dropped
            eng.sample(ecub, make_snap(at(500ms), 6, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
        }

        // 4. Multiple disconnect/restart cycles: drop in 2nd segment (305ms omitted) before 2nd disconnect -> Incomplete;
        //    complete 2nd segment control -> Passed at 505ms.
        for (const bool drop_second_segment : {true, false})
        {
            const Scenario sc_multi = read(kHead + make_wait_yaml(is_wait, "EcuB.level: 42", 600), cat);
            const std::size_t ecub_m = participant_index(sc_multi, "EcuB");
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_multi, 10ms, port);
            eng.begin(connected_peers(sc_multi, at(0ms)));
            eng.sample(ecub_m, make_snap(at(0ms), 1, 0));
            eng.sample(ecub_m, make_snap(at(100ms), 2, 0));
            eng.peer_disconnected(ecub_m, at(150ms));
            eng.sample(ecub_m, make_snap(at(205ms), 1, 0));
            if (!drop_second_segment)
            {
                eng.sample(ecub_m, make_snap(at(305ms), 2, 0));
            }
            eng.sample(ecub_m, make_snap(at(405ms), 0, 0)); // seq==0 checks grid-count path on 2nd segment too
            eng.peer_disconnected(ecub_m, at(450ms));
            eng.sample(ecub_m, make_snap(at(505ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 620; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            if (drop_second_segment)
            {
                CHECK(eng.run().status == ScenarioStatus::Incomplete);
                CHECK(eng.run().code == "scenario-missing-sample");
            }
            else
            {
                CHECK(eng.run().status == ScenarioStatus::Passed);
                CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(505ms)));
            }
        }

        // 5. AsSent mode preserved: pre-disconnect drop + restart 42 still passes at 305ms.
        {
            const Scenario sc_as_sent =
                read("vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n" + make_wait_yaml(is_wait, "EcuB.level: 42", 500),
                     cat);
            const std::size_t ecub_a = participant_index(sc_as_sent, "EcuB");
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_as_sent, 10ms, port);
            eng.begin(connected_peers(sc_as_sent, at(0ms)));
            eng.sample(ecub_a, make_snap(at(0ms), 1, 0));
            // 100ms dropped
            eng.sample(ecub_a, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub_a, at(250ms));
            eng.sample(ecub_a, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Passed);
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(305ms)));
        }
    }

    // 6. Normal NG preserved: observed anomaly before disconnect or after restart fails immediately as Failed.
    {
        // 6a. Anomaly at 200ms after a dropped 100ms before disconnect -> Failed at 200ms.
        const Scenario sc_hold = read(kHead +
                                          "  - at_ms: 0\n"
                                          "    expect: { EcuB.level: 0 }\n"
                                          "    hold_for_ms: 500\n",
                                      cat);
        const std::size_t ecub = participant_index(sc_hold, "EcuB");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_hold, 10ms, port);
        eng.begin(connected_peers(sc_hold, at(0ms)));
        eng.sample(ecub, make_snap(at(0ms), 1, 0));
        // 100ms dropped
        eng.sample(ecub, make_snap(at(200ms), 3, 99)); // fresh anomaly before 250ms disconnect
        eng.peer_disconnected(ecub, at(250ms));
        eng.sample(ecub, make_snap(at(305ms), 1, 0));

        for (std::int64_t ms = 0; ms <= 520; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(200ms)));
    }
    {
        // 6b. Anomaly after restart on subsequent hold_for_ms -> Failed at 405ms.
        const Scenario sc_after = read(kHead +
                                           "  - at_ms: 0\n"
                                           "    wait_until: { EcuB.level: 42 }\n"
                                           "    timeout_ms: 500\n"
                                           "  - after_ms: 0\n"
                                           "    expect: { EcuB.level: 42 }\n"
                                           "    hold_for_ms: 150\n",
                                       cat);
        const std::size_t ecub = participant_index(sc_after, "EcuB");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_after, 10ms, port);
        eng.begin(connected_peers(sc_after, at(0ms)));
        eng.sample(ecub, make_snap(at(0ms), 1, 0));
        eng.sample(ecub, make_snap(at(100ms), 2, 0));
        eng.sample(ecub, make_snap(at(200ms), 3, 0));
        eng.peer_disconnected(ecub, at(250ms));
        eng.sample(ecub, make_snap(at(305ms), 1, 42));
        eng.sample(ecub, make_snap(at(405ms), 2, 99)); // post-restart anomaly

        for (std::int64_t ms = 0; ms <= 520; ms += 10)
        {
            if (eng.tick(at(std::chrono::milliseconds(ms))))
            {
                break;
            }
        }
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Failed);
        CHECK(eng.run().steps[1].code == "scenario-failed");
        CHECK(eng.run().steps[1].at == std::optional<SimTime>(at(405ms)));
    }

    // 7. Multi-participant isolation: EcuA (10ms) + EcuB (100ms).
    {
        const Scenario sc_multi = read(kHead + make_wait_yaml(true, "EcuA.level: 1, EcuB.level: 42", 500), cat);
        const std::size_t ecua = participant_index(sc_multi, "EcuA");
        const std::size_t ecub = participant_index(sc_multi, "EcuB");

        enum class MultiCase { BothClean, DropEcuBBeforeDisconnect, DropEcuAWhileEcuBRestarts };
        for (const MultiCase mc : {MultiCase::BothClean, MultiCase::DropEcuBBeforeDisconnect,
                                   MultiCase::DropEcuAWhileEcuBRestarts})
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_multi, 10ms, port);
            eng.begin(connected_peers(sc_multi, at(0ms)));

            std::uint64_t seqA = 0;
            for (std::int64_t ms = 0; ms <= 320; ms += 10)
            {
                ++seqA;
                if (mc == MultiCase::DropEcuAWhileEcuBRestarts && ms == 100)
                {
                    continue;
                }
                eng.sample(ecua, make_snap(at(std::chrono::milliseconds(ms)), seqA, ms >= 310 ? 1 : 0));
            }
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            if (mc != MultiCase::DropEcuBBeforeDisconnect)
            {
                eng.sample(ecub, make_snap(at(100ms), 2, 0));
            }
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            if (mc == MultiCase::BothClean)
            {
                CHECK(eng.run().status == ScenarioStatus::Passed);
                CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(310ms)));
            }
            else
            {
                CHECK(eng.run().status == ScenarioStatus::Incomplete);
                CHECK(eng.run().code == "scenario-missing-sample");
                if (mc == MultiCase::DropEcuBBeforeDisconnect)
                {
                    CHECK(eng.run().message.find("'EcuB'") != std::string::npos);
                }
                else
                {
                    CHECK(eng.run().message.find("'EcuA'") != std::string::npos);
                }
            }
        }
    }

    // 8. Post-reconnect off-grid sample without seq == 1 (including dropped post-restart seq == 1):
    //    must report Incomplete (scenario-missing-sample) for both matching and non-matching values,
    //    never corrupt Failed with 0 failed conditions.
    for (const bool is_wait : {true, false})
    {
        // 8a. Shifted restart where 305ms (seq == 1) was dropped and 405ms (seq == 2, val == 42 or 0) arrives.
        const Scenario sc_450 = read(kHead + make_wait_yaml(is_wait, "EcuB.level: 42", 450), cat);
        const std::size_t ecub = participant_index(sc_450, "EcuB");
        for (const std::int64_t val : {std::int64_t{42}, std::int64_t{0}})
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_450, 10ms, port);
            eng.begin(connected_peers(sc_450, at(0ms)));
            eng.sample(ecub, make_snap(at(0ms), 1, 0));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.peer_disconnected(ecub, at(150ms));
            eng.sample(ecub, make_snap(at(405ms), 2, val));

            for (std::int64_t ms = 0; ms <= 470; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            CHECK(eng.run().steps[0].code == "scenario-missing-sample");
        }

        // 8b. Same-generation off-grid reconnect (305ms seq == 4 val == 42) with timeout_ms: 350 -> Incomplete.
        {
            const Scenario sc_350 = read(kHead + make_wait_yaml(is_wait, "EcuB.level: 42", 350), cat);
            const std::size_t ecub_s = participant_index(sc_350, "EcuB");
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_350, 10ms, port);
            eng.begin(connected_peers(sc_350, at(0ms)));
            eng.sample(ecub_s, make_snap(at(0ms), 1, 0));
            eng.sample(ecub_s, make_snap(at(100ms), 2, 0));
            eng.peer_disconnected(ecub_s, at(150ms));
            eng.sample(ecub_s, make_snap(at(305ms), 4, 42));

            for (std::int64_t ms = 0; ms <= 370; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        }
    }

    // 9. Pre-disconnect unobserved first_step (first_step == nullopt):
    //    if samples arrived before disconnect without observing seq == 1, restart seq == 1 cannot erase it;
    //    if zero samples arrived before disconnect, clean seq == 1 restart still passes.
    for (const bool is_wait : {true, false})
    {
        const Scenario sc_u = read(kHead + make_wait_yaml(is_wait, "EcuB.level: 42", 500), cat);
        const std::size_t ecub = participant_index(sc_u, "EcuB");

        // 9a. 100ms (seq == 2), 200ms (seq == 3), disconnect 250ms, restart 305ms (seq == 1, val == 42) -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_u, 10ms, port);
            eng.begin(connected_peers(sc_u, std::nullopt));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-first-step-unobserved");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
            CHECK(eng.run().steps[0].code == "scenario-first-step-unobserved");
        }

        // 9b. seq == 0 drop before disconnect with first_step == nullopt + restart 305ms (seq == 1, val == 42) -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_u, 10ms, port);
            eng.begin(connected_peers(sc_u, std::nullopt));
            eng.sample(ecub, make_snap(at(0ms), 0, 0));
            // 100ms dropped
            eng.sample(ecub, make_snap(at(200ms), 0, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-first-step-unobserved");
        }

        // 9c. Unobserved first_step samples before disconnect + non-matching post-restart through timeout -> Incomplete.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_u, 10ms, port);
            eng.begin(connected_peers(sc_u, std::nullopt));
            eng.sample(ecub, make_snap(at(100ms), 2, 0));
            eng.sample(ecub, make_snap(at(200ms), 3, 0));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 0));
            eng.sample(ecub, make_snap(at(405ms), 2, 0));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-first-step-unobserved");
        }

        // 9d. Control: zero samples before disconnect with first_step == nullopt + clean seq == 1 restart -> Passed.
        {
            ImmediateAppliedPort port;
            ScenarioEngine eng(sc_u, 10ms, port);
            eng.begin(connected_peers(sc_u, std::nullopt));
            eng.peer_disconnected(ecub, at(250ms));
            eng.sample(ecub, make_snap(at(305ms), 1, 42));

            for (std::int64_t ms = 0; ms <= 520; ms += 10)
            {
                if (eng.tick(at(std::chrono::milliseconds(ms))))
                {
                    break;
                }
            }
            CHECK(eng.run().status == ScenarioStatus::Passed);
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(305ms)));
        }
    }

    // 10. Post-reconnect segment_from combined with stopped_at(P) (final_boundary == true, until == P):
    //     clean post-restart segment -> Failed (timeout); post-restart drop -> Incomplete (scenario-missing-sample).
    for (const bool drop_post_restart : {false, true})
    {
        const Scenario sc_stop = read(kHead + make_wait_yaml(true, "EcuB.level: 42", 500), cat);
        const std::size_t ecub = participant_index(sc_stop, "EcuB");
        ImmediateAppliedPort port;
        ScenarioEngine eng(sc_stop, 10ms, port, {}, nullptr, at(500ms));
        eng.begin(connected_peers(sc_stop, at(0ms)));
        eng.sample(ecub, make_snap(at(0ms), 1, 0));
        eng.sample(ecub, make_snap(at(100ms), 2, 0));
        eng.sample(ecub, make_snap(at(200ms), 3, 0));
        eng.peer_disconnected(ecub, at(250ms));
        eng.sample(ecub, make_snap(at(305ms), 1, 0));
        if (!drop_post_restart)
        {
            eng.sample(ecub, make_snap(at(405ms), 2, 0));
        }

        for (std::int64_t ms = 0; ms < 500; ms += 10)
        {
            CHECK(!eng.tick(at(std::chrono::milliseconds(ms))));
        }
        eng.stopped_at(at(500ms));
        if (!drop_post_restart)
        {
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].code == "scenario-timeout");
            CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(500ms)));
        }
        else
        {
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().code == "scenario-missing-sample");
            CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        }
    }
}
