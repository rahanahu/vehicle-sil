// SPDX-License-Identifier: MIT
//
// Regression tests for unified active-motion scanning and compaction in ScenarioEngine:
// mixed motion durations, many short motions alongside long motions, same-tick completion,
// decoupled generation vs. application confirmation, final-write failures, clean lifecycle
// reuse, failing-tail cleanup, B1 absent/mixed-absent preservation, and ordering stability.
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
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

/// Programmable ScenarioPort for testing generation vs. confirmation separation and delayed
/// judge() / settle_at() outcomes without wall-clock waits.
class ManualPort : public ScenarioPort
{
public:
    struct RecordedWrite
    {
        std::uint64_t ticket = 0;
        SimTime at{};
        std::vector<control::PeerWrite> writes{};
    };

    std::vector<RecordedWrite> writes;
    std::map<std::uint64_t, control::OperationResult> results;
    std::function<void(std::uint64_t ticket, const std::vector<control::PeerWrite>&, SimTime, control::OperationResult&)>
        on_write;
    std::function<void(std::uint64_t ticket, control::OperationResult&)> on_wait_done;
    std::size_t settle_calls = 0;
    std::size_t wait_done_calls = 0;

    std::uint64_t write(std::vector<control::PeerWrite> out, SimTime at) override
    {
        const std::uint64_t ticket = ++next_ticket_;
        control::OperationResult op;
        op.seq = ticket;
        op.request.writes = out;
        op.request.at = at;
        for (const auto& w : out)
        {
            if (std::none_of(op.targets.begin(), op.targets.end(),
                             [&w](const control::TargetResult& t) { return t.peer == w.peer; }))
            {
                op.targets.push_back(control::TargetResult{w.peer, control::TargetStatus::Queued, std::nullopt, false, "", 0U});
            }
        }
        if (on_write)
        {
            on_write(ticket, out, at, op);
        }
        results[ticket] = std::move(op);
        writes.push_back(RecordedWrite{ticket, at, std::move(out)});
        return ticket;
    }

    void settle() override { ++settle_calls; }

    std::optional<control::OperationResult> result(std::uint64_t ticket) override
    {
        const auto it = results.find(ticket);
        return it == results.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
    }

    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override
    {
        ++wait_done_calls;
        const auto it = results.find(ticket);
        if (it == results.end())
        {
            return std::nullopt;
        }
        if (on_wait_done)
        {
            on_wait_done(ticket, it->second);
        }
        return it->second;
    }

    void mark_applied(std::uint64_t ticket, SimTime applied_at)
    {
        auto it = results.find(ticket);
        if (it == results.end())
        {
            return;
        }
        for (auto& t : it->second.targets)
        {
            const auto cnt = static_cast<std::uint32_t>(std::count_if(
                it->second.request.writes.begin(), it->second.request.writes.end(),
                [&](const control::PeerWrite& w) { return w.peer == t.peer; }));
            t.status = control::TargetStatus::Applied;
            t.applied_at = applied_at;
            t.applied_writes = cnt;
        }
    }

    void mark_failed(std::uint64_t ticket, control::TargetStatus status, std::string reason,
                     std::optional<std::uint32_t> failed_write = 0U)
    {
        auto it = results.find(ticket);
        if (it == results.end())
        {
            return;
        }
        for (auto& t : it->second.targets)
        {
            t.status = status;
            t.reason = reason;
            t.applied_writes = 0U;
            t.failed_write = failed_write;
        }
    }

private:
    std::uint64_t next_ticket_ = 0;
};

std::vector<EnginePeer> connected_peers(const Scenario& s)
{
    std::vector<EnginePeer> peers;
    peers.reserve(s.participants.size());
    for (std::size_t i = 0; i < s.participants.size(); ++i)
    {
        peers.push_back(EnginePeer{true, model_variables()});
    }
    return peers;
}

std::size_t count_writes_for(const World& world, const std::string& variable)
{
    const std::string prefix = variable + "=";
    return static_cast<std::size_t>(std::count_if(world.log.begin(), world.log.end(), [&prefix](const std::string& entry) {
        return entry.rfind(prefix, 0) == 0;
    }));
}

} // namespace

TEST_CASE(scenario_motion_scan_short_motion_finishes_before_longer_motion)
{
    // 1. Multi-motion step: short (20 ms), medium (40 ms), and long (80 ms) motions start together.
    //    Short and medium motions finish and compact out while the long motion continues cleanly.
    const Scenario multi = read(
        kHead +
        "  - at_ms: 0\n"
        "    ramp:\n"
        "      Body.level: { from: 0, to: 20, over_ms: 20 }\n"
        "      Door.level: { from: 0, to: 80, over_ms: 80 }\n"
        "      Body.ratio: { from: 0.0, to: 0.5, over_ms: 40 }\n"
        "  - after_ms: 20\n"
        "    expect: { Body.level: 20, Door.level: 80, Body.ratio: 0.5 }\n");

    World world;
    const ScenarioRun run = world.run(multi);
    check_text(text_of(run),
               "passed over=110\n"
               "3 passed start=0 at=80 end=80\n"
               "8 passed start=100 at=100 end=100\n");

    // Body.level: 0@0, 10@10, 20@20 (3 writes only; never re-emitted at 30..80).
    check_text(written_to(world, "Body.level", 100ms), "0@0>0 10@10>10 20@20>20 ");
    CHECK_EQ(count_writes_for(world, "Body.level"), std::size_t{3});

    // Body.ratio: 0..0.5 every 10 ms (5 writes only; never re-emitted at 50..80).
    CHECK_EQ(count_writes_for(world, "Body.ratio"), std::size_t{5});

    // Door.level: 0@0 .. 80@80 (9 writes).
    check_text(written_to(world, "Door.level", 100ms),
               "0@0>0 10@10>10 20@20>20 30@30>30 40@40>40 50@50>50 60@60>60 70@70>70 80@80>80 ");
    CHECK_EQ(count_writes_for(world, "Door.level"), std::size_t{9});

    // Exact same-tick order (World steps Body before Door; within Body, Body.level precedes Body.ratio).
    check_text(joined(world.log),
               "Body.level=0 for 0 applied at 0\n"
               "Body.ratio=0 for 0 applied at 0\n"
               "Door.level=0 for 0 applied at 0\n"
               "Body.level=10 for 10 applied at 10\n"
               "Body.ratio=0.125 for 10 applied at 10\n"
               "Door.level=10 for 10 applied at 10\n"
               "Body.level=20 for 20 applied at 20\n"
               "Body.ratio=0.25 for 20 applied at 20\n"
               "Door.level=20 for 20 applied at 20\n"
               "Body.ratio=0.375 for 30 applied at 30\n"
               "Door.level=30 for 30 applied at 30\n"
               "Body.ratio=0.5 for 40 applied at 40\n"
               "Door.level=40 for 40 applied at 40\n"
               "Door.level=50 for 50 applied at 50\n"
               "Door.level=60 for 60 applied at 60\n"
               "Door.level=70 for 70 applied at 70\n"
               "Door.level=80 for 80 applied at 80\n");
    check_text(one_result(multi), text_of(run));

    // 2. Overlapping across steps (future fixed-time parallel overlap on the same mechanism):
    //    step 0 runs a long ramp (0..80 ms) while step 1 runs a short wave (10..30 ms).
    Scenario overlap = read(
        kHead +
        "  - at_ms: 0\n"
        "    ramp: { Door.level: { from: 0, to: 80, over_ms: 80 } }\n"
        "  - at_ms: 80\n"
        "    wave: { Body.ratio: { square: { low: 0.2, high: 0.8, period_ms: 20 }, for_ms: 20 } }\n"
        "  - at_ms: 100\n"
        "    expect: { Door.level: 80, Body.ratio: 0.2 }\n");
    overlap.steps[1].at_ms = 10;

    World ow;
    const ScenarioRun orun = ow.run(overlap);
    check_text(text_of(orun),
               "passed over=110\n"
               "3 passed start=0 at=80 end=80\n"
               "5 passed start=10 at=30 end=30\n"
               "7 passed start=100 at=100 end=100\n");
    check_text(written_to(ow, "Body.ratio", 100ms), "0.8@10>10 0.2@20>20 0.2@30>30 ");
    CHECK_EQ(count_writes_for(ow, "Body.ratio"), std::size_t{3});
    CHECK_EQ(count_writes_for(ow, "Door.level"), std::size_t{9});
    check_text(one_result(overlap), text_of(orun));
}

TEST_CASE(scenario_motion_scan_one_long_motion_followed_by_many_short_motions)
{
    constexpr int kShortCount = 64;

    // 1. Valid sequential scenario: 1 long ramp followed by 64 sequential short ramps/waves.
    //    Completed motions accumulate in motions_ while active_motions stays compact.
    {
        std::string yaml = kHead;
        yaml += "  - at_ms: 0\n"
                "    ramp: { Body.level: { from: 0, to: 50, over_ms: 100 } }\n";
        for (int i = 0; i < kShortCount; ++i)
        {
            if (i % 2 == 0)
            {
                const int target = (i % 10) + 1;
                yaml += "  - ramp: { Door.level: { from: 0, to: " + std::to_string(target) + ", over_ms: 10 } }\n";
            }
            else
            {
                yaml += "  - wave: { Door.ratio: { square: { low: 0.1, high: 0.9, period_ms: 20 }, for_ms: 20 } }\n";
            }
        }
        yaml += "  - after_ms: 10\n"
                "    expect: { Body.level: 50, Door.ratio: 0.1 }\n";

        const Scenario s = read(yaml);
        World world;
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(run.steps.size(), static_cast<std::size_t>(kShortCount + 2));
        for (const auto& step : run.steps)
        {
            CHECK(step.status == StepStatus::Passed);
        }
        CHECK_EQ(count_writes_for(world, "Body.level"), std::size_t{11}); // 0..100 ms every 10 ms
        CHECK_EQ(count_writes_for(world, "Door.level"), std::size_t{64}); // 32 ramps * 2 writes
        CHECK_EQ(count_writes_for(world, "Door.ratio"), std::size_t{96}); // 32 waves * 3 writes
    }

    // 2. Concurrent overlap (1 long leading motion 0..800 ms + 64 short overlapping motions):
    //    Tests in-place compaction removing 64 finished trailing motions while keeping active_motions[0]
    //    alive through t = 800 ms with exact registration ordering.
    {
        std::string yaml = kHead;
        yaml += "  - at_ms: 0\n"
                "    ramp: { Body.level: { from: 20, to: 100, over_ms: 800 } }\n";
        for (int i = 0; i < kShortCount; ++i)
        {
            if (i % 2 == 0)
            {
                const int target = (i % 10) + 1;
                yaml += "  - ramp: { Door.level: { from: 0, to: " + std::to_string(target) + ", over_ms: 10 } }\n";
            }
            else
            {
                yaml += "  - wave: { Door.ratio: { square: { low: 0.1, high: 0.9, period_ms: 20 }, for_ms: 10 } }\n";
            }
        }
        yaml += "  - after_ms: 10\n"
                "    expect: { Body.level: 100, Door.ratio: 0.1 }\n";

        Scenario s = read(yaml);
        for (int i = 0; i < kShortCount; ++i)
        {
            s.steps[static_cast<std::size_t>(i + 1)].at_ms = (i + 1) * 10;
        }
        s.steps.back().at_ms = 810;

        World world;
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.over_at == at(820ms));
        for (const auto& step : run.steps)
        {
            CHECK(step.status == StepStatus::Passed);
        }
        CHECK(run.steps[0].start == at(0ms));
        CHECK(run.steps[0].at == at(800ms));
        CHECK(run.steps[0].end == at(800ms));

        CHECK_EQ(count_writes_for(world, "Body.level"), std::size_t{81}); // 0..800 ms every 10 ms
        CHECK_EQ(count_writes_for(world, "Door.level"), std::size_t{64}); // 32 ramps * 2 writes
        CHECK_EQ(count_writes_for(world, "Door.ratio"), std::size_t{64}); // 32 waves * 2 writes

        // At t = 30 ms: Body.level (step 0), Door.ratio end (step 2, 20..30), Door.level start (step 3, 30..40).
        std::vector<std::string> at_30;
        for (const std::string& entry : world.log)
        {
            if (entry.find(" for 30 applied at 30") != std::string::npos)
            {
                at_30.push_back(entry);
            }
        }
        check_text(joined(at_30),
                   "Body.level=23 for 30 applied at 30\n"
                   "Door.ratio=0.1 for 30 applied at 30\n"
                   "Door.level=0 for 30 applied at 30\n");

        // Final write is the long motion finishing after all 64 short motions were compacted out.
        CHECK(world.log.back() == "Body.level=100 for 800 applied at 800");
    }
}

TEST_CASE(scenario_motion_scan_multiple_motions_finishing_on_same_tick_including_zero_length)
{
    // Staggered ramp (0..60 ms), wave (20..60 ms), zero-length ramp (60..60 ms), and
    // zero-length wave (60..60 ms) all emit their final write on t = 60 ms.
    Scenario s = read(
        kHead +
        "  - at_ms: 0\n"
        "    ramp: { Body.level: { from: 0, to: 60, over_ms: 60 } }\n"
        "  - wave: { Door.ratio: { square: { low: 0.2, high: 0.6, period_ms: 20 }, for_ms: 40 } }\n"
        "  - ramp: { Door.level: { from: 0, to: 42, over_ms: 10 } }\n"
        "  - wave: { Body.ratio: { square: { low: 0.25, high: 0.75, period_ms: 20 }, for_ms: 10 } }\n"
        "  - after_ms: 20\n"
        "    expect: { Body.level: 60, Door.level: 42, Door.ratio: 0.2, Body.ratio: 0.25 }\n");

    // Align step 1 to overlap 20..60 ms, and make steps 2 and 3 zero-length motions at 60 ms
    // so all four motions finish on the exact same tick (60 ms).
    s.steps[1].at_ms = 20;
    s.steps[2].at_ms = 60;
    s.steps[2].motions[0].length_ms = 0;
    s.steps[3].at_ms = 60;
    s.steps[3].motions[0].length_ms = 0;
    s.steps[4].at_ms = 80;

    World world;
    const ScenarioRun run = world.run(s);
    check_text(text_of(run),
               "passed over=90\n"
               "3 passed start=0 at=60 end=60\n"
               "5 passed start=20 at=60 end=60\n"
               "6 passed start=60 at=60 end=60\n"
               "7 passed start=60 at=60 end=60\n"
               "8 passed start=80 at=80 end=80\n");

    // At t = 60 ms, all four motions finish in exact per-ECU registration order with zero re-emission
    // (World steps Body before Door: Body.level then Body.ratio; Door.ratio then Door.level).
    std::vector<std::string> at_60;
    for (const std::string& entry : world.log)
    {
        if (entry.find(" for 60 applied at 60") != std::string::npos)
        {
            at_60.push_back(entry);
        }
    }
    check_text(joined(at_60),
               "Body.level=60 for 60 applied at 60\n"
               "Body.ratio=0.25 for 60 applied at 60\n"
               "Door.ratio=0.2 for 60 applied at 60\n"
               "Door.level=42 for 60 applied at 60\n");

    CHECK_EQ(count_writes_for(world, "Body.level"), std::size_t{7}); // 0..60 every 10 ms
    CHECK_EQ(count_writes_for(world, "Door.ratio"), std::size_t{5}); // 20..60 every 10 ms
    CHECK_EQ(count_writes_for(world, "Door.level"), std::size_t{1}); // 60 only (length_ms == 0)
    CHECK_EQ(count_writes_for(world, "Body.ratio"), std::size_t{1}); // 60 only (length_ms == 0)
    check_text(one_result(s), text_of(run));

    // Also verify exact cross-ECU ScenarioPort::write() submission order at t = 60 ms:
    // step 0 (Body.level), step 1 (Door.ratio), step 2 (Door.level), step 3 (Body.ratio).
    {
        ManualPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin(connected_peers(s));
        for (int ms = 0; ms <= 60; ms += 10)
        {
            for (const auto& w : port.writes)
            {
                if (w.at <= at(std::chrono::milliseconds(ms)))
                {
                    port.mark_applied(w.ticket, w.at);
                }
            }
            if (ms < 60)
            {
                CHECK(!engine.tick(at(std::chrono::milliseconds(ms))));
            }
        }
        std::vector<std::string> submitted_at_60;
        for (const auto& w : port.writes)
        {
            if (w.at == at(60ms))
            {
                for (const auto& pw : w.writes)
                {
                    submitted_at_60.push_back(pw.peer + "." + pw.name + "=" + value_text(pw.value.value_or(control::Value{})));
                }
            }
        }
        check_text(joined(submitted_at_60),
                   "Body.level=60\n"
                   "Door.ratio=0.2\n"
                   "Door.level=42\n"
                   "Body.ratio=0.25\n");
    }
}

TEST_CASE(scenario_motion_scan_generation_done_does_not_pass_before_final_ticket_applied)
{
    // 1. Without end_ms: all writes are generated by tick(10ms), so active_motions is empty,
    //    yet the final write (for 20 ms, judge at 30 ms) is still pending in sent_.
    //    The engine must stay Running until the ticket is confirmed Applied, and stopped_at()
    //    before confirmation must yield Incomplete (never Passed).
    const Scenario s = read(kHead + "  - at_ms: 0\n"
                                    "    ramp: { Body.level: { from: 0, to: 20, over_ms: 20 } }\n");

    {
        ManualPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin(connected_peers(s));
        CHECK_EQ(port.writes.size(), std::size_t{1}); // 0 ms
        port.mark_applied(port.writes[0].ticket, at(0ms));

        CHECK(!engine.tick(at(0ms)));
        CHECK_EQ(port.writes.size(), std::size_t{2}); // 10 ms
        port.mark_applied(port.writes[1].ticket, at(10ms));

        CHECK(!engine.tick(at(10ms)));
        CHECK_EQ(port.writes.size(), std::size_t{3}); // 20 ms (final write generated; active_motions now empty)

        // Final ticket is still Queued at tick(20ms): must remain Running, NOT Passed.
        CHECK(!engine.tick(at(20ms)));
        CHECK(!engine.over());
        CHECK(engine.run().status == ScenarioStatus::Incomplete);
        CHECK(engine.run().steps[0].status == StepStatus::Running);
        CHECK_EQ(port.writes.size(), std::size_t{3}); // no extra writes generated

        // Confirm final ticket before judge time (30 ms): now tick(30ms) passes the scenario.
        port.mark_applied(port.writes[2].ticket, at(20ms));
        CHECK(engine.tick(at(30ms)));
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].status == StepStatus::Passed);
        CHECK(engine.run().steps[0].at == at(20ms));
        CHECK(engine.run().steps[0].end == at(20ms));
    }

    // 2. stopped_at(20ms) while active_motions is empty but final write ticket is still unconfirmed:
    //    must report Incomplete with step Unfinished (NOT Passed).
    {
        ManualPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin(connected_peers(s));
        port.mark_applied(port.writes[0].ticket, at(0ms));
        CHECK(!engine.tick(at(0ms)));
        port.mark_applied(port.writes[1].ticket, at(10ms));
        CHECK(!engine.tick(at(10ms)));
        CHECK_EQ(port.writes.size(), std::size_t{3});

        engine.stopped_at(at(20ms));
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Incomplete);
        CHECK(engine.run().steps[0].status == StepStatus::Unfinished);
    }

    // 3. With end_ms: 20 matching motion end: can_settle_at(20ms) triggers settle_at(20ms).
    //    If wait_done() still sees non-final Queued, engine must NOT pass early; once confirmed
    //    at the next tick, it transitions cleanly to Passed.
    const Scenario with_end = read("vehicle_sil_scenario: 2\n"
                                   "end_ms: 20\n"
                                   "steps:\n"
                                   "  - at_ms: 0\n"
                                   "    ramp: { Body.level: { from: 0, to: 20, over_ms: 20 } }\n");
    {
        ManualPort port;
        ScenarioEngine engine(with_end, 10ms, port);
        engine.begin(connected_peers(with_end));
        port.mark_applied(port.writes[0].ticket, at(0ms));
        CHECK(!engine.tick(at(0ms)));
        port.mark_applied(port.writes[1].ticket, at(10ms));
        CHECK(!engine.tick(at(10ms)));
        CHECK_EQ(port.writes.size(), std::size_t{3});

        // wait_done() returns still-Queued at 20 ms -> engine must stay Running.
        CHECK(!engine.tick(at(20ms)));
        CHECK_EQ(port.wait_done_calls, std::size_t{1});
        CHECK(!engine.over());
        CHECK(engine.run().steps[0].status == StepStatus::Running);

        // Now confirm the final ticket -> tick(30ms) judges it and passes.
        port.mark_applied(port.writes[2].ticket, at(20ms));
        CHECK(engine.tick(at(30ms)));
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].status == StepStatus::Passed);
        CHECK(engine.run().steps[0].at == at(20ms));
    }
}

TEST_CASE(scenario_motion_scan_final_write_failure_immediate_and_delayed)
{
    const Scenario s = read(kHead + "  - at_ms: 0\n"
                                    "    ramp: { Body.level: { from: 0, to: 20, over_ms: 20 } }\n");

    // 1. Immediate agent refusal (via taken_at_once()) on the final write at 20 ms.
    {
        World world;
        world.refuse = [](const std::string& peer, SimTime t) -> std::optional<control::TargetResult> {
            if (peer == "Body" && t == at(20ms))
            {
                return control::TargetResult{peer, control::TargetStatus::Rejected, std::nullopt, false, "final write refused", 0U, 0U};
            }
            return std::nullopt;
        };
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.over_at == at(10ms));
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[0].at == at(20ms));
        CHECK(run.steps[0].failure.has_value());
        CHECK_EQ(run.steps[0].failure->writes.size(), std::size_t{1});
        CHECK(run.steps[0].failure->writes[0].variable == "Body.level");
        CHECK(run.steps[0].failure->writes[0].at == at(20ms));
        CHECK(run.steps[0].failure->writes[0].applied == false);
        CHECK(run.steps[0].failure->writes[0].reason == "final write refused");
    }

    // 2. Immediate hub refusal (refused_by_hub = true) on the final write at 20 ms.
    {
        World world;
        world.refused_by_hub = true;
        world.refuse = [](const std::string& peer, SimTime t) -> std::optional<control::TargetResult> {
            if (peer == "Body" && t == at(20ms))
            {
                return control::TargetResult{peer, control::TargetStatus::Disconnected, std::nullopt, false, "hub lost link", 0U, 0U};
            }
            return std::nullopt;
        };
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[0].at == at(20ms));
        CHECK(run.steps[0].failure.has_value());
        CHECK_EQ(run.steps[0].failure->writes.size(), std::size_t{1});
        CHECK(run.steps[0].failure->writes[0].reason == "hub lost link");
    }

    // 3. Delayed judge() failure on the final write (ModelEcu rejects level == 13 at apply time).
    {
        const Scenario reject_end = read(kHead + "  - at_ms: 0\n"
                                                 "    ramp: { Body.level: { from: 3, to: 13, over_ms: 20 } }\n");
        World world;
        const ScenarioRun run = world.run(reject_end);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.over_at == at(30ms));
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[0].at == at(20ms));
        CHECK(run.steps[0].failure.has_value());
        CHECK_EQ(run.steps[0].failure->writes.size(), std::size_t{1});
        CHECK(run.steps[0].failure->writes[0].variable == "Body.level");
        CHECK(run.steps[0].failure->writes[0].at == at(20ms));
        CHECK(run.steps[0].failure->writes[0].applied == false);
        CHECK(run.steps[0].failure->writes[0].reason.find("13 is not a level") != std::string::npos);
    }

    // 4. Delayed settle_at() failure on the final write (end_ms == 20, wait_done() returns Rejected).
    {
        const Scenario with_end = read("vehicle_sil_scenario: 2\n"
                                       "end_ms: 20\n"
                                       "steps:\n"
                                       "  - at_ms: 0\n"
                                       "    ramp: { Body.level: { from: 0, to: 20, over_ms: 20 } }\n");
        ManualPort port;
        port.on_wait_done = [](std::uint64_t, control::OperationResult& op) {
            for (auto& t : op.targets)
            {
                t.status = control::TargetStatus::Rejected;
                t.reason = "rejected during settle_at";
                t.applied_writes = 0U;
                t.failed_write = 0U;
            }
        };
        ScenarioEngine engine(with_end, 10ms, port);
        engine.begin(connected_peers(with_end));
        port.mark_applied(port.writes[0].ticket, at(0ms));
        CHECK(!engine.tick(at(0ms)));
        port.mark_applied(port.writes[1].ticket, at(10ms));
        CHECK(!engine.tick(at(10ms)));
        CHECK_EQ(port.writes.size(), std::size_t{3});

        CHECK(engine.tick(at(20ms)));
        CHECK_EQ(port.wait_done_calls, std::size_t{1});
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].status == StepStatus::Failed);
        CHECK(engine.run().steps[0].code == "scenario-write");
        CHECK(engine.run().steps[0].at == at(20ms));
        CHECK(engine.run().steps[0].failure.has_value());
        CHECK_EQ(engine.run().steps[0].failure->writes.size(), std::size_t{1});
        CHECK(engine.run().steps[0].failure->writes[0].reason == "rejected during settle_at");
    }
}

TEST_CASE(scenario_motion_scan_clean_subsequent_runs_tail_cleanup_and_b1_absent)
{
    const Scenario s = read(
        kHead +
        "  - at_ms: 0\n"
        "    ramp:\n"
        "      Body.level: { from: 0, to: 40, over_ms: 40 }\n"
        "      Door.level: { from: 0, to: 20, over_ms: 20 }\n");

    // 1. Stop mid-motion (stopped_at) -> Incomplete, then clean subsequent run -> Passed.
    {
        World stopped;
        stopped.stop_at = at(20ms);
        const ScenarioRun r1 = stopped.run(s);
        CHECK(r1.status == ScenarioStatus::Incomplete);
        CHECK(r1.steps[0].status == StepStatus::Unfinished);

        World clean;
        const ScenarioRun r2 = clean.run(s);
        CHECK(r2.status == ScenarioStatus::Passed);
        check_text(written_to(clean, "Body.level", 50ms), "0@0>0 10@10>10 20@20>20 30@30>30 40@40>40 ");
        check_text(written_to(clean, "Door.level", 50ms), "0@0>0 10@10>10 20@20>20 ");
    }

    // 2. cut_short() mid-motion -> Incomplete, then clean subsequent run -> Passed.
    {
        ManualPort port;
        ScenarioEngine e1(s, 10ms, port);
        e1.begin(connected_peers(s));
        for (const auto& w : port.writes)
        {
            port.mark_applied(w.ticket, w.at);
        }
        CHECK(!e1.tick(at(0ms)));
        e1.cut_short();
        CHECK(e1.over());
        CHECK(e1.run().status == ScenarioStatus::Incomplete);
        CHECK(e1.run().steps[0].status == StepStatus::Unfinished);

        World clean;
        const ScenarioRun r2 = clean.run(s);
        CHECK(r2.status == ScenarioStatus::Passed);
    }

    // 3. Failure mid-motion (dynamic begin_at) -> Failed, then clean subsequent dynamic begin_at run -> Passed.
    {
        World dynamic_world;
        dynamic_world.refuse = [](const std::string& peer, SimTime t) -> std::optional<control::TargetResult> {
            if (peer == "Body" && t == at(60ms))
            {
                return control::TargetResult{peer, control::TargetStatus::Rejected, std::nullopt, false, "mid-run fault", 0U, 0U};
            }
            return std::nullopt;
        };
        const ScenarioRun failed = dynamic_world.run_at(s, at(40ms)); // origin = 50 ms, fault at 60 ms
        CHECK(failed.status == ScenarioStatus::Failed);
        CHECK(failed.start_at == at(50ms));

        // Second dynamic run on the same World at a later virtual time (no fault) succeeds cleanly.
        dynamic_world.refuse = {};
        const ScenarioRun recovered = dynamic_world.run_at(s, at(200ms)); // origin = 210 ms
        CHECK(recovered.status == ScenarioStatus::Passed);
        CHECK(recovered.start_at == at(210ms));
        CHECK(recovered.steps[0].start == at(210ms));
        CHECK(recovered.steps[0].at == at(250ms));
        std::vector<std::string> run2_body;
        std::vector<std::string> run2_door;
        for (const std::string& entry : dynamic_world.log)
        {
            if (entry.find(" applied at 2") != std::string::npos)
            {
                if (entry.rfind("Body.level=", 0) == 0)
                {
                    run2_body.push_back(entry);
                }
                else if (entry.rfind("Door.level=", 0) == 0)
                {
                    run2_door.push_back(entry);
                }
            }
        }
        check_text(joined(run2_body),
                   "Body.level=0 for 210 applied at 210\n"
                   "Body.level=10 for 220 applied at 220\n"
                   "Body.level=20 for 230 applied at 230\n"
                   "Body.level=30 for 240 applied at 240\n"
                   "Body.level=40 for 250 applied at 250\n");
        check_text(joined(run2_door),
                   "Door.level=0 for 210 applied at 210\n"
                   "Door.level=10 for 220 applied at 220\n"
                   "Door.level=20 for 230 applied at 230\n");
    }

    // 4. record_after_fail tail entry while motions are active: clears motions_, lines_->placed,
    //    and lines_->active_motions so no further motion writes are emitted during the tail window,
    //    while post-failure samples continue to be recorded until tail_end.
    {
        const Scenario tail_s = read(
            kHead +
            "  - at_ms: 0\n"
            "    ramp:\n"
            "      Body.level: { from: 0, to: 100, over_ms: 100 }\n"
            "      Door.level: { from: 0, to: 100, over_ms: 100 }\n"
            "    expect: { Body.level: { le: 15 } }\n");
        TimelineRecord record(tail_s);
        World world;
        world.record = &record;
        world.record_after_fail = 40ms;
        const ScenarioRun run = world.run(tail_s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-failed");
        CHECK(run.steps[0].at == at(20ms)); // sample at 20 ms has level=20 > 15; noticed at tick(30ms)
        CHECK(run.over_at == at(30ms));
        CHECK(record.recorded_to() == at(60ms)); // 20 ms + 40 ms tail window

        // Writes for 0..30 ms were submitted before tick(30ms) detected the failure;
        // once FailingTail starts at tick(30ms), NO writes for 40..100 ms may be generated.
        for (const std::string& entry : world.log)
        {
            CHECK(entry.find(" for 40 ") == std::string::npos);
            CHECK(entry.find(" for 50 ") == std::string::npos);
            CHECK(entry.find(" for 60 ") == std::string::npos);
            CHECK(entry.find(" for 70 ") == std::string::npos);
        }
        // Samples through 60 ms were recorded in the tail (find the sampled series for Body.level).
        const auto sampled_it = std::find_if(record.series().begin(), record.series().end(),
                                             [](const TimelineRecord::Series& ser) { return ser.sampled && ser.variable == 0; });
        CHECK(sampled_it != record.series().end());
        CHECK(!sampled_it->samples.empty());
        CHECK(sampled_it->samples.back().last == at(60ms));
    }

    // 5. B1 absent / mixed-absent motion steps and beside-expect preservation:
    //    - all-absent ramp is skipped with known duration (skipped_ms == 30)
    //    - mixed-absent ramp is skipped with Warning scenario-mixed-absent and known duration (20)
    //    - present ramp with absent beside-expect runs the ramp, sets expect_skipped, and emits Warning
    {
        const ScenarioRead r = read_scenario(
            kHead +
                "  - ramp: { Body.boost: { from: 0, to: 10, over_ms: 30 } }\n"
                "  - ramp:\n"
                "      Body.boost: { from: 0, to: 5, over_ms: 10 }\n"
                "      Body.level: { from: 0, to: 10, over_ms: 20 }\n"
                "  - ramp: { Body.level: { from: 0, to: 20, over_ms: 20 } }\n"
                "    expect: { Door.boost: 1 }\n",
            catalog_without_boost());
        CHECK(r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.severity == Severity::Note && f.code == "scenario-step-skipped" && f.line == 3;
        }));
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.severity == Severity::Warning && f.code == "scenario-mixed-absent" && f.line == 4;
        }));
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.severity == Severity::Warning && f.code == "scenario-mixed-absent" && f.line == 7;
        }));

        World world;
        const ScenarioRun run = world.run(*r.scenario);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Skipped);
        CHECK(run.steps[0].start == at(0ms));
        CHECK(run.steps[0].end == at(30ms));
        CHECK(run.steps[1].status == StepStatus::Skipped);
        CHECK(run.steps[1].start == at(30ms));
        CHECK(run.steps[1].end == at(50ms));
        CHECK(run.steps[2].status == StepStatus::Passed);
        CHECK(run.steps[2].start == at(50ms));
        CHECK(run.steps[2].at == at(70ms));
        CHECK(run.steps[2].end == at(70ms));
        CHECK(!run.steps[2].expect_skipped.empty());
        CHECK_EQ(run.unchecked_expects(), std::size_t{1});
        check_text(written_to(world, "Body.level", 80ms), "0@50>50 10@60>60 20@70>70 ");
    }
}

TEST_CASE(scenario_motion_scan_same_tick_ordering_and_wait_until_registers_new_motions)
{
    // Interleaved set, dither, multi-variable ramp, wave, and set/dither sharing exact boundary
    // timestamps (0 ms, 20 ms, 40 ms), followed by a wait_until that resolves AFTER all earlier
    // motions have finished and compacted out of active_motions, then registers new ramp and wave
    // motions inheriting their bases from the earlier lines.
    const Scenario s = read(
        kHead +
        "  - at_ms: 0\n"
        "    set: { Body.level: 10 }\n"
        "  - at_ms: 0\n"
        "    dither: { Body.level: { square: { amplitude: 2, period_ms: 20 } } }\n"
        "  - at_ms: 0\n"
        "    ramp:\n"
        "      Body.level: { to: 30, over_ms: 20 }\n"
        "      Door.level: { from: 0, to: 20, over_ms: 20 }\n"
        "  - at_ms: 20\n"
        "    wave: { Door.level: { square: { low: 5, high: 15, period_ms: 20 }, for_ms: 20 } }\n"
        "  - at_ms: 40\n"
        "    set: { Door.lamp: true }\n"
        "  - at_ms: 40\n"
        "    dither: { Body.level: none }\n"
        "  - wait_until: { Body.pulse: true }\n"
        "    timeout_ms: 300\n"
        "  - ramp: { Body.level: { to: 50, over_ms: 20 } }\n"
        "  - wave: { Door.level: { square: { amplitude: 4, period_ms: 20 }, for_ms: 20 } }\n"
        "  - after_ms: 10\n"
        "    expect: { Body.level: 50, Door.level: 5, Door.lamp: true }\n");

    World world;
    const ScenarioRun run = world.run(s);
    CHECK(run.status == ScenarioStatus::Passed);
    for (const auto& step : run.steps)
    {
        CHECK(step.status == StepStatus::Passed);
    }

    // Verify exact same-tick ordering (World steps Body before Door; within each ECU, order follows
    // step registration): at t = 0 (Body set, dither, ramp; Door ramp), t = 20 (Body ramp end; Door
    // ramp end, wave start), and t = 40 (Body dither off; Door wave end, set lamp).
    std::vector<std::string> boundary_writes;
    for (const std::string& entry : world.log)
    {
        if (entry.find(" for 0 ") != std::string::npos || entry.find(" for 20 ") != std::string::npos ||
            entry.find(" for 40 ") != std::string::npos)
        {
            boundary_writes.push_back(entry);
        }
    }
    check_text(joined(boundary_writes),
               "Body.level=12 for 0 applied at 0\n"
               "Body.level=12 for 0 applied at 0\n"
               "Body.level=12 for 0 applied at 0\n"
               "Door.level=0 for 0 applied at 0\n"
               "Body.level=32 for 20 applied at 20\n"
               "Door.level=20 for 20 applied at 20\n"
               "Door.level=15 for 20 applied at 20\n"
               "Body.level=30 for 40 applied at 40\n"
               "Door.level=5 for 40 applied at 40\n"
               "Door.lamp=true for 40 applied at 40\n");

    // Body.pulse is true at 200 ms -> observed at tick(210ms) -> wait_until ends at 220 ms.
    // New ramp starts at 220 ms inheriting Body.level's line value (30) -> 30@220, 40@230, 50@240.
    // New wave starts at 240 ms inheriting Door.level's line value (5) -> 9@240, 1@250, 5@260.
    CHECK(run.steps[6].at == at(200ms));
    CHECK(run.steps[6].end == at(220ms));
    CHECK(run.steps[7].start == at(220ms));
    CHECK(run.steps[7].at == at(240ms));
    CHECK(run.steps[8].start == at(240ms));
    CHECK(run.steps[8].at == at(260ms));

    std::vector<std::string> late_writes;
    for (const std::string& entry : world.log)
    {
        if (entry.find(" for 220 ") != std::string::npos || entry.find(" for 230 ") != std::string::npos ||
            entry.find(" for 240 ") != std::string::npos || entry.find(" for 250 ") != std::string::npos ||
            entry.find(" for 260 ") != std::string::npos)
        {
            late_writes.push_back(entry);
        }
    }
    check_text(joined(late_writes),
               "Body.level=30 for 220 applied at 220\n"
               "Body.level=40 for 230 applied at 230\n"
               "Body.level=50 for 240 applied at 240\n"
               "Door.level=9 for 240 applied at 240\n"
               "Door.level=1 for 250 applied at 250\n"
               "Door.level=5 for 260 applied at 260\n");

    // Invariant across all delivery policies and ECU stepping orders.
    check_text(one_result(s), text_of(run));
}

TEST_CASE(scenario_motion_scan_missed_write_compacts_remaining_active_motions)
{
    // Exercises the defensive early-return compaction path in submit() when a skipped controller
    // tick triggers missed() after an earlier active motion already finished in the same pass
    // (keep < pos) and another active motion remains after it.
    Scenario s = read(
        kHead +
        "  - at_ms: 10\n"
        "    ramp: { Body.level: { from: 0, to: 10, over_ms: 10 } }\n"
        "  - at_ms: 20\n"
        "    ramp: { Door.level: { from: 0, to: 20, over_ms: 20 } }\n"
        "  - at_ms: 40\n"
        "    ramp: { Body.ratio: { from: 0.0, to: 1.0, over_ms: 20 } }\n");
    s.steps[0].at_ms = 30;
    s.steps[0].motions[0].length_ms = 0; // finishes at 30 ms inside tick(20ms)'s (20, 30] window

    ManualPort port;
    ScenarioEngine engine(s, 10ms, port);
    engine.begin(connected_peers(s));
    CHECK(port.writes.empty());

    // Skip tick(0ms) and tick(10ms), jumping directly to tick(20ms):
    // - motion 0 (at 30 ms, length 0) generates its final write in (20, 30] and finishes (keep stays 0)
    // - motion 1 (at 20 ms) has due_at <= 20 ms -> triggers missed() with keep == 0 < pos == 1
    // - motion 2 (at 40 ms) is compacted cleanly before missed() fails the scenario.
    CHECK(engine.tick(at(20ms)));
    CHECK(engine.over());
    CHECK(engine.run().status == ScenarioStatus::Failed);
    CHECK(engine.run().steps[1].status == StepStatus::Failed);
    CHECK(engine.run().steps[1].code == "scenario-write");
    CHECK(engine.run().steps[1].message.find("was not sent in time") != std::string::npos);
}
