// SPDX-License-Identifier: MIT
//
// Focused unit tests for Timeline Format 4 lifecycle recording:
// - `ecu_stopped` gaps on BOTH `sampled` (last real sample -> next real sample) and `written`
//   (stop submission -> next command) ONLY on confirmed intentional stop (never on failed/cancelled stop)
// - Explicit availability clear on confirmed stop
// - `break_hold` forcing an explicit point when the new generation starts with an equal value
// - Open trailing gaps and `close(limit)` clipping/cutoffs on both sampled and written series
// - Extra `--record` variable gap recording and closing
// - Captured write reflected `due` time on the actual restarted generation grid
#include "scenario_model.hpp"

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

ScenarioCatalog lifecycle_timeline_catalog()
{
    ScenarioCatalog cat = catalog();
    for (auto& p : cat)
    {
        p.wire_revision = 1;
        p.describe_availability = true;
        for (auto& v : p.variables)
        {
            v.reports_availability = true;
        }
    }
    return cat;
}

std::vector<control::VariableInfo> model_vars_with_avail()
{
    auto vars = model_variables();
    for (auto& v : vars)
    {
        v.availability = control::Availability::Active;
    }
    return vars;
}

const TimelineRecord::Series* find_series(const TimelineRecord& record, std::size_t variable, bool sampled)
{
    for (const TimelineRecord::Series& s : record.series())
    {
        if (s.variable == variable && s.sampled == sampled)
        {
            return &s;
        }
    }
    return nullptr;
}

struct LifecycleFakePort final : ScenarioPort
{
    std::uint64_t next_ticket = 1;
    std::vector<control::OperationResult> results;
    PeerActionResult next_stop_result = PeerActionResult::success();
    PeerActionResult next_start_result = PeerActionResult::success();
    std::optional<SimTime> override_applied_at;
    std::function<void(const ScenarioStep&, bool)> on_action;

    std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
    {
        const std::uint64_t ticket = next_ticket++;
        control::OperationResult res;
        res.seq = ticket;
        res.request.at = at;
        res.request.writes = writes;
        for (const auto& w : writes)
        {
            auto it = std::find_if(res.targets.begin(), res.targets.end(),
                                   [&](const control::TargetResult& t) { return t.peer == w.peer; });
            if (it == res.targets.end())
            {
                control::TargetResult tr;
                tr.peer = w.peer;
                tr.status = control::TargetStatus::Applied;
                tr.applied_at = override_applied_at.value_or(at);
                tr.applied_writes = 1;
                res.targets.push_back(std::move(tr));
            }
            else
            {
                it->applied_writes = it->applied_writes.value_or(0) + 1;
            }
        }
        results.push_back(std::move(res));
        return ticket;
    }

    void settle() override {}

    std::optional<control::OperationResult> result(std::uint64_t ticket) override
    {
        for (const auto& r : results)
        {
            if (r.seq == ticket)
            {
                return r;
            }
        }
        return std::nullopt;
    }

    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }

    PeerActionResult peer_action(const ScenarioStep& step, bool submit) override
    {
        if (on_action)
        {
            on_action(step, submit);
        }
        return step.kind == StepKind::Stop ? next_stop_result : next_start_result;
    }
};

} // namespace

TEST_CASE(timeline_ecu_stopped_gaps_break_hold_availability_and_reflected_due)
{
    const ScenarioCatalog cat = lifecycle_timeline_catalog();
    const Scenario sc = read(
        "vehicle_sil_scenario: 2\n"
        "samples: as_sent\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    set: { Body.ratio: 0.6 }\n"
        "  - at_ms: 20\n"
        "    expect: { Body.level: { eq: 100, availability: active } }\n"
        "  - at_ms: 30\n"
        "    stop: Body\n"
        "  - after_ms: 20\n"
        "    start: Body\n"
        "  - after_ms: 10\n"
        "    set: { Body.ratio: 0.8 }\n"
        "  - after_ms: 20\n"
        "    expect: { Body.level: { eq: 100, availability: active } }\n",
        cat);

    RecordedVariable extra_var;
    extra_var.text = "Body.body.speed";
    extra_var.participant = "Body";
    extra_var.name = "body.speed";
    extra_var.type = control::ValueType::Real;
    extra_var.step = 10ms;

    TimelineRecord record(sc, {}, std::span<const RecordedVariable>(&extra_var, 1));
    record.peer_generation(PeerGeneration{"Body", 1, at(0ms), "zero", 0});

    LifecycleFakePort port;
    // Generation 2 starts with first_step = 75ms (non-zero offset on 10ms grid -> writes at 90ms apply at 95ms).
    ScenarioEngine engine(sc, 10ms, port, nullptr, &record);
    port.on_action = [&](const ScenarioStep& step, bool) {
        if (step.kind == StepKind::Start)
        {
            const auto vars = model_vars_with_avail();
            engine.peer_started("Body", EnginePeer{true, vars, at(75ms)});
            record.peer_generation(PeerGeneration{"Body", 2, at(75ms), "unknown", 0});
        }
    };

    // Initial peers: Body connected with first_step = 0ms.
    const auto vars = model_vars_with_avail();
    engine.begin({EnginePeer{true, vars, at(0ms)}, EnginePeer{true, vars, at(0ms)}});

    auto push_body_sample = [&](SimTime t, std::int64_t level, std::int64_t speed, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values.resize(vars.size(), std::int64_t{0});
        for (std::size_t i = 0; i < vars.size(); ++i)
        {
            if (vars[i].name == "level") snap->values[i] = level;
            if (vars[i].name == "body.speed") snap->values[i] = static_cast<double>(speed);
        }
        engine.sample(0, snap);
    };
    auto push_body_avail = [&](SimTime t, control::Availability st) {
        auto av = std::make_shared<control::AvailabilitySnapshot>();
        av->time = t;
        av->states.assign(vars.size(), st);
        av->since.assign(vars.size(), t);
        engine.availability(0, av);
    };

    // Gen 1 samples & availability at 0ms, 10ms, and 20ms (value=100).
    CHECK(!engine.tick(at(0ms)));
    push_body_avail(at(10ms), control::Availability::Active);
    push_body_sample(at(10ms), 100, 500, 2);
    CHECK(!engine.tick(at(10ms)));
    push_body_sample(at(20ms), 100, 500, 3);
    CHECK(!engine.tick(at(20ms)));
    // Stop at 30ms (confirmed at 30ms; step end = 40ms).
    CHECK(!engine.tick(at(30ms)));
    // Wait after_ms: 20 -> start at 60ms (confirmed at 60ms; step end = 70ms).
    CHECK(!engine.tick(at(40ms)));
    CHECK(!engine.tick(at(50ms)));
    CHECK(!engine.tick(at(60ms)));
    // Set at 80ms -> due on gen 2 grid (75ms + 10ms = 85ms)!
    port.on_action = nullptr;
    port.override_applied_at = at(85ms);
    CHECK(!engine.tick(at(70ms)));
    // Gen 2 first sample at 75ms has the SAME value (100, 500) as gen 1's last sample!
    push_body_avail(at(75ms), control::Availability::Active);
    push_body_sample(at(75ms), 100, 500, 1);
    CHECK(!engine.tick(at(80ms)));
    CHECK(!engine.tick(at(90ms)));
    push_body_sample(at(95ms), 100, 500, 3);
    CHECK(!engine.tick(at(100ms)));
    CHECK(engine.tick(at(110ms)));
    CHECK(engine.run().status == ScenarioStatus::Passed);

    // Find variable indices.
    std::size_t throttle_idx = 0, level_idx = 0;
    for (std::size_t i = 0; i < sc.variables.size(); ++i)
    {
        if (sc.variables[i].name == "ratio") throttle_idx = i;
        if (sc.variables[i].name == "level") level_idx = i;
    }
    const std::size_t speed_idx = sc.variables.size(); // extra --record variable

    // 1. Written series for Body.throttle: ecu_stopped gap from stop submission (30ms) to next command (80ms),
    //    and gen-2 write captures reflected due time = 85ms on gen-2 grid (first_step=75ms, step=10ms).
    const auto* w_series = find_series(record, throttle_idx, /*sampled=*/false);
    CHECK(w_series != nullptr);
    CHECK_EQ(w_series->gaps.size(), std::size_t{1});
    CHECK(w_series->gaps[0].kind == "ecu_stopped");
    CHECK(w_series->gaps[0].after == at(30ms));
    CHECK(w_series->gaps[0].before == at(80ms));
    CHECK_EQ(w_series->gaps[0].from_generation, std::uint64_t{1});
    CHECK(w_series->gaps[0].to_generation == std::optional<std::uint64_t>(2));
    CHECK_EQ(w_series->written.size(), std::size_t{2});
    CHECK(w_series->written[0].at == at(10ms));
    CHECK(w_series->written[0].due == std::optional<SimTime>(at(10ms)));
    CHECK(w_series->written[1].at == at(80ms));
    CHECK(w_series->written[1].due == std::optional<SimTime>(at(85ms)));

    // 2. Sampled series for Body.level: ecu_stopped gap from last real gen-1 sample (20ms) to first real gen-2
    //    sample (75ms), break_hold forced explicit non-repeating point despite equal value 100, and availability
    //    explicitly cleared to nullopt at confirmed stop time (30ms).
    const auto* s_series = find_series(record, level_idx, /*sampled=*/true);
    CHECK(s_series != nullptr);
    CHECK_EQ(s_series->gaps.size(), std::size_t{1});
    CHECK(s_series->gaps[0].kind == "ecu_stopped");
    CHECK(s_series->gaps[0].after == at(20ms));
    CHECK(s_series->gaps[0].before == at(75ms));
    CHECK_EQ(s_series->gaps[0].from_generation, std::uint64_t{1});
    CHECK(s_series->gaps[0].to_generation == std::optional<std::uint64_t>(2));
    // First point at 10ms (100), second explicit non-repeating point at 75ms (100) via break_hold!
    std::vector<SimTime> emitted_times;
    for (const auto& pt : s_series->samples)
    {
        if (!pt.repeats) emitted_times.push_back(pt.first);
    }
    CHECK_EQ(emitted_times.size(), std::size_t{2});
    CHECK(emitted_times[0] == at(10ms));
    CHECK(emitted_times[1] == at(75ms));
    // Explicit availability transitions: Active@10ms -> nullopt@30ms -> Active@75ms.
    CHECK_EQ(s_series->availability.size(), std::size_t{3});
    CHECK(s_series->availability[0].at == at(10ms));
    CHECK(s_series->availability[0].state == std::optional<control::Availability>(control::Availability::Active));
    CHECK(s_series->availability[1].at == at(30ms));
    CHECK(!s_series->availability[1].state.has_value());
    CHECK(s_series->availability[2].at == at(75ms));
    CHECK(s_series->availability[2].state == std::optional<control::Availability>(control::Availability::Active));

    // 3. Extra --record variable (Body.speed) also gets ecu_stopped gap (20ms -> 75ms) & break_hold.
    const auto* e_series = find_series(record, speed_idx, /*sampled=*/true);
    CHECK(e_series != nullptr);
    CHECK_EQ(e_series->gaps.size(), std::size_t{1});
    CHECK(e_series->gaps[0].kind == "ecu_stopped");
    CHECK(e_series->gaps[0].after == at(20ms));
    CHECK(e_series->gaps[0].before == at(75ms));
    CHECK_EQ(e_series->gaps[0].from_generation, std::uint64_t{1});
    CHECK(e_series->gaps[0].to_generation == std::optional<std::uint64_t>(2));
}

TEST_CASE(timeline_no_ecu_stopped_gap_on_failed_or_cancelled_stop_and_close_clips_both_series)
{
    const ScenarioCatalog cat = lifecycle_timeline_catalog();
    const Scenario sc = read(
        "vehicle_sil_scenario: 2\n"
        "samples: as_sent\n"
        "steps:\n"
        "  - at_ms: 10\n"
        "    set: { Body.ratio: 0.6 }\n"
        "  - at_ms: 20\n"
        "    expect: { Body.level: 100 }\n"
        "  - at_ms: 30\n"
        "    stop: Body\n",
        cat);

    // A. Abnormal/forced stop failure emits NO ecu_stopped gap.
    for (const PeerActionResult& bad :
         {PeerActionResult::failure("forced stop"), PeerActionResult::cancelled()})
    {
        TimelineRecord rec(sc);
        rec.peer_generation(PeerGeneration{"Body", 1, at(0ms), "zero", 0});
        LifecycleFakePort port;
        port.next_stop_result = bad;
        ScenarioEngine eng(sc, 10ms, port, nullptr, &rec);
        const auto vars = model_vars_with_avail();
        eng.begin({EnginePeer{true, vars, at(0ms)}, EnginePeer{true, vars, at(0ms)}});
        CHECK(!eng.tick(at(0ms)));
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = at(20ms);
        snap->sequence = 3;
        snap->values.resize(vars.size(), std::int64_t{100});
        eng.sample(0, snap);
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(20ms)));
        CHECK(eng.tick(at(30ms)));
        for (const auto& s : rec.series())
        {
            CHECK(s.gaps.empty());
        }
    }

    // B. TimelineRecord::close(limit) clips BOTH sampled and written gaps (turning before > limit into open trailing gap,
    //    and erasing gaps with after > limit).
    {
        TimelineRecord rec(sc);
        rec.peer_generation(PeerGeneration{"Body", 1, at(0ms), "zero", 0});
        rec.written(0, 0, at(10ms), control::Value{60.0}, false, 60.0, at(10ms));
        rec.sampled(1, at(20ms), control::Value{std::int64_t{100}});
        rec.ecu_stopped(0, at(35ms), at(30ms));
        rec.ecu_stopped(1, at(35ms), at(30ms));
        rec.peer_generation(PeerGeneration{"Body", 2, at(80ms), "unknown", 0});
        rec.written(0, 0, at(90ms), control::Value{80.0}, false, 80.0, at(90ms));
        rec.sampled(1, at(80ms), control::Value{std::int64_t{100}});
        rec.close(at(50ms)); // clips both written (before=90) and sampled (before=80) to open trailing gaps!

        const auto* ws = find_series(rec, 0, false);
        const auto* ss = find_series(rec, 1, true);
        CHECK(ws != nullptr && ss != nullptr);
        CHECK_EQ(ws->gaps.size(), std::size_t{1});
        CHECK(ws->gaps[0].after == at(30ms));
        CHECK(!ws->gaps[0].before.has_value());
        CHECK(!ws->gaps[0].to_generation.has_value());

        CHECK_EQ(ss->gaps.size(), std::size_t{1});
        CHECK(ss->gaps[0].after == at(20ms));
        CHECK(!ss->gaps[0].before.has_value());
        CHECK(!ss->gaps[0].to_generation.has_value());
    }
    {
        TimelineRecord rec(sc);
        rec.peer_generation(PeerGeneration{"Body", 1, at(0ms), "zero", 0});
        rec.written(0, 0, at(10ms), control::Value{60.0}, false, 60.0, at(10ms));
        rec.sampled(1, at(20ms), control::Value{std::int64_t{100}});
        rec.ecu_stopped(0, at(35ms), at(30ms));
        rec.ecu_stopped(1, at(35ms), at(30ms));
        rec.close(at(15ms)); // clips before both after_ms (30ms and 20ms) -> both gaps erased!
        for (const auto& s : rec.series())
        {
            CHECK(s.gaps.empty());
        }
    }
}

TEST_CASE(timeline_incomplete_close_record_preserves_confirmed_ecu_stopped_gaps_and_availability_clears)
{
    const ScenarioCatalog cat = lifecycle_timeline_catalog();

    // Counterexample 1: Write-only scenario cut short while stopped after a confirmed `stop: Body`.
    // `close_record()` must not clamp `recorded_to` back to the earlier write (10ms) and erase
    // the confirmed written `ecu_stopped` gap (`after = 40ms`).
    {
        const Scenario sc = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    set: { Body.ratio: 0.6 }\n"
            "  - at_ms: 40\n"
            "    stop: Body\n"
            "  - after_ms: 5000\n"
            "    start: Body\n",
            cat);

        TimelineRecord rec(sc);
        rec.peer_generation(PeerGeneration{"Body", 1, at(0ms), "zero", 0});
        LifecycleFakePort port;
        ScenarioEngine eng(sc, 10ms, port, nullptr, &rec);
        const auto vars = model_vars_with_avail();
        eng.begin({EnginePeer{true, vars, at(0ms)}, EnginePeer{true, vars, at(0ms)}});

        CHECK(!eng.tick(at(0ms)));
        CHECK(!eng.tick(at(10ms)));
        CHECK(!eng.tick(at(40ms))); // stop: Body confirmed at 40ms
        CHECK(!eng.tick(at(500ms)));
        eng.cut_short();

        const ScenarioRun& run = eng.run();
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(rec.recorded_to() >= at(40ms));
        CHECK(rec.recorded_to() <= at(500ms));

        const auto* ws = find_series(rec, 0, /*sampled=*/false);
        CHECK(ws != nullptr);
        CHECK_EQ(ws->gaps.size(), std::size_t{1});
        CHECK(ws->gaps[0].kind == "ecu_stopped");
        CHECK(ws->gaps[0].after == at(40ms));
        CHECK(!ws->gaps[0].before.has_value());
        CHECK_EQ(ws->gaps[0].from_generation, std::uint64_t{1});
        CHECK(!ws->gaps[0].to_generation.has_value());
    }

    // Counterexample 2: `set` at 10ms, `stop: Body` at 40ms (last gen-1 sample at 30ms, availability
    // cleared at 40ms), `start: Body` at 80ms where gen 2 emits no observed first step (so `last_seen_`
    // remains 30ms), then `expect` at 100ms ends Incomplete (`scenario-first-step-unobserved`) at
    // tick(110ms). `close_record()` must NOT clamp `to` back to `last_seen_` (30ms) and erase the
    // written `ecu_stopped` gap (after=40ms) or the explicit availability clear (at=40ms).
    {
        const Scenario sc = read(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    set: { Body.ratio: 0.6 }\n"
            "  - at_ms: 20\n"
            "    expect: { Body.level: { eq: 100, availability: active } }\n"
            "  - at_ms: 40\n"
            "    stop: Body\n"
            "  - after_ms: 30\n"
            "    start: Body\n"
            "  - after_ms: 10\n"
            "    expect: { Body.level: 100 }\n",
            cat);

        TimelineRecord rec(sc);
        rec.peer_generation(PeerGeneration{"Body", 1, at(0ms), "zero", 0});
        LifecycleFakePort port;
        ScenarioEngine eng(sc, 10ms, port, nullptr, &rec);
        const auto vars = model_vars_with_avail();
        port.on_action = [&](const ScenarioStep& step, bool) {
            if (step.kind == StepKind::Start)
            {
                eng.peer_started("Body", EnginePeer{true, vars, std::nullopt});
                rec.peer_generation(PeerGeneration{"Body", 2, std::nullopt, "unknown", 0});
            }
        };
        eng.begin({EnginePeer{true, vars, at(0ms)}, EnginePeer{true, vars, at(0ms)}});

        auto send_body = [&](std::chrono::milliseconds t, std::uint64_t seq) {
            auto snap = std::make_shared<control::Snapshot>();
            snap->time = at(t);
            snap->sequence = seq;
            snap->values.resize(vars.size(), std::int64_t{0});
            for (std::size_t i = 0; i < vars.size(); ++i)
            {
                if (vars[i].name == "level") snap->values[i] = std::int64_t{100};
                if (vars[i].name == "ratio") snap->values[i] = 0.6;
            }
            eng.sample(0, std::move(snap));
        };
        auto send_avail = [&](std::chrono::milliseconds t, control::Availability st) {
            auto av = std::make_shared<control::AvailabilitySnapshot>();
            av->time = at(t);
            av->states.assign(vars.size(), st);
            av->since.assign(vars.size(), at(t));
            eng.availability(0, std::move(av));
        };

        send_avail(0ms, control::Availability::Active);
        send_body(0ms, 1);
        CHECK(!eng.tick(at(0ms)));
        send_body(10ms, 2);
        CHECK(!eng.tick(at(10ms)));
        send_body(20ms, 3);
        CHECK(!eng.tick(at(20ms)));
        send_body(30ms, 4);
        CHECK(!eng.tick(at(30ms)));
        // Stop confirmed at 40ms (last real gen-1 sample is 30ms; availability cleared at 40ms).
        CHECK(!eng.tick(at(40ms)));
        CHECK(!eng.tick(at(50ms)));
        CHECK(!eng.tick(at(60ms)));
        CHECK(!eng.tick(at(70ms)));
        // Start confirmed at 80ms; no gen-2 samples arrive so `last_seen_` stays at 30ms and
        // `first_step_ms` stays unobserved.
        CHECK(!eng.tick(at(80ms)));
        CHECK(!eng.tick(at(90ms)));
        CHECK(!eng.tick(at(100ms)));
        CHECK(eng.tick(at(110ms))); // expect at 100ms -> Incomplete (scenario-first-step-unobserved)

        const ScenarioRun& run = eng.run();
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(run.code == "scenario-first-step-unobserved");
        CHECK(rec.recorded_to() == at(100ms));

        const auto* ws = find_series(rec, 0, /*sampled=*/false);
        CHECK(ws != nullptr);
        CHECK_EQ(ws->gaps.size(), std::size_t{1});
        CHECK(ws->gaps[0].kind == "ecu_stopped");
        CHECK(ws->gaps[0].after == at(40ms));
        CHECK(!ws->gaps[0].before.has_value());

        const auto* ss = find_series(rec, 1, /*sampled=*/true);
        CHECK(ss != nullptr);
        CHECK_EQ(ss->gaps.size(), std::size_t{1});
        CHECK(ss->gaps[0].kind == "ecu_stopped");
        CHECK(ss->gaps[0].after == at(30ms));
        CHECK(!ss->gaps[0].before.has_value());
        // Explicit availability clear at 40ms is preserved!
        bool saw_stop_clear = false;
        for (const auto& av : ss->availability)
        {
            if (av.at == at(40ms) && !av.state.has_value())
            {
                saw_stop_clear = true;
            }
        }
        CHECK(saw_stop_clear);
    }
}
