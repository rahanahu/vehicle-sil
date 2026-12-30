// SPDX-License-Identifier: MIT
//
// Pure single-threaded fake-port unit tests for ScenarioEngine peer lifecycle state machine:
// - Default non-pure ScenarioPort::peer_action rejection
// - Sequential barrier (no lookahead, single submit when due with done_ == index, outside observe)
// - Stop barrier: target background dither suppression (top-level inputs & step-level dither),
//   surviving peer continuity, mixed-peer ticket judgment & rejection before stop
// - Confirmed-stop local teardown (lines_, placements, TimelineRecord waiting_dither_, queued &
//   extra samples, disconnects, availability, coverage/sequence, both first-step caches) vs failed
//   and cancelled stops preserving state
// - Targeted rebind on start, runtime stopped-access rejection, unknown-first-step deferral until
//   submission window & scenario-write expiry (including parallel conflict preflight)
// - Terminal drain paths without end_ms_ (pass, skip, group join, tick, split settle, stop_at,
//   refused trailing grid, unresolved cancellation, unchanged non-lifecycle behavior)
// - ScenarioEngine::superseded() preserving established independent failures while yielding
//   disconnected writes caused by participant faults, keeping assertion/timeout tails only
#include "scenario_model.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

ScenarioCatalog lifecycle_catalog()
{
    ScenarioCatalog cat = catalog();
    cat[2].unusable.clear();
    cat[2].step = 10ms;
    cat[2].variables = model_variables();
    cat[2].initially_stopped = true;
    for (auto& p : cat)
    {
        p.wire_revision = 1;
        p.describe_availability = true;
        for (auto& v : p.variables)
        {
            v.reports_availability = true;
        }
    }
    CatalogParticipant variant_only;
    variant_only.name = "VariantOnly";
    variant_only.not_in_variant = true;
    cat.push_back(std::move(variant_only));
    return cat;
}

std::vector<control::VariableInfo> model_variables_with_availability()
{
    auto vars = model_variables();
    for (auto& v : vars)
    {
        v.availability = control::Availability::Active;
    }
    return vars;
}

std::shared_ptr<control::Snapshot> make_snapshot(SimTime time, std::uint64_t seq, std::int64_t level,
                                                 double speed = 0.0)
{
    auto snap = std::make_shared<control::Snapshot>();
    snap->time = time;
    snap->sequence = seq;
    snap->values = {control::Value{level},       control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                    control::Value{false},       control::Value{0.0},             control::Value{std::int64_t{-1}},
                    control::Value{std::int64_t{-1}}, control::Value{false},      control::Value{speed}};
    return snap;
}

std::shared_ptr<control::AvailabilitySnapshot> make_availability(SimTime time, control::Availability state)
{
    auto snap = std::make_shared<control::AvailabilitySnapshot>();
    snap->time = time;
    snap->states.assign(model_variables().size(), state);
    snap->since.assign(model_variables().size(), time);
    return snap;
}

std::size_t participant_index(const Scenario& s, std::string_view name)
{
    for (std::size_t i = 0; i < s.participants.size(); ++i)
    {
        if (s.participants[i].name == name)
        {
            return i;
        }
    }
    throw unit::Failure("missing participant: " + std::string(name));
}

struct ScriptedPeerWorld : World
{
    std::function<PeerActionResult(const ScenarioStep&, bool)> on_peer_action{};

    PeerActionResult peer_action(const ScenarioStep& step, bool submit) override
    {
        if (on_peer_action)
        {
            return on_peer_action(step, submit);
        }
        return PeerActionResult::success();
    }
};

/// Standalone fake ScenarioPort for direct ScenarioEngine tick-by-tick tests without World::run().
struct ManualPeerPort final : ScenarioPort
{
    std::function<PeerActionResult(const ScenarioStep&, bool)> on_peer_action{};
    std::uint64_t next_ticket = 0;
    std::map<std::uint64_t, control::OperationResult> ops;

    PeerActionResult peer_action(const ScenarioStep& step, bool submit) override
    {
        if (on_peer_action)
        {
            return on_peer_action(step, submit);
        }
        return PeerActionResult::success();
    }

    std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
    {
        const std::uint64_t ticket = ++next_ticket;
        control::OperationResult op;
        op.seq = ticket;
        op.request.at = at;
        op.request.writes = std::move(writes);
        for (const auto& w : op.request.writes)
        {
            if (std::none_of(op.targets.begin(), op.targets.end(),
                             [&w](const control::TargetResult& t) { return t.peer == w.peer; }))
            {
                op.targets.push_back(control::TargetResult{w.peer, control::TargetStatus::Queued, std::nullopt, false, ""});
            }
        }
        ops[ticket] = std::move(op);
        return ticket;
    }

    void settle() override {}

    std::optional<control::OperationResult> result(std::uint64_t ticket) override
    {
        const auto it = ops.find(ticket);
        return it == ops.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
    }

    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }

    void apply(std::uint64_t ticket, SimTime applied_at)
    {
        auto& op = ops.at(ticket);
        for (auto& target : op.targets)
        {
            const std::uint32_t count = static_cast<std::uint32_t>(std::count_if(
                op.request.writes.begin(), op.request.writes.end(),
                [&target](const control::PeerWrite& w) { return w.peer == target.peer; }));
            target.status = control::TargetStatus::Applied;
            target.applied_at = applied_at;
            target.applied_writes = count;
        }
    }

    [[nodiscard]] std::size_t write_calls() const noexcept { return static_cast<std::size_t>(next_ticket); }
};

} // namespace

TEST_CASE(scenario_peer_lifecycle_default_port_rejects_and_barrier_prevents_lookahead)
{
    // 1. Default ScenarioPort rejects peer actions with scenario-peer and zero writes.
    {
        const Scenario s = read(kHead + "  - at_ms: 20\n    stop: Body\n  - set: { Door.level: 5 }\n");
        World default_port;
        const ScenarioRun run = default_port.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-peer");
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK_EQ(default_port.write_calls(), std::size_t{0});
    }

    // 2. No lookahead past stop/start: peer_action submits ONCE when due with done_ == index,
    //    blocks successor steps while Pending, and ends at next_tick_after(now_).
    {
        struct TrackingPort : World
        {
            std::vector<std::pair<std::string, bool>> calls;
            PeerActionResult next_reply = PeerActionResult::pending();

            PeerActionResult peer_action(const ScenarioStep& step, bool submit) override
            {
                calls.emplace_back(step.text, submit);
                return std::exchange(next_reply, PeerActionResult::pending());
            }
        } port;

        const Scenario s = read(kHead +
                                "  - at_ms: 0\n"
                                "    expect: { Body.level: 0 }\n"
                                "  - at_ms: 50\n"
                                "    stop: Body\n"
                                "  - after_ms: 30\n"
                                "    start: Body\n"
                                "  - set: { Door.level: 7 }\n");
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({EnginePeer{true, model_variables()}, EnginePeer{true, model_variables()}});
        engine.sample(0, make_snapshot(at(0ms), 1, 0));

        // Before 50ms: expect passes at tick(10ms), stop is NOT submitted early (no lookahead).
        for (int ms = 0; ms < 50; ms += 10)
        {
            CHECK(!engine.tick(at(std::chrono::milliseconds(ms))));
            CHECK(port.calls.empty());
        }
        CHECK(engine.run().steps[0].status == StepStatus::Passed);

        // At 50ms: stop submits ONCE (submit == true), stays Pending.
        CHECK(!engine.tick(at(50ms)));
        CHECK_EQ(port.calls.size(), std::size_t{1});
        CHECK(port.calls[0] == std::make_pair(std::string("stop Body"), true));
        CHECK(engine.run().steps[1].status == StepStatus::Running);
        CHECK(engine.run().steps[1].start == at(50ms));

        // At 60ms: stop polls (submit == false), still Pending.
        CHECK(!engine.tick(at(60ms)));
        CHECK_EQ(port.calls.size(), std::size_t{2});
        CHECK(port.calls[1] == std::make_pair(std::string("stop Body"), false));

        // At 70ms: stop completes cleanly -> at=70ms, end=next_tick_after(70ms)=80ms.
        // Next step is after_ms: 30 -> due at 110ms.
        port.next_reply = PeerActionResult::success();
        CHECK(!engine.tick(at(70ms)));
        CHECK(engine.run().steps[1].status == StepStatus::Passed);
        CHECK(engine.run().steps[1].at == at(70ms));
        CHECK(engine.run().steps[1].end == at(80ms));
        CHECK_EQ(port.calls.size(), std::size_t{3});

        // 80ms, 90ms, 100ms: start is NOT submitted yet.
        for (int ms = 80; ms <= 100; ms += 10)
        {
            CHECK(!engine.tick(at(std::chrono::milliseconds(ms))));
            CHECK_EQ(port.calls.size(), std::size_t{3});
        }

        // At 110ms: start submits ONCE (submit == true), stays Pending.
        CHECK(!engine.tick(at(110ms)));
        CHECK_EQ(port.calls.size(), std::size_t{4});
        CHECK(port.calls[3] == std::make_pair(std::string("start Body"), true));

        // At 120ms: start fails -> step fails with scenario-peer, Door.level write is never issued.
        port.next_reply = PeerActionResult::failure("start failed");
        CHECK(engine.tick(at(120ms)));
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[2].status == StepStatus::Failed);
        CHECK(engine.run().steps[2].code == "scenario-peer");
        CHECK(engine.run().steps[2].message == "start failed");
        CHECK(engine.run().steps[3].status == StepStatus::NotRun);
        CHECK_EQ(port.write_calls(), std::size_t{0});
    }

    // 3. Peer action is NOT issued while an earlier step is still open (done_ != index) and
    //    never inside observe() while earlier samples are still being drained.
    {
        int peer_calls = 0;
        ScriptedPeerWorld port;
        port.on_peer_action = [&](const ScenarioStep&, bool submit) {
            CHECK(submit);
            ++peer_calls;
            return PeerActionResult::success();
        };
        const Scenario s = read(kHead +
                                "  - at_ms: 0\n"
                                "    expect: { Body.level: 0 }\n"
                                "    hold_for_ms: 30\n"
                                "  - after_ms: 0\n"
                                "    stop: Body\n");
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({EnginePeer{true, model_variables()}});
        for (int ms = 0; ms <= 30; ms += 10)
        {
            engine.sample(0, make_snapshot(at(std::chrono::milliseconds(ms)), static_cast<std::uint64_t>(ms / 10 + 1), 0));
        }
        CHECK(!engine.tick(at(0ms)));
        CHECK(!engine.tick(at(10ms)));
        CHECK(!engine.tick(at(20ms)));
        CHECK(!engine.tick(at(30ms)));
        CHECK_EQ(peer_calls, 0); // hold_for_ms closes after 30ms sample is observed at tick(40ms)
        CHECK(engine.tick(at(40ms)));
        CHECK_EQ(peer_calls, 1);
        CHECK(engine.run().status == ScenarioStatus::Passed);
    }
}

TEST_CASE(scenario_peer_lifecycle_stop_barrier_suppresses_target_dither_and_judges_mixed_tickets)
{
    // 1. Both top-level `inputs` and step-level `dither`: target's background grids stop at the
    //    stop barrier while surviving peer's background grids continue undisturbed.
    for (const bool step_level_dither : {false, true})
    {
        for (const bool split_settle : {false, true})
        {
            struct BarrierWorld : World
            {
                int stop_submits = 0;
                int stop_polls = 0;
                std::vector<SimTime> body_writes;
                std::vector<SimTime> door_writes;
                bool allow_stop_finish = false;

                std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime time) override
                {
                    for (const auto& w : writes)
                    {
                        if (w.peer == "Body")
                        {
                            body_writes.push_back(time);
                        }
                        else if (w.peer == "Door")
                        {
                            door_writes.push_back(time);
                        }
                    }
                    return World::write(std::move(writes), time);
                }

                PeerActionResult peer_action(const ScenarioStep& step, bool submit) override
                {
                    CHECK(step.kind == StepKind::Stop);
                    if (submit)
                    {
                        ++stop_submits;
                        return PeerActionResult::pending();
                    }
                    ++stop_polls;
                    return allow_stop_finish || stop_polls >= 2 ? PeerActionResult::success()
                                                                : PeerActionResult::pending();
                }
            } port;
            port.settle_before_write = split_settle;

            const std::string yaml = step_level_dither
                                         ? (kHead +
                                            "  - set: { Body.level: 20, Door.level: 30 }\n"
                                            "  - dither:\n"
                                            "      Body.level: { triangle: { amplitude: 2, period_ms: 80 } }\n"
                                            "      Door.level: { triangle: { amplitude: 2, period_ms: 80 } }\n"
                                            "  - at_ms: 20\n"
                                            "    stop: Body\n"
                                            "  - after_ms: 30\n"
                                            "    expect: { Door.level: { ge: 28, le: 32 } }\n")
                                         : (kDitherHead +
                                            "inputs:\n"
                                            "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                            "  Door.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                            "steps:\n"
                                            "  - set: { Body.level: 20, Door.level: 30 }\n"
                                            "  - at_ms: 20\n"
                                            "    stop: Body\n"
                                            "  - after_ms: 30\n"
                                            "    expect: { Door.level: { ge: 28, le: 32 } }\n");

            const Scenario s = read(yaml);
            const ScenarioRun run = port.run(s);
            CHECK(run.status == ScenarioStatus::Passed);
            CHECK_EQ(port.stop_submits, 1);
            // Body received no background grid writes after 20ms (suppressed at stop barrier and retired).
            CHECK(std::none_of(port.body_writes.begin(), port.body_writes.end(),
                               [](SimTime t) { return t > at(20ms); }));
            // Door continued receiving background grid writes while Body was stopping and after stop.
            CHECK(std::any_of(port.door_writes.begin(), port.door_writes.end(),
                              [](SimTime t) { return t >= at(40ms); }));
        }
    }

    // 2. Mixed-peer background grid ticket touching target ECU is fully judged before stop;
    //    rejection on that mixed ticket prevents stop from ever being issued and fails cleanly.
    for (const bool split_settle : {false, true})
    {
        struct MixedRejectWorld : World
        {
            int stops = 0;
            bool saw_mixed_20ms = false;

            std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime time) override
            {
                if (time == at(20ms) && writes.size() == 2)
                {
                    saw_mixed_20ms = true;
                }
                return World::write(std::move(writes), time);
            }

            PeerActionResult peer_action(const ScenarioStep& step, bool) override
            {
                if (step.kind == StepKind::Stop)
                {
                    ++stops;
                }
                return PeerActionResult::success();
            }
        } port;
        port.settle_before_write = split_settle;
        port.superseded = true;

        // Body.level = 11 + triangle(20ms, amp=2, period=80ms) = 13 -> ModelEcu rejects level==13!
        const Scenario s = read(kDitherHead +
                                "inputs:\n"
                                "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                "  Door.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                "steps:\n"
                                "  - set: { Body.level: 11, Door.level: 30 }\n"
                                "  - at_ms: 20\n"
                                "    stop: Body\n");
        const ScenarioRun run = port.run(s);
        CHECK(port.saw_mixed_20ms);
        CHECK_EQ(port.stops, 0);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::Failed);
        CHECK(run.steps[1].code == "scenario-write");
    }
}

TEST_CASE(scenario_peer_lifecycle_teardown_clears_target_state_and_preserves_other_peers)
{
    // 1. Confirmed stop clears lines_, placements, real TimelineRecord waiting_dither_, queued &
    //    extra samples, disconnects, availability, coverage/sequence, and both first-step caches
    //    for Body while preserving Door's state, history, and prior verdicts.
    {
        ManualPeerPort port;
        const Scenario s = read(kHead +
                                "  - at_ms: 0\n"
                                "    set: { Door.level: 40 }\n"
                                "  - at_ms: 0\n"
                                "    dither: { Body.level: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                "  - at_ms: 10\n"
                                "    stop: Body\n"
                                "  - start: Body\n"
                                "  - after_ms: 10\n"
                                "    set: { Body.level: 50 }\n"
                                "  - after_ms: 10\n"
                                "    expect: { Door.level: 40, Body.level: 50 }\n");

        const std::vector<RecordedVariable> extras{
            RecordedVariable{"Body", "body.speed", "Body.body.speed", control::ValueType::Real, {}, 10ms},
        };
        TimelineRecord record(s, {}, extras);
        ScenarioEngine engine(s, 10ms, port, {}, &record);
        const std::size_t body_idx = participant_index(s, "Body");
        const std::size_t door_idx = participant_index(s, "Door");
        std::vector<EnginePeer> init_peers(s.participants.size());
        init_peers[body_idx] = EnginePeer{true, model_variables_with_availability(), at(0ms)};
        init_peers[door_idx] = EnginePeer{true, model_variables_with_availability(), at(0ms)};
        engine.begin(init_peers);

        // Pre-stop: Door gets set=40 at 0ms; Body has a pending waiting_dither_ (no write yet),
        // queued samples (including a future stale sample > now_), availability, and disconnect.
        engine.sample(body_idx, make_snapshot(at(0ms), 1, 77, 770.0));
        engine.sample(body_idx, make_snapshot(at(90ms), 2, 88, 880.0)); // queued future sample for Body
        engine.availability(body_idx, make_availability(at(0ms), control::Availability::Active));
        engine.peer_disconnected(body_idx, at(5ms));
        engine.sample(door_idx, make_snapshot(at(0ms), 1, 40, 400.0));

        port.on_peer_action = [&](const ScenarioStep& step, bool submit) {
            if (step.kind == StepKind::Start && submit)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::success();
        };

        CHECK(!engine.tick(at(0ms)));
        // Mark Door's 0ms write Applied so Step 0 and Step 1 pass at tick(10ms).
        port.apply(1, at(0ms));
        // Step 0 & Step 1 pass, Step 2 (stop: Body) runs and retires Body!
        CHECK(!engine.tick(at(10ms)));
        CHECK(engine.run().steps[0].status == StepStatus::Passed);
        CHECK(engine.run().steps[1].status == StepStatus::Passed);
        CHECK(engine.run().steps[2].status == StepStatus::Passed);

        // Step 3 (start: Body) due at 20ms: submits Pending at 20ms.
        CHECK(!engine.tick(at(20ms)));
        CHECK(engine.run().steps[3].status == StepStatus::Running);

        // Rebind ONLY Body with new generation first_step = 30ms.
        engine.peer_started("Body", EnginePeer{true, model_variables_with_availability(), at(30ms)});
        // Tick 30ms: start: Body succeeds (end = 40ms). Step 4 (set Body.level: 50) due at 50ms.
        CHECK(!engine.tick(at(30ms)));
        CHECK(engine.run().steps[3].status == StepStatus::Passed);

        // Tick 40ms submits Step 4 (set Body.level: 50 at 50ms) — with NO pre-stop dither applied!
        CHECK(!engine.tick(at(40ms)));
        CHECK_EQ(port.write_calls(), std::size_t{2});
        port.apply(2, at(50ms));
        // Door keeps continuous every_step samples (10..60ms); Body starts fresh at seq=1, 30ms..60ms.
        for (int ms = 10; ms <= 60; ms += 10)
        {
            engine.sample(door_idx, make_snapshot(at(std::chrono::milliseconds(ms)),
                                                  static_cast<std::uint64_t>(ms / 10 + 1), 40, 400.0));
        }
        engine.sample(body_idx, make_snapshot(at(30ms), 1, 0, 0.0));
        engine.sample(body_idx, make_snapshot(at(40ms), 2, 0, 0.0));
        engine.sample(body_idx, make_snapshot(at(50ms), 3, 50, 500.0));
        engine.sample(body_idx, make_snapshot(at(60ms), 4, 50, 500.0));
        CHECK(!engine.tick(at(50ms)));
        CHECK(!engine.tick(at(60ms)));
        CHECK(engine.tick(at(70ms)));
        CHECK(engine.run().status == ScenarioStatus::Passed);

        // Verify real TimelineRecord::waiting_dither_ was cleared on confirmed stop:
        // NO dither line was emitted when Body.level was written after restart!
        const bool any_dither_line = std::any_of(record.lines().begin(), record.lines().end(),
                                                 [](const TimelineRecord::Line& l) { return l.dither; });
        CHECK(!any_dither_line);
        // Verify Body's written value after restart was exact 50 (no leaked pre-stop dither delta).
        bool found_body_write = false;
        for (const auto& ser : record.series())
        {
            if (!ser.sampled && s.variables[ser.variable].text == "Body.level")
            {
                CHECK_EQ(ser.written.size(), std::size_t{1});
                CHECK_EQ(std::get<std::int64_t>(ser.written[0].value), std::int64_t{50});
                found_body_write = true;
            }
        }
        CHECK(found_body_write);
    }

    // 2. Confirmed stop clears prior line base so a post-restart ramp without `from:` CANNOT
    //    inherit the pre-stop set value (must fail with no value to start from if no new sample arrived).
    {
        ManualPeerPort port;
        port.on_peer_action = [](const ScenarioStep& step, bool submit) {
            if (step.kind == StepKind::Start && submit)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::success();
        };
        const Scenario s = read(kHead +
                                "  - at_ms: 0\n"
                                "    set: { Body.level: 55 }\n"
                                "  - at_ms: 10\n"
                                "    stop: Body\n"
                                "  - start: Body\n"
                                "  - after_ms: 10\n"
                                "    ramp: { Body.level: { to: 70, over_ms: 20 } }\n");
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(0ms)));
        port.apply(1, at(0ms));
        CHECK(!engine.tick(at(10ms))); // set passes, stop succeeds & retires Body
        CHECK(!engine.tick(at(20ms))); // start submits Pending
        engine.peer_started("Body", EnginePeer{true, model_variables(), at(30ms)});
        CHECK(!engine.tick(at(30ms))); // start passes (end=40ms), ramp scheduled at 50ms
        CHECK(engine.tick(at(40ms)));  // submit(40ms, 50ms): ramp has NO base -> fails scenario-write!
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[3].status == StepStatus::Failed);
        CHECK(engine.run().steps[3].code == "scenario-write");
        CHECK(engine.run().steps[3].message.find("no value to start from") != std::string::npos);
    }

    // 3. Confirmed stop clears stale pre-stop values, availability, and both first-step caches
    //    (both EveryStep and AsSent reject stale pre-stop values after restart).
    for (const bool as_sent : {false, true})
    {
        ScriptedPeerWorld port;
        port.on_peer_action = [](const ScenarioStep& step, bool submit) {
            if (step.kind == StepKind::Start && submit)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::success();
        };
        Scenario s = read(kHead +
                          "  - at_ms: 10\n"
                          "    stop: Body\n"
                          "  - start: Body\n"
                          "  - expect: { Body.level: 8 }\n");
        if (as_sent)
        {
            s.samples = ScenarioSamples::AsSent;
        }
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        engine.sample(0, make_snapshot(at(0ms), 1, 8));
        CHECK(!engine.tick(at(10ms)));
        CHECK(!engine.tick(at(20ms)));
        engine.peer_started("Body", EnginePeer{true, model_variables(), std::nullopt});
        CHECK(!engine.tick(at(30ms)));
        CHECK(!engine.tick(at(40ms)));
        CHECK(engine.tick(at(50ms)));
        CHECK(engine.run().status != ScenarioStatus::Passed);
    }

    // 4. Failed stop does NOT retire target state and does NOT enter FailingTail even with record_after_fail.
    {
        ScriptedPeerWorld port;
        port.on_peer_action = [](const ScenarioStep&, bool) {
            return PeerActionResult::failure("stop timed out");
        };
        const Scenario s = read(kDitherHead +
                                "inputs:\n"
                                "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                "steps:\n"
                                "  - at_ms: 10\n"
                                "    stop: Body\n");
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record, std::nullopt, 50ms);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(0ms)));
        CHECK(engine.tick(at(10ms)));
        CHECK(engine.over());
        CHECK(!engine.in_failing_tail());
        CHECK(!engine.had_failing_tail());
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].code == "scenario-peer");
    }

    // 5. Cancelled stop leaves scenario Incomplete with step Unfinished and does NOT retire state.
    {
        ScriptedPeerWorld port;
        port.on_peer_action = [](const ScenarioStep&, bool) {
            return PeerActionResult::cancelled("operator stop");
        };
        const Scenario s = read(kHead +
                                "  - at_ms: 10\n"
                                "    stop: Body\n");
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(0ms)));
        CHECK(engine.tick(at(10ms)));
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Incomplete);
        CHECK(engine.run().steps[0].status == StepStatus::Unfinished);
        CHECK(engine.run().steps[0].code.empty());
    }
}

TEST_CASE(scenario_peer_lifecycle_runtime_stopped_access_and_unknown_first_step_deferral)
{
    // 1. Runtime stopped-access rejection across all access forms (set, ramp, wave, dither shape,
    //    dither none, expect, wait_until, RHS variable, availability, motion-attached expect).
    {
        const ScenarioCatalog cat = lifecycle_catalog();
        for (const std::string action : {
                 "set: { Body.level: 5 }",
                 "ramp: { Body.level: { to: 20, over_ms: 100 } }",
                 "wave: { Body.level: { sine: { amplitude: 2, period_ms: 80 }, for_ms: 100 } }",
                 "dither: { Body.level: { triangle: { amplitude: 2, period_ms: 80 } } }",
                 "dither: { Body.level: none }",
                 "expect: { Body.level: 0 }",
                 "wait_until: { Body.level: 0 }\n    timeout_ms: 100",
                 "expect: { Door.level: { eq: { variable: Body.level } } }",
                 "expect: { Body.level: { availability: active } }",
                 "ramp: { Door.level: { to: 20, over_ms: 100 } }\n    expect: { Body.level: 0 }"})
        {
            // Bypass static check by parsing with stop: Spare and rewriting step 0 to Body.
            Scenario sc = read(kHead + "  - stop: Spare\n  - " + action + "\n", cat);
            sc.steps[0].ecu = "Body";
            ScriptedPeerWorld port;
            const ScenarioRun run = port.run(sc);
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.steps[1].status == StepStatus::Failed);
            CHECK(run.steps[1].code == "scenario-peer");
            CHECK_EQ(port.write_calls(), std::size_t{0});
        }
    }

    // 2. Top-level `inputs` targeting an initially stopped ECU fails in begin() with scenario-peer.
    {
        Scenario sc = read(kDitherHead +
                           "inputs:\n"
                           "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                           "steps:\n"
                           "  - at_ms: 10\n"
                           "    start: Body\n");
        ScriptedPeerWorld port;
        ScenarioEngine engine(sc, 10ms, port);
        engine.begin({EnginePeer{false, model_variables(), std::nullopt}});
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().code == "scenario-peer");
        CHECK_EQ(port.write_calls(), std::size_t{0});
    }

    // 3. Unknown first-step deferral: after start with first_step == std::nullopt, a future write
    //    is deferred until its submission window, then fails with scenario-write if still unknown.
    {
        ScriptedPeerWorld port;
        port.on_peer_action = [](const ScenarioStep& step, bool submit) {
            if (step.kind == StepKind::Start && submit)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::success();
        };
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    stop: Body\n"
                                 "  - start: Body\n"
                                 "  - after_ms: 100\n"
                                 "    set: { Body.level: 9 }\n");
        ScenarioEngine engine(sc, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(10ms))); // stop passes (end=20ms)
        CHECK(!engine.tick(at(20ms))); // start submits Pending
        engine.peer_started("Body", EnginePeer{true, model_variables(), std::nullopt});
        // Tick 30ms: start passes (end=40ms); set is at 140ms -> deferred until submission window (130ms, 140ms].
        for (int ms = 30; ms < 130; ms += 10)
        {
            CHECK(!engine.tick(at(std::chrono::milliseconds(ms))));
        }
        CHECK(engine.tick(at(130ms)));
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps.back().status == StepStatus::Failed);
        CHECK(engine.run().steps.back().code == "scenario-write");
        CHECK_EQ(port.write_calls(), std::size_t{0});
        // Established unknown-first-step failure survives superseded().
        engine.superseded();
        CHECK(engine.run().status == ScenarioStatus::Failed);
    }

    // 4. Unknown first-step deferral SUCCEEDS if sequence == 1 arrives before the submission window
    //    (even for a write-only participant!).
    {
        ManualPeerPort port;
        port.on_peer_action = [](const ScenarioStep& step, bool submit) {
            if (step.kind == StepKind::Start && submit)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::success();
        };
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    stop: Body\n"
                                 "  - start: Body\n"
                                 "  - after_ms: 100\n"
                                 "    set: { Body.level: 9 }\n");
        CHECK(!participants_read(sc)[0]); // Body is write-only!
        ScenarioEngine engine(sc, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(10ms)));
        CHECK(!engine.tick(at(20ms)));
        engine.peer_started("Body", EnginePeer{true, model_variables(), std::nullopt});
        CHECK(!engine.tick(at(30ms))); // start passes (end=40ms), set at 140ms deferred
        CHECK(!engine.tick(at(80ms)));
        // sequence == 1 arrives at 90ms (before submission window at 130ms).
        engine.sample(0, make_snapshot(at(90ms), 1, 0));
        CHECK(!engine.tick(at(130ms))); // set at 140ms is submitted!
        CHECK_EQ(port.write_calls(), std::size_t{1});
        port.apply(1, at(140ms));
        CHECK(engine.tick(at(150ms)));
        CHECK(engine.run().status == ScenarioStatus::Passed);
    }

    // 5. Parallel conflict preflight: after start with unknown first_step, opening a parallel group
    //    fails with scenario-write BEFORE ANY branch write (including Door's earlier branch) is issued!
    {
        ScriptedPeerWorld port;
        port.on_peer_action = [](const ScenarioStep& step, bool submit) {
            if (step.kind == StepKind::Start && submit)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::success();
        };
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    stop: Body\n"
                                 "  - start: Body\n"
                                 "  - after_ms: 40\n"
                                 "    parallel:\n"
                                 "      branches:\n"
                                 "        - steps:\n"
                                 "            - set: { Door.level: 25 }\n"
                                 "        - steps:\n"
                                 "            - after_ms: 50\n"
                                 "              set: { Body.level: 15 }\n");
        ScenarioEngine engine(sc, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}, EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(10ms))); // stop passes (end=20ms)
        CHECK(!engine.tick(at(20ms))); // start submits Pending
        engine.peer_started("Body", EnginePeer{true, model_variables(), std::nullopt});
        // Tick 30ms: start passes (end=40ms); parallel group starts at G=80ms -> deferred until window (70ms, 80ms].
        for (int ms = 30; ms < 70; ms += 10)
        {
            CHECK(!engine.tick(at(std::chrono::milliseconds(ms))));
        }
        CHECK(engine.tick(at(70ms)));
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[2].status == StepStatus::NotRun); // Door branch never ran!
        CHECK(engine.run().steps[3].status == StepStatus::Failed);
        CHECK(engine.run().steps[3].code == "scenario-write");
        CHECK_EQ(port.write_calls(), std::size_t{0}); // ZERO branch writes issued!
    }
}

TEST_CASE(scenario_peer_lifecycle_terminal_paths_without_end_ms_and_non_lifecycle_preservation)
{
    const std::string inputs_yaml = kDitherHead +
                                    "inputs:\n"
                                    "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                    "  Door.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                    "steps:\n"
                                    "  - set: { Body.level: 11, Door.level: 30 }\n";

    // 1. Refused trailing background grid fails at scenario level (`scenario-write`) after all
    //    steps already passed, in both legacy tick() and split settle (tick_begin/tick_after_settle).
    {
        Scenario sc = read(inputs_yaml +
                           "  - at_ms: 10\n"
                           "    expect: { Door.level: 31 }\n");
        sc.has_peer_actions = true;
        ScriptedPeerWorld port;
        port.superseded = true;
        const ScenarioRun run = port.run(sc);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.code == "scenario-write");
    }
    {
        // Under split settle (tick_begin/tick_after_settle), an expect at 15ms lets the 20ms grid
        // enter sent_ at tick(10ms); then at tick_begin(20ms) the expect passes at 15ms < 20ms,
        // grid generation stops, and the already-sent 20ms grid fails at scenario level at 30ms.
        Scenario sc = read(inputs_yaml +
                           "  - at_ms: 15\n"
                           "    expect: { Door.level: 31 }\n");
        sc.has_peer_actions = true;
        ScriptedPeerWorld port;
        port.settle_before_write = true;
        port.superseded = true;
        const ScenarioRun run = port.run(sc);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.code == "scenario-write");
    }
    {
        // Under split settle with a clean trailing grid and expect at 20ms: tick_after_settle(20ms)
        // drains the 20ms grid, passes the expect, and stops generating any 30ms grid.
        struct SplitPassWorld : ScriptedPeerWorld
        {
            std::vector<SimTime> write_times;
            std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime time) override
            {
                write_times.push_back(time);
                return World::write(std::move(writes), time);
            }
        } port;
        port.settle_before_write = true;
        Scenario sc = read(kDitherHead +
                           "inputs:\n"
                           "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                           "steps:\n"
                           "  - set: { Body.level: 20 }\n"
                           "  - at_ms: 20\n"
                           "    expect: { Body.level: 22 }\n");
        sc.has_peer_actions = true;
        const ScenarioRun run = port.run(sc);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(std::none_of(port.write_times.begin(), port.write_times.end(),
                           [](SimTime t) { return t > at(20ms); }));
    }

    // 2. Non-lifecycle preservation (!has_peer_actions): legacy behavior passes immediately
    //    without waiting for trailing background grid writes when end_ms_ is omitted.
    {
        const Scenario sc = read(inputs_yaml +
                                 "  - at_ms: 10\n"
                                 "    expect: { Door.level: 31 }\n");
        CHECK(!sc.has_peer_actions);
        World port;
        const ScenarioRun run = port.run(sc);
        CHECK(run.status == ScenarioStatus::Passed);
    }

    // 3. Skip path without end_ms_: trailing background grid still drains when final step is skipped.
    {
        const ScenarioCatalog cat = lifecycle_catalog();
        ScenarioContext ctx;
        ctx.variant = "base";
        ctx.variants = {"base"};
        ScenarioRead sr = read_scenario(inputs_yaml +
                                            "  - at_ms: 10\n"
                                            "    expect: { Door.level: 31 }\n"
                                            "  - at_ms: 10\n"
                                            "    expect: { VariantOnly.level: 0 }\n",
                                        cat, ctx);
        CHECK(sr.scenario.has_value());
        Scenario sc = std::move(*sr.scenario);
        sc.has_peer_actions = true;
        ScriptedPeerWorld port;
        const ScenarioRun run = port.run(sc);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.steps[2].status == StepStatus::Skipped);
        CHECK(run.code == "scenario-write");
    }

    // 4. Parallel group join path without end_ms_: drains trailing background grid before passing.
    {
        Scenario sc = read(inputs_yaml +
                           "  - at_ms: 10\n"
                           "    parallel:\n"
                           "      branches:\n"
                           "        - steps:\n"
                           "            - set: { Door.level: 30 }\n");
        sc.has_peer_actions = true;
        ScriptedPeerWorld port;
        const ScenarioRun run = port.run(sc);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.code == "scenario-write");
    }

    // 5. stop_at path without end_ms_:
    //    (a) stopped_at(25ms) before trailing grid judge deadline (30ms) leaves scenario Incomplete.
    //    (b) stop_at at trailing grid judge deadline (30ms) judges the grid (fails if refused, passes if applied).
    {
        Scenario sc_fail = read(inputs_yaml +
                                "  - at_ms: 10\n"
                                "    expect: { Door.level: 31 }\n");
        sc_fail.has_peer_actions = true;

        // (a) Direct stopped_at(25ms) while 20ms grid (judge=30ms) is still in sent_ -> Incomplete.
        {
            ManualPeerPort early_port;
            ScenarioEngine engine(sc_fail, 10ms, early_port, {}, nullptr, at(25ms));
            engine.begin({EnginePeer{true, model_variables(), at(0ms)}, EnginePeer{true, model_variables(), at(0ms)}});
            const std::size_t door_idx = participant_index(sc_fail, "Door");
            CHECK(!engine.tick(at(0ms)));
            early_port.apply(1, at(0ms));
            early_port.apply(2, at(10ms));
            engine.sample(door_idx, make_snapshot(at(0ms), 1, 30));
            engine.sample(door_idx, make_snapshot(at(10ms), 2, 31));
            CHECK(!engine.tick(at(10ms))); // sends 20ms mixed grid (ticket 3, judge=30ms)
            CHECK(!engine.tick(at(20ms))); // expect at 10ms passes, 20ms grid still in sent_
            CHECK(engine.run().steps[0].status == StepStatus::Passed);
            CHECK(engine.run().steps[1].status == StepStatus::Passed);
            engine.stopped_at(at(25ms));
            CHECK(engine.over());
            CHECK(engine.run().status == ScenarioStatus::Incomplete);
        }

        // (b) stop_at = 30ms judges the 20ms grid -> fails at scenario level.
        ScriptedPeerWorld deadline_stop;
        deadline_stop.stop_at = at(30ms);
        const ScenarioRun deadline_run = deadline_stop.run(sc_fail);
        CHECK(deadline_run.status == ScenarioStatus::Failed);
        CHECK(deadline_run.code == "scenario-write");

        // Clean passing case: stop generating new grids after work ends and pass once drained.
        Scenario sc_pass = read(kDitherHead +
                                "inputs:\n"
                                "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                "steps:\n"
                                "  - set: { Body.level: 20 }\n"
                                "  - at_ms: 10\n"
                                "    expect: { Body.level: 21 }\n");
        sc_pass.has_peer_actions = true;
        ScriptedPeerWorld pass_world;
        pass_world.stop_at = at(30ms);
        const ScenarioRun pass_run = pass_world.run(sc_pass);
        CHECK(pass_run.status == ScenarioStatus::Passed);
    }

    // 6. Unresolved cancellation during stopped_at() or cut_short() NEVER passes or becomes a failure.
    for (const bool use_stopped_at : {false, true})
    {
        ScriptedPeerWorld port;
        bool cancel_on_poll = false;
        port.on_peer_action = [&](const ScenarioStep&, bool submit) {
            if (submit)
            {
                return PeerActionResult::pending();
            }
            return cancel_on_poll ? PeerActionResult::cancelled("cancelled") : PeerActionResult::pending();
        };
        const Scenario sc = read(kHead + "  - at_ms: 10\n    stop: Body\n");
        ScenarioEngine engine(sc, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(10ms)));
        CHECK(engine.run().steps[0].status == StepStatus::Running);
        cancel_on_poll = true;
        if (use_stopped_at)
        {
            engine.stopped_at(at(20ms));
        }
        else
        {
            engine.cut_short();
        }
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Incomplete);
        CHECK(engine.run().steps[0].status == StepStatus::Unfinished);
    }
}

TEST_CASE(scenario_peer_lifecycle_superseded_preserves_independent_failures_and_yields_disconnect)
{
    // 1. A failed scenario-peer action completed just before shutdown (polled by cut_short() or
    //    superseded()) is preserved as Failed through superseded().
    for (const bool call_cut_short_first : {true, false})
    {
        ScriptedPeerWorld port;
        bool fail_now = false;
        port.on_peer_action = [&](const ScenarioStep&, bool submit) {
            if (submit || !fail_now)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::failure("forced stop exit");
        };
        const Scenario sc = read(kHead + "  - at_ms: 10\n    stop: Body\n");
        ScenarioEngine engine(sc, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(10ms)));
        CHECK(engine.run().steps[0].status == StepStatus::Running);
        fail_now = true;
        if (call_cut_short_first)
        {
            engine.cut_short();
        }
        engine.superseded();
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].status == StepStatus::Failed);
        CHECK(engine.run().steps[0].code == "scenario-peer");
        CHECK(engine.run().steps[0].message == "forced stop exit");
    }

    // 2. A disconnected write caused by a participant fault STILL yields to superseded()
    //    (converts Failed -> Incomplete, step -> Unfinished).
    {
        ScriptedPeerWorld port;
        port.superseded = true;
        port.refuse = [](const std::string& peer, SimTime time) -> std::optional<control::TargetResult> {
            if (peer == "Body" && time == at(0ms))
            {
                return control::TargetResult{peer, control::TargetStatus::Disconnected, std::nullopt, false,
                                             "peer disconnected"};
            }
            return std::nullopt;
        };
        const Scenario sc = read(kHead +
                                 "  - at_ms: 0\n"
                                 "    set: { Body.level: 10 }\n"
                                 "  - at_ms: 50\n"
                                 "    stop: Body\n");
        const ScenarioRun run = port.run(sc);
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(run.steps[0].status == StepStatus::Unfinished);
        CHECK(run.steps[0].code.empty());
    }

    // 3. Assertion failure with record_after_fail still enters FailingTail and survives superseded().
    {
        ScriptedPeerWorld port;
        port.record_after_fail = 20ms;
        port.superseded = true;
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    expect: { Body.level: 99 }\n"
                                 "  - at_ms: 50\n"
                                 "    stop: Body\n");
        TimelineRecord record(sc);
        port.record = &record;
        const ScenarioRun run = port.run(sc);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-failed");
        CHECK(record.recorded_to() == at(30ms));
    }
}

TEST_CASE(scenario_peer_lifecycle_first_step_latching_is_arrival_order_invariant_and_flushes_availability)
{
    // 1. Counterexample A (Read-side EveryStep arrival-order invariance):
    //    wait_until [40ms, 45ms] after start: Body (first_step == nullopt) completes at 30ms.
    //    Whether seq==1 at t=50ms arrives before or after tick(50ms), close() at 45ms < 50ms
    //    MUST yield Incomplete (scenario-first-step-unobserved), never flipping to scenario-timeout.
    for (const bool deliver_early_50ms : {false, true})
    {
        ManualPeerPort port;
        port.on_peer_action = [](const ScenarioStep& step, bool submit) {
            if (step.kind == StepKind::Start && submit)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::success();
        };
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    stop: Body\n"
                                 "  - start: Body\n"
                                 "  - after_ms: 0\n"
                                 "    wait_until: { Body.level: 50 }\n"
                                 "    timeout_ms: 5\n");
        ScenarioEngine engine(sc, 10ms, port);
        engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
        CHECK(!engine.tick(at(10ms))); // stop passes (end=20ms)
        CHECK(!engine.tick(at(20ms))); // start submits Pending
        engine.peer_started("Body", EnginePeer{true, model_variables(), std::nullopt});
        CHECK(!engine.tick(at(30ms))); // start passes (end=40ms); wait_until [40ms, 45ms] issued
        CHECK(!engine.tick(at(40ms)));
        if (deliver_early_50ms)
        {
            // Early arrival of t == 50ms sample BEFORE tick(50ms) must NOT be peeked at!
            engine.sample(0, make_snapshot(at(50ms), 1, 0));
        }
        CHECK(engine.tick(at(50ms)));
        CHECK(engine.run().status == ScenarioStatus::Incomplete);
        CHECK(engine.run().code == "scenario-first-step-unobserved");
        CHECK(engine.run().steps[2].status == StepStatus::Unfinished);
        CHECK(engine.run().steps[2].code == "scenario-first-step-unobserved");
    }

    // 2. Counterexample B (Write-side arrival-order invariance at t == P and t > P):
    //    start: Body completes at 30ms (base_=40ms), set Body.level at after_ms: 0 has submission
    //    window tick(30ms). Early arrival of snap(30ms, seq=1) or snap(50ms, seq=1) before tick(30ms)
    //    MUST NOT flip Failed (scenario-write) into Passed; only < 30ms seq==1 latches before issue().
    for (const bool write_only : {true, false})
    {
        for (const bool with_record : {false, true})
        {
            const std::string tail = write_only ? "  - after_ms: 0\n    set: { Body.level: 9 }\n"
                                                : "  - after_ms: 0\n    set: { Body.level: 9 }\n"
                                                  "  - after_ms: 10\n    expect: { Body.level: 9 }\n";
            const Scenario sc = read(kHead +
                                     "  - at_ms: 10\n"
                                     "    stop: Body\n"
                                     "  - start: Body\n" +
                                     tail);
            CHECK_EQ(participants_read(sc)[0], !write_only);

            // (a) No sample, early t==30ms (== P), and early t==50ms (> P) ALL fail identically at tick(30ms).
            for (const std::optional<SimTime> early_time :
                 {std::optional<SimTime>{}, std::optional<SimTime>{at(30ms)}, std::optional<SimTime>{at(50ms)}})
            {
                ManualPeerPort port;
                port.on_peer_action = [](const ScenarioStep& step, bool submit) {
                    if (step.kind == StepKind::Start && submit)
                    {
                        return PeerActionResult::pending();
                    }
                    return PeerActionResult::success();
                };
                std::optional<TimelineRecord> rec;
                if (with_record)
                {
                    rec.emplace(sc);
                }
                ScenarioEngine engine(sc, 10ms, port, {}, rec ? &*rec : nullptr);
                engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
                CHECK(!engine.tick(at(10ms))); // stop passes (end=20ms)
                CHECK(!engine.tick(at(20ms))); // start submits Pending
                engine.peer_started("Body", EnginePeer{true, model_variables(), std::nullopt});
                if (early_time)
                {
                    engine.sample(0, make_snapshot(*early_time, 1, 0));
                }
                CHECK(engine.tick(at(30ms))); // start passes -> set at 40ms fails scenario-write
                CHECK(engine.run().status == ScenarioStatus::Failed);
                CHECK(engine.run().steps[2].status == StepStatus::Failed);
                CHECK(engine.run().steps[2].code == "scenario-write");
                CHECK_EQ(port.write_calls(), std::size_t{0});
            }

            // (b) Deterministic < P arrival (t=20ms < 30ms) latches in observe()/observe_extra()
            //     for both read and write-only peers, with and without TimelineRecord.
            {
                ManualPeerPort port;
                port.on_peer_action = [](const ScenarioStep& step, bool submit) {
                    if (step.kind == StepKind::Start && submit)
                    {
                        return PeerActionResult::pending();
                    }
                    return PeerActionResult::success();
                };
                std::optional<TimelineRecord> rec;
                if (with_record)
                {
                    rec.emplace(sc);
                }
                ScenarioEngine engine(sc, 10ms, port, {}, rec ? &*rec : nullptr);
                engine.begin({EnginePeer{true, model_variables(), at(0ms)}});
                CHECK(!engine.tick(at(10ms)));
                CHECK(!engine.tick(at(20ms)));
                engine.peer_started("Body", EnginePeer{true, model_variables(), std::nullopt});
                engine.sample(0, make_snapshot(at(20ms), 1, 0));
                CHECK(!engine.tick(at(30ms))); // consumes t=20ms < 30ms, latches first_step=20ms, submits write!
                CHECK_EQ(port.write_calls(), std::size_t{1});
                port.apply(1, at(40ms));
                if (write_only)
                {
                    CHECK(engine.tick(at(50ms)));
                }
                else
                {
                    engine.sample(0, make_snapshot(at(30ms), 2, 0));
                    engine.sample(0, make_snapshot(at(40ms), 3, 9));
                    engine.sample(0, make_snapshot(at(50ms), 4, 9));
                    CHECK(!engine.tick(at(40ms)));
                    CHECK(!engine.tick(at(50ms)));
                    CHECK(engine.tick(at(60ms)));
                }
                CHECK(engine.run().status == ScenarioStatus::Passed);
            }
        }
    }

    // 3. Mid-observation deferral (`observing == true`): when wait_until on Door passes inside
    //    observe(60ms), a successor write or parallel group targeting write-only Body (whose
    //    t=50ms seq==1 sample is waiting for observe_extra(60ms)) MUST defer until !observing
    //    rather than failing prematurely mid-batch.
    for (const bool use_parallel : {false, true})
    {
        const std::string after_wait = use_parallel
                                           ? "  - after_ms: 0\n"
                                             "    parallel:\n"
                                             "      branches:\n"
                                             "        - steps:\n"
                                             "            - set: { Door.level: 45 }\n"
                                             "        - steps:\n"
                                             "            - set: { Body.level: 12 }\n"
                                           : "  - after_ms: 0\n"
                                             "    set: { Body.level: 12 }\n";
        const Scenario sc = read(kHead +
                                 "  - at_ms: 10\n"
                                 "    stop: Body\n"
                                 "  - start: Body\n"
                                 "  - after_ms: 0\n"
                                 "    wait_until: { Door.level: 40 }\n"
                                 "    timeout_ms: 100\n" +
                                 after_wait);
        const std::size_t body_idx = participant_index(sc, "Body");
        const std::size_t door_idx = participant_index(sc, "Door");
        CHECK(!participants_read(sc)[body_idx]); // Body is write-only!
        CHECK(participants_read(sc)[door_idx]);

        ManualPeerPort port;
        port.on_peer_action = [](const ScenarioStep& step, bool submit) {
            if (step.kind == StepKind::Start && submit)
            {
                return PeerActionResult::pending();
            }
            return PeerActionResult::success();
        };
        ScenarioEngine engine(sc, 10ms, port); // record_ == nullptr!
        std::vector<EnginePeer> peers(sc.participants.size());
        peers[body_idx] = EnginePeer{true, model_variables(), at(0ms)};
        peers[door_idx] = EnginePeer{true, model_variables(), at(0ms)};
        engine.begin(peers);
        CHECK(!engine.tick(at(10ms)));
        CHECK(!engine.tick(at(20ms)));
        engine.peer_started("Body", EnginePeer{true, model_variables(), std::nullopt});
        CHECK(!engine.tick(at(30ms))); // start passes (end=40ms); wait_until opens at 40ms
        engine.sample(door_idx, make_snapshot(at(40ms), 1, 0));
        CHECK(!engine.tick(at(40ms)));
        CHECK(!engine.tick(at(50ms)));
        // At tick(60ms): Door satisfies wait_until at t=50ms inside observe(60ms), while write-only
        // Body has seq==1 at t=50ms waiting for observe_extra(60ms)!
        engine.sample(door_idx, make_snapshot(at(50ms), 2, 40));
        engine.sample(body_idx, make_snapshot(at(50ms), 1, 0));
        CHECK(!engine.tick(at(60ms))); // wait_until passes (end=70ms), observe_extra latches Body=50ms, write sent!
        CHECK_EQ(port.write_calls(), use_parallel ? std::size_t{2} : std::size_t{1});
        for (std::uint64_t t = 1; t <= port.write_calls(); ++t)
        {
            port.apply(t, at(70ms));
        }
        CHECK(!engine.tick(at(70ms)));
        CHECK(engine.tick(at(80ms)));
        CHECK(engine.run().status == ScenarioStatus::Passed);
    }

    // 4. retire_peer() flushes queued availabilities_[p] with time < now_ to TimelineRecord,
    //    explicitly clears effective availability to nullopt at now_ via ecu_stopped, and drops time > now_.
    {
        const ScenarioCatalog cat = lifecycle_catalog();
        const Scenario sc = read(kHead +
                                 "  - at_ms: 0\n"
                                 "    expect: { Body.level: { availability: active } }\n"
                                 "  - at_ms: 10\n"
                                 "    stop: Body\n",
                                 cat);
        ManualPeerPort port;
        TimelineRecord record(sc);
        ScenarioEngine engine(sc, 10ms, port, {}, &record);
        engine.begin({EnginePeer{true, model_variables_with_availability(), at(0ms)}});
        engine.availability(0, make_availability(at(0ms), control::Availability::Active));
        // Queued at t == 5ms (< now_), t == 10ms (== now_ at stop, superseded by explicit stop clear),
        // and t == 20ms (> now_ at stop, dropped).
        engine.availability(0, make_availability(at(5ms), control::Availability::Inactive));
        engine.availability(0, make_availability(at(10ms), control::Availability::Active));
        engine.availability(0, make_availability(at(20ms), control::Availability::Active));
        CHECK(!engine.tick(at(0ms)));
        CHECK(engine.tick(at(10ms)));
        CHECK(engine.run().status == ScenarioStatus::Passed);

        const TimelineRecord::Series* body_sampled = nullptr;
        for (const auto& ser : record.series())
        {
            if (ser.sampled && sc.variables[ser.variable].text == "Body.level")
            {
                body_sampled = &ser;
                break;
            }
        }
        CHECK(body_sampled != nullptr);
        CHECK_EQ(body_sampled->availability.size(), std::size_t{3});
        CHECK(body_sampled->availability[0].at == at(0ms));
        CHECK(body_sampled->availability[0].state == control::Availability::Active);
        CHECK(body_sampled->availability[1].at == at(5ms));
        CHECK(body_sampled->availability[1].state == control::Availability::Inactive);
        CHECK(body_sampled->availability[2].at == at(10ms));
        CHECK(!body_sampled->availability[2].state.has_value());
    }
}
