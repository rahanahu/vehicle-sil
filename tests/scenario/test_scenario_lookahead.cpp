// SPDX-License-Identifier: MIT
//
// Pure C++ unit tests (zero SIL Kit dependencies) for:
// - ScenarioEngine two-phase targeted-settle lookahead send suppression (tick_begin / tick_after_settle)
// - Point expect, hold_for_ms, ramp+beside, rejected sent_ write, parallel branch, background dither,
//   chained <= p checks (same-peer, cross-peer, and dynamically opened), offset first_step, unobserved
//   first_step, and zero-overhead settle gating
// - Real in-process control::Hub + control::Agent Command.at timing and receive-time Busy / Invalid
#include "scenario_model.hpp"

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/hub.hpp"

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

/// Synchronous in-process AgentLink forwarding Hub commands straight to a real control::Agent.
class DirectAgentLink final : public control::AgentLink
{
public:
    DirectAgentLink(control::Hub& hub, control::Agent& agent) : hub_(hub), agent_(agent) {}
    void set_connection(control::ConnectionId conn) noexcept { conn_ = conn; }

    bool send(const control::Command& command) override
    {
        ++send_count;
        const control::SubmitResult res = agent_.submit(command);
        hub_.agent_submitted(conn_, command.seq, res);
        return true;
    }

    std::size_t send_count = 0;

private:
    control::Hub& hub_;
    control::Agent& agent_;
    control::ConnectionId conn_ = 0;
};

/// Minimal ScenarioPort backed by a real control::Hub (no threads, no SIL Kit).
class DirectHubPort final : public ScenarioPort
{
public:
    explicit DirectHubPort(control::Hub& hub) : hub_(hub) {}

    std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
    {
        ++write_calls;
        control::OperationRequest req;
        req.writes = std::move(writes);
        req.at = at;
        req.late = control::LatePolicy::Reject;
        req.client = "scenario";
        const std::uint64_t seq = hub_.write(std::move(req));
        open_.push_back(seq);
        return seq;
    }

    void settle() override
    {
        for (const std::uint64_t seq : open_)
        {
            (void)hub_.wait_queued(seq, 0ms);
        }
        open_.clear();
    }

    std::optional<control::OperationResult> result(std::uint64_t ticket) override { return hub_.operation(ticket); }

    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override
    {
        return hub_.wait_done(ticket, 0ms);
    }

    std::size_t write_calls = 0;

private:
    control::Hub& hub_;
    std::vector<std::uint64_t> open_;
};

/// Steps a real control::Agent at `t`, forwarding samples and CommandResults into a real control::Hub.
void step_real_agent(control::Agent& agent, control::Hub& hub, control::ConnectionId conn, SimTime t,
                     ScenarioEngine* engine = nullptr, std::size_t participant_idx = 0)
{
    agent.on_step_begin(t);
    agent.on_step_end(t);
    const control::Snapshot snap = agent.latest();
    if (snap.sequence > 0 && snap.time == t)
    {
        hub.agent_values(conn, snap);
        if (engine != nullptr)
        {
            engine->sample(participant_idx, std::make_shared<const control::Snapshot>(snap));
        }
    }
    std::vector<control::CommandResult> results;
    agent.drain_results(results);
    for (const control::CommandResult& r : results)
    {
        hub.agent_result(conn, r);
    }
}

bool timeline_has_written_value(const TimelineRecord& record, std::int64_t target_value)
{
    for (const auto& series : record.series())
    {
        for (const auto& pt : series.written)
        {
            if (const auto* iv = std::get_if<std::int64_t>(&pt.value); iv != nullptr && *iv == target_value)
            {
                return true;
            }
        }
    }
    return false;
}

} // namespace

TEST_CASE(scenario_lookahead_point_expect_ng_suppresses_11ms_write_and_record_after_fail_keeps_zero)
{
    const Scenario s = read(kHead + R"(
  - at_ms: 10
    expect:
      Body.level: 1
  - after_ms: 1
    set:
      Body.level: 80
)",
                            catalog(1ms, 1ms));

    // NG case (without record_after_fail): 10ms expect fails; 11ms set: 80 is NEVER sent/applied/recorded.
    for (const auto& [name, policy] : policies())
    {
        (void)name;
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.policy = policy;
        world.settle_before_write = true;
        TimelineRecord record(s);
        world.record = &record;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].at == at(10ms));
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK_EQ(world.write_calls(), std::size_t{0});
        CHECK(world.log.empty());
        CHECK_EQ(world.ecus[0].level, std::int64_t{0});
        CHECK(!timeline_has_written_value(record, 80));
        CHECK(record.recorded_to() == at(10ms));
        // Settled 10ms sample MUST be preserved by close_record().
        const TimelineRecord::Series* sampled_series = nullptr;
        for (const auto& ser : record.series())
        {
            if (ser.sampled)
            {
                sampled_series = &ser;
            }
        }
        CHECK(sampled_series != nullptr);
        CHECK(!sampled_series->samples.empty());
        CHECK(sampled_series->last_sample == at(10ms));
        // Targeted settle only ran at 10ms (zero constant overhead on ticks 0..9ms).
        CHECK_EQ(world.settled_ticks.size(), std::size_t{1});
        CHECK(world.settled_ticks[0] == at(10ms));
    }

    // NG case WITH record_after_fail = 5ms: ECU keeps 0 through 15ms and timeline records 0 through 15ms.
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.policy = [](std::size_t, SimTime) { return 2; }; // worst-case: step at p hasn't run yet
        world.settle_before_write = true;
        world.record_after_fail = 5ms;
        TimelineRecord record(s);
        world.record = &record;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].at == at(10ms));
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK_EQ(world.write_calls(), std::size_t{0});
        CHECK_EQ(world.ecus[0].level, std::int64_t{0});
        CHECK(!timeline_has_written_value(record, 80));
        CHECK(record.recorded_to() == at(15ms));
        const TimelineRecord::Series* sampled_series = nullptr;
        for (const auto& ser : record.series())
        {
            if (ser.sampled)
            {
                sampled_series = &ser;
            }
        }
        CHECK(sampled_series != nullptr);
        CHECK(!sampled_series->samples.empty());
        CHECK(sampled_series->last_sample == at(15ms));
        for (const auto& pt : sampled_series->samples)
        {
            CHECK_EQ(std::get<std::int64_t>(pt.value), std::int64_t{0});
        }
        // Only tick 10ms settled; FailingTail ticks 11..16ms never settled.
        CHECK_EQ(world.settled_ticks.size(), std::size_t{1});
        CHECK(world.settled_ticks[0] == at(10ms));
    }

    // Passing control at 10ms: DOES apply 80 at 11ms and records it in TimelineRecord::written().
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[0].own_level = std::make_pair(at(10ms), std::int64_t{1});
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;
        TimelineRecord record(s);
        world.record = &record;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[0].at == at(10ms));
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.steps[1].issued);
        CHECK(run.steps[1].at == at(11ms));
        CHECK_EQ(world.write_calls(), std::size_t{1});
        CHECK_EQ(world.ecus[0].level, std::int64_t{80});
        CHECK(timeline_has_written_value(record, 80));
    }
}

TEST_CASE(scenario_lookahead_hold_for_ms_ng_at_10ms_suppresses_11ms_write)
{
    const Scenario s = read(kHead + R"(
  - at_ms: 5
    hold_for_ms: 5
    expect:
      Body.level: 0
  - after_ms: 1
    set:
      Body.level: 80
)",
                            catalog(1ms, 1ms));

    // NG: Body.level flips to 5 at 10ms (end of hold_for_ms) -> 11ms set: 80 must be suppressed.
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[0].own_level = std::make_pair(at(10ms), std::int64_t{5});
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].at == at(10ms));
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK_EQ(world.write_calls(), std::size_t{0});
        CHECK_EQ(world.ecus[0].level, std::int64_t{5});
    }

    // Passing control: Body.level stays 0 through 10ms -> 11ms set: 80 is applied.
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.steps[1].at == at(11ms));
        CHECK_EQ(world.ecus[0].level, std::int64_t{80});
    }
}

TEST_CASE(scenario_lookahead_ramp_beside_ng_at_200ms_suppresses_210ms_write)
{
    const Scenario s = read(kHead + R"(
  - at_ms: 0
    ramp:
      Body.level: { from: 0, to: 100, over_ms: 200 }
    expect:
      Body.pulse: false
  - after_ms: 10
    set:
      Body.level: 50
)",
                            catalog(10ms, 10ms));

    // ModelEcu sets pulse = true ONLY at 200ms!
    // Under targeted settle, ramp's beside watch breaks at 200ms BEFORE 210ms set: 50 is sent.
    World world;
    world.tick = 10ms;
    world.ecus[0].step = 10ms;
    world.ecus[0].sample_period = 10ms;
    world.policy = [](std::size_t, SimTime) { return 2; };
    world.settle_before_write = true;
    TimelineRecord record(s);
    world.record = &record;

    const ScenarioRun run = world.run(s, 500ms);
    CHECK(run.status == ScenarioStatus::Failed);
    CHECK(run.steps[0].status == StepStatus::Failed);
    CHECK(run.steps[0].at == at(200ms));
    CHECK(run.steps[1].status == StepStatus::NotRun);
    CHECK(!run.steps[1].issued);
    for (const auto& ser : record.series())
    {
        if (!ser.sampled)
        {
            for (const auto& w : ser.written)
            {
                CHECK(w.at <= at(200ms));
            }
        }
    }
    CHECK(std::none_of(world.log.begin(), world.log.end(),
                       [](const std::string& line) { return line.find("for 210") != std::string::npos; }));
}

TEST_CASE(scenario_lookahead_rejected_sent_write_at_10ms_suppresses_11ms_write)
{
    // ModelEcu rejects level == 13 at apply time (step 10ms).
    const Scenario ng = read(kHead + R"(
  - at_ms: 10
    set:
      Body.level: 13
  - after_ms: 1
    set:
      Body.level: 80
)",
                             catalog(1ms, 1ms));

    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;
        TimelineRecord record(ng);
        world.record = &record;

        const ScenarioRun run = world.run(ng, 50ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK_EQ(world.write_calls(), std::size_t{1});
        CHECK(!timeline_has_written_value(record, 80));
        CHECK_EQ(world.ecus[0].level, std::int64_t{0});
    }

    // Passing control: level == 12 at 10ms succeeds -> 11ms set: 80 is sent and applied.
    const Scenario ok = read(kHead + R"(
  - at_ms: 10
    set:
      Body.level: 12
  - after_ms: 1
    set:
      Body.level: 80
)",
                             catalog(1ms, 1ms));
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(ok, 50ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.steps[1].at == at(11ms));
        CHECK_EQ(world.write_calls(), std::size_t{2});
        CHECK_EQ(world.ecus[0].level, std::int64_t{80});
    }
}

TEST_CASE(scenario_lookahead_parallel_branch1_ng_at_10ms_suppresses_branch2_11ms_write)
{
    // Parallel branches support set/ramp/wave: Branch 1 sets Body.level = 13 (rejected by ModelEcu
    // at apply step 10ms) -> Branch 2's 11ms write to Door.level = 80 is NEVER sent.
    const Scenario ng = read(kHead + R"(
  - at_ms: 0
    parallel:
      branches:
        - steps:
            - after_ms: 10
              set:
                Body.level: 13
        - steps:
            - after_ms: 11
              set:
                Door.level: 80
)",
                             catalog(1ms, 1ms));

    // NG: branch 1 fails at 10ms -> branch 2's 11ms write to Door is NEVER sent.
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[1].step = 1ms;
        world.ecus[1].sample_period = 1ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;
        TimelineRecord record(ng);
        world.record = &record;

        const ScenarioRun run = world.run(ng, 50ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK_EQ(world.write_calls(), std::size_t{1});
        CHECK_EQ(world.ecus[1].level, std::int64_t{0});
        CHECK(!timeline_has_written_value(record, 80));
    }

    // Passing control: branch 1 sets Body.level = 12 (accepted at 10ms) -> branch 2 applies Door.level = 80 at 11ms.
    const Scenario ok = read(kHead + R"(
  - at_ms: 0
    parallel:
      branches:
        - steps:
            - after_ms: 10
              set:
                Body.level: 12
        - steps:
            - after_ms: 11
              set:
                Door.level: 80
)",
                             catalog(1ms, 1ms));
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[1].step = 1ms;
        world.ecus[1].sample_period = 1ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(ok, 50ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.steps[1].at == at(11ms));
        CHECK_EQ(world.write_calls(), std::size_t{2});
        CHECK_EQ(world.ecus[1].level, std::int64_t{80});
    }
}

TEST_CASE(scenario_lookahead_background_dither_grid_suppressed_after_10ms_ng)
{
    const Scenario s = read(kDitherHead + R"(
inputs:
  Body.level:
    dither: { triangle: { amplitude: 2, period_ms: 4 } }
end_ms: 20
steps:
  - at_ms: 0
    set:
      Body.level: 10
  - at_ms: 10
    expect:
      Door.level: 1
)",
                            catalog(1ms, 1ms));

    // NG: Door.level == 0 != 1 at 10ms -> background dither grid must stop at 10ms (NO 11ms write!).
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[1].step = 1ms;
        world.ecus[1].sample_period = 1ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::Failed);
        CHECK(run.steps[1].at == at(10ms));
        // Only writes for 0..10ms (11 writes total); zero writes for >= 11ms!
        CHECK_EQ(world.write_calls(), std::size_t{11});
        CHECK(std::none_of(world.log.begin(), world.log.end(),
                           [](const std::string& line) { return line.find("for 11") != std::string::npos; }));
    }

    // Passing control: Door.level == 1 at 10ms -> dither continues through 19ms (20 writes total).
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[1].step = 1ms;
        world.ecus[1].sample_period = 1ms;
        world.ecus[1].own_level = std::make_pair(at(10ms), std::int64_t{1});
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(world.write_calls(), std::size_t{20});
    }
}

TEST_CASE(scenario_lookahead_chained_checks_at_or_before_p_suppress_11ms_write)
{
    // Chained static checks: at_ms: 10 expect Body -> after_ms: 0 expect Door -> after_ms: 1 set Body.
    const Scenario s = read(kHead + R"(
  - at_ms: 10
    expect:
      Body.level: 1
  - after_ms: 0
    expect:
      Door.level: 2
  - after_ms: 1
    set:
      Body.level: 80
)",
                            catalog(1ms, 1ms));

    // Step 1 (Body) passes at 10ms, Step 2 (Door) FAILS at 10ms -> Step 3 (11ms set) suppressed!
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[1].step = 1ms;
        world.ecus[1].sample_period = 1ms;
        world.ecus[0].own_level = std::make_pair(at(10ms), std::int64_t{1});
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Failed);
        CHECK(run.steps[1].at == at(10ms));
        CHECK(run.steps[2].status == StepStatus::NotRun);
        CHECK(!run.steps[2].issued);
        CHECK_EQ(world.write_calls(), std::size_t{0});
    }

    // Passing control: both Body (1) and Door (2) match at 10ms -> Step 3 applies 80 at 11ms.
    {
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[1].step = 1ms;
        world.ecus[1].sample_period = 1ms;
        world.ecus[0].own_level = std::make_pair(at(10ms), std::int64_t{1});
        world.ecus[1].own_level = std::make_pair(at(10ms), std::int64_t{2});
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 50ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[2].status == StepStatus::Passed);
        CHECK(run.steps[2].at == at(11ms));
        CHECK_EQ(world.ecus[0].level, std::int64_t{80});
    }

    // Dynamically opened chained check at <= p:
    // Step 1: wait_until Body.level == 11 (timeout_ms: 10) -> passes at 10ms -> issues Step 2
    // (at_ms: 10 expect Door == 2, constructed programmatically to exercise multi-round
    // tick_after_settle) and Step 3 (after_ms: 1 set Door = 80) while background dither has a
    // write in (10, 11]. Verify tick_after_settle(10ms, &req2) emits a second SettleRequest for
    // Door BEFORE calling submit().
    {
        Scenario with_dither = read(kDitherHead + R"(
inputs:
  Body.level:
    dither: { triangle: { amplitude: 1, period_ms: 4 } }
steps:
  - at_ms: 0
    set:
      Body.level: 10
  - at_ms: 0
    wait_until:
      Body.level: 11
    timeout_ms: 10
  - after_ms: 0
    expect:
      Door.level: 2
  - after_ms: 1
    set:
      Door.level: 80
)",
                                    catalog(1ms, 1ms));
        // Anchor Step 2 at absolute 10ms so passing Step 1 at p = 10ms opens a <= p check on Door.
        with_dither.steps[2].at_ms = 10;
        with_dither.steps[2].after_ms = 0;

        // Direct tick_begin / tick_after_settle test verifying 2nd SettleRequest for newly opened Door watch.
        struct ImmediateApplyPort final : public ScenarioPort
        {
            std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime t) override
            {
                const std::uint64_t ticket = ++next_ticket;
                control::OperationResult op;
                op.seq = ticket;
                op.request.writes = writes;
                op.request.at = t;
                std::map<std::string, std::uint32_t> counts;
                for (const auto& w : writes)
                {
                    ++counts[w.peer];
                }
                for (const auto& [peer_name, cnt] : counts)
                {
                    op.targets.push_back(control::TargetResult{peer_name, control::TargetStatus::Applied, t, false, "", cnt});
                }
                results[ticket] = std::move(op);
                ++calls;
                return ticket;
            }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t ticket) override
            {
                const auto it = results.find(ticket);
                return it == results.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
            }
            std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
            std::uint64_t next_ticket = 0;
            std::size_t calls = 0;
            std::map<std::uint64_t, control::OperationResult> results;
        };

        ImmediateApplyPort immediate_port;
        ScenarioEngine engine(with_dither, 1ms, immediate_port);
        std::vector<EnginePeer> peers(2);
        peers[0].connected = true;
        peers[0].schema = model_variables();
        peers[1].connected = true;
        peers[1].schema = model_variables();
        engine.begin(peers);

        const auto make_snap = [](SimTime t, std::int64_t level) {
            control::Snapshot snap;
            snap.time = t;
            snap.sequence = static_cast<std::uint64_t>(ms_of(t) + 1);
            snap.values = {control::Value{level}, control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                           control::Value{false}, control::Value{0.0}, control::Value{std::int64_t{-1}},
                           control::Value{std::int64_t{-1}}, control::Value{false}, control::Value{0.0}};
            return std::make_shared<const control::Snapshot>(std::move(snap));
        };

        for (int ms = 0; ms < 10; ++ms)
        {
            const SimTime t = at(std::chrono::milliseconds(ms));
            engine.sample(0, make_snap(t, 10));
            engine.sample(1, make_snap(t, 0));
            auto req = engine.tick_begin(t);
            if (req)
            {
                ScenarioEngine::SettleRequest next;
                CHECK(!engine.tick_after_settle(t, &next));
                CHECK(!next.needed());
            }
        }
        const std::size_t writes_before_10 = immediate_port.calls;
        // At p = 10ms: Step 1 (wait_until Body.level == 11, until=10ms) is in watches_ (Body only!).
        auto req1 = engine.tick_begin(at(10ms));
        CHECK(req1.has_value());
        CHECK_EQ(req1->participants.size(), std::size_t{1});
        CHECK_EQ(req1->participants[0], std::size_t{0}); // Body only

        // Deliver Body@10ms with level=11 (passes wait_until!), do NOT deliver Door@10ms yet.
        engine.sample(0, make_snap(at(10ms), 11));
        ScenarioEngine::SettleRequest req2;
        CHECK(!engine.tick_after_settle(at(10ms), &req2));
        // Must request Door (participant 1) BEFORE calling submit()!
        CHECK(req2.needed());
        CHECK_EQ(req2.participants.size(), std::size_t{1});
        CHECK_EQ(req2.participants[0], std::size_t{1});
        CHECK_EQ(immediate_port.calls, writes_before_10);

        // Now deliver Door@10ms with level=0 (NG != 2) -> fails Step 2 without sending any 11ms write!
        engine.sample(1, make_snap(at(10ms), 0));
        ScenarioEngine::SettleRequest req3;
        CHECK(engine.tick_after_settle(at(10ms), &req3));
        CHECK(!req3.needed());
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[2].status == StepStatus::Failed);
        CHECK(engine.run().steps[3].status == StepStatus::NotRun);
        CHECK(!engine.run().steps[3].issued);
        CHECK_EQ(immediate_port.calls, writes_before_10);
    }
}

TEST_CASE(scenario_lookahead_offset_first_step_805ms_and_unobserved_first_step)
{
    // Body has offset first_step = 805ms (step = 100ms -> steps at 805, 905, 1005ms).
    // Door has step = 5ms (steps at 0, 5, ..., 905, 910ms). Controller tick = 5ms.
    const Scenario s = read(kHead + R"(
  - at_ms: 905
    expect:
      Body.level: 1
  - at_ms: 910
    set:
      Door.level: 80
)",
                            catalog(100ms, 5ms));

    // NG at 905ms: Body.level == 0 -> suppresses Door.level = 80 at 910ms.
    {
        World world;
        world.tick = 5ms;
        world.ecus[0].step = 100ms;
        world.ecus[0].sample_period = 100ms;
        world.ecus[0].first_step = at(805ms);
        world.ecus[0].next_step = at(805ms);
        world.ecus[1].step = 5ms;
        world.ecus[1].sample_period = 5ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 1100ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].at == at(905ms));
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK_EQ(world.write_calls(), std::size_t{0});
        CHECK_EQ(world.ecus[1].level, std::int64_t{0});
        CHECK_EQ(world.settled_ticks.size(), std::size_t{1});
        CHECK(world.settled_ticks[0] == at(905ms));
    }

    // Passing control at 905ms: Body.level == 1 at 905ms -> Door.level = 80 applies at 910ms.
    {
        World world;
        world.tick = 5ms;
        world.ecus[0].step = 100ms;
        world.ecus[0].sample_period = 100ms;
        world.ecus[0].first_step = at(805ms);
        world.ecus[0].next_step = at(805ms);
        world.ecus[0].own_level = std::make_pair(at(905ms), std::int64_t{1});
        world.ecus[1].step = 5ms;
        world.ecus[1].sample_period = 5ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 1100ms);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[0].at == at(905ms));
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.steps[1].at == at(910ms));
        CHECK_EQ(world.write_calls(), std::size_t{1});
        CHECK_EQ(world.ecus[1].level, std::int64_t{80});
    }

    // Unobserved first_step == std::nullopt on Body (read): never falls back to 0, suppresses 910ms write.
    {
        World world;
        world.tick = 5ms;
        world.ecus[0].step = 100ms;
        world.ecus[0].sample_period = 100ms;
        world.ecus[0].first_step = std::nullopt;
        world.ecus[1].step = 5ms;
        world.ecus[1].sample_period = 5ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;

        const ScenarioRun run = world.run(s, 1100ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[1].status == StepStatus::NotRun);
        CHECK(!run.steps[1].issued);
        CHECK_EQ(world.write_calls(), std::size_t{0});
    }

    // Unobserved first_step == std::nullopt on write target: fails immediately with scenario-write (never 0).
    {
        const Scenario write_unobserved = read(kHead + R"(
  - at_ms: 10
    set:
      Body.level: 5
)",
                                               catalog(100ms, 5ms));
        World world;
        world.tick = 5ms;
        world.ecus[0].step = 100ms;
        world.ecus[0].first_step = std::nullopt;
        world.settle_before_write = true;

        const ScenarioRun run = world.run(write_unobserved, 100ms);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].status == StepStatus::Failed);
        CHECK(run.steps[0].code == "scenario-write");
        CHECK(run.steps[0].message.find("no observed first step") != std::string::npos);
        CHECK_EQ(world.write_calls(), std::size_t{0});
    }
}

TEST_CASE(scenario_lookahead_zero_settle_requests_without_gating_check)
{
    const Scenario s = read(kHead + R"(
  - at_ms: 1
    set:
      Body.level: 10
  - at_ms: 5
    expect:
      Body.level: 10
  - at_ms: 10
    expect:
      Body.level: 10
)",
                            catalog(1ms, 1ms));

    World world;
    world.tick = 1ms;
    world.ecus[0].step = 1ms;
    world.ecus[0].sample_period = 1ms;
    world.policy = [](std::size_t, SimTime) { return 2; };
    world.settle_before_write = true;

    const ScenarioRun run = world.run(s, 50ms);
    CHECK(run.status == ScenarioStatus::Passed);
    // No expect gates a subsequent write in (p, p + tick] -> ZERO SettleRequests emitted!
    CHECK(world.settled_ticks.empty());
}

TEST_CASE(scenario_real_hub_and_agent_command_at_timing)
{
    // Real control::Hub + real control::Agent (zero SIL Kit):
    // Verify Command.at = 2ms queued before 1ms (tick = 5ms and tick = 2ms) is NOT applied at 1ms,
    // and IS applied at exactly 2ms (applied_at == 2ms).
    for (const SimDuration tick : {5ms, 2ms})
    {
        control::AgentOptions opts;
        opts.sample_period = 1ms;
        control::Agent agent(opts);
        std::int64_t level = 0;
        std::int64_t applied_value_at_1ms = -1;
        std::int64_t applied_value_at_2ms = -1;
        agent.input("level", &level, control::VariableOptions{.min = 0.0, .max = 100.0});
        agent.complete_schema();

        control::Hub hub;
        auto link = std::make_shared<DirectAgentLink>(hub, agent);
        control::PeerHello hello;
        hello.participant = "Body";
        hello.incarnation = "inc-1";
        hello.schema = agent.schema();
        hello.max_pending = opts.max_pending;
        hello.virtual_time = true;
        hello.step = 1ms;
        hello.sample_period = 1ms;
        const control::ConnectionId conn = hub.agent_connected(std::move(hello), link);
        link->set_connection(conn);

        ScenarioCatalog cat;
        cat.push_back(CatalogParticipant{"Body", "", 1ms, agent.schema()});
        const Scenario s = read(kHead + R"(
  - at_ms: 2
    set:
      Body.level: 42
)",
                                cat);

        DirectHubPort port(hub);
        ScenarioEngine engine(s, tick, port);
        EnginePeer peer;
        peer.connected = true;
        peer.schema = agent.schema();
        peer.first_step = at(0ms);
        engine.begin({peer});

        // Tick at p = 0ms queues the at = 2ms command in (0ms, tick] BEFORE step 1ms runs!
        CHECK(!engine.tick(at(0ms)));
        CHECK_EQ(port.write_calls, std::size_t{1});
        CHECK_EQ(link->send_count, std::size_t{1});

        // Step 0ms and 1ms: command with at = 2ms MUST NOT apply at 0ms or 1ms.
        step_real_agent(agent, hub, conn, at(0ms), &engine, 0);
        CHECK_EQ(level, std::int64_t{0});
        step_real_agent(agent, hub, conn, at(1ms), &engine, 0);
        applied_value_at_1ms = level;
        CHECK_EQ(applied_value_at_1ms, std::int64_t{0});

        // Step 2ms: command with at = 2ms MUST apply at exactly 2ms!
        step_real_agent(agent, hub, conn, at(2ms), &engine, 0);
        applied_value_at_2ms = level;
        CHECK_EQ(applied_value_at_2ms, std::int64_t{42});

        // Advance controller ticks until ScenarioEngine judges and passes at 2ms.
        bool over = false;
        for (SimTime p = SimTime{} + tick; p <= at(20ms) && !over; p += tick)
        {
            over = engine.tick(p);
        }
        CHECK(over);
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].status == StepStatus::Passed);
        CHECK(engine.run().steps[0].at == at(2ms));
    }
}

TEST_CASE(scenario_real_hub_and_agent_receive_time_busy_fails_without_retry)
{
    // Real control::Hub + real control::Agent with max_pending = 1 saturated:
    // Second write in the same tick gets immediate TargetStatus::Busy after settle() ->
    // immediate scenario-write, zero retry, subsequent step stays NotRun.
    control::AgentOptions opts;
    opts.max_pending = 1;
    opts.sample_period = 1ms;
    control::Agent agent(opts);
    std::int64_t level = 0;
    agent.input("level", &level, control::VariableOptions{.min = 0.0, .max = 100.0});
    agent.complete_schema();

    control::Hub hub;
    auto link = std::make_shared<DirectAgentLink>(hub, agent);
    control::PeerHello hello;
    hello.participant = "Body";
    hello.incarnation = "inc-busy";
    hello.schema = agent.schema();
    // Allow Hub to dispatch the 2nd write to the real Agent so Agent::submit() rejects it at
    // receive time with SubmitStatus::Busy (max_pending = 1 saturated).
    hello.max_pending = 4;
    hello.virtual_time = true;
    hello.step = 1ms;
    hello.sample_period = 1ms;
    const control::ConnectionId conn = hub.agent_connected(std::move(hello), link);
    link->set_connection(conn);

    // Saturate the single pending slot with an earlier external command at 5ms before scenario writes.
    control::OperationRequest pre;
    pre.writes = {control::PeerWrite{"Body", "level", control::Value{std::int64_t{1}}}};
    pre.at = at(5ms);
    pre.late = control::LatePolicy::Reject;
    pre.client = "external";
    const std::uint64_t pre_seq = hub.write(std::move(pre));
    CHECK(hub.wait_queued(pre_seq, 0ms));
    CHECK_EQ(link->send_count, std::size_t{1});

    ScenarioCatalog cat;
    cat.push_back(CatalogParticipant{"Body", "", 1ms, agent.schema()});
    const Scenario s = read(kHead + R"(
  - at_ms: 1
    set:
      Body.level: 20
  - at_ms: 10
    set:
      Body.level: 80
)",
                            cat);

    DirectHubPort port(hub);
    ScenarioEngine engine(s, 5ms, port);
    EnginePeer peer;
    peer.connected = true;
    peer.schema = agent.schema();
    peer.first_step = at(0ms);
    engine.begin({peer});

    // At p = 0ms, tick submits at_ms: 1 (queued into saturated max_pending=1 agent -> immediate Busy).
    CHECK(engine.tick(at(0ms)));
    CHECK(engine.run().status == ScenarioStatus::Failed);
    CHECK(engine.run().steps[0].status == StepStatus::Failed);
    CHECK(engine.run().steps[0].code == "scenario-write");
    CHECK(engine.run().steps[0].failure.has_value());
    CHECK(!engine.run().steps[0].failure->writes.empty());
    CHECK(engine.run().steps[0].failure->writes[0].applied == std::optional<bool>(false));
    CHECK(engine.run().steps[1].status == StepStatus::NotRun);
    CHECK(!engine.run().steps[1].issued);
    // Zero retry: exactly 1 scenario write call (plus 1 pre-fill command = 2 total sends on link).
    CHECK_EQ(port.write_calls, std::size_t{1});
    CHECK_EQ(link->send_count, std::size_t{2});
    CHECK_EQ(agent.stats().busy, std::uint64_t{1});
}

TEST_CASE(scenario_real_hub_and_agent_receive_time_invalid_fails_without_retry)
{
    // Real control::Hub + real control::Agent:
    // Writing a Parameter after step 0 is rejected at receive time with SubmitStatus::Invalid ->
    // immediate TargetStatus::Invalid after settle(), scenario-write, applied == false, zero retry.
    control::AgentOptions opts;
    opts.sample_period = 1ms;
    control::Agent agent(opts);
    std::int64_t gain = 0;
    std::int64_t level = 0;
    agent.input("gain", &gain, control::VariableOptions{.parameter = true});
    agent.input("level", &level, control::VariableOptions{.min = 0.0, .max = 100.0});
    agent.complete_schema();

    control::Hub hub;
    auto link = std::make_shared<DirectAgentLink>(hub, agent);
    control::PeerHello hello;
    hello.participant = "Body";
    hello.incarnation = "inc-invalid";
    hello.schema = agent.schema();
    hello.max_pending = opts.max_pending;
    hello.virtual_time = true;
    hello.step = 1ms;
    hello.sample_period = 1ms;
    const control::ConnectionId conn = hub.agent_connected(std::move(hello), link);
    link->set_connection(conn);

    // Step 0 runs so the Parameter is no longer writable at receive time.
    step_real_agent(agent, hub, conn, at(0ms));

    ScenarioCatalog cat;
    cat.push_back(CatalogParticipant{"Body", "", 1ms, agent.schema()});
    // Build a scenario that writes Parameter `gain` at 1ms (allowed by catalog if declared as Input,
    // or programmatically constructed to exercise Agent::submit() receive-time Invalid!).
    ScenarioCatalog permissive_cat;
    std::vector<control::VariableInfo> permissive_schema = agent.schema();
    permissive_schema[0].causality = control::Causality::Input; // bypass static YAML check to hit real Agent::submit()
    permissive_cat.push_back(CatalogParticipant{"Body", "", 1ms, permissive_schema});

    const Scenario s = read(kHead + R"(
  - at_ms: 1
    set:
      Body.gain: 7
  - at_ms: 10
    set:
      Body.level: 80
)",
                            permissive_cat);

    DirectHubPort port(hub);
    ScenarioEngine engine(s, 1ms, port);
    EnginePeer peer;
    peer.connected = true;
    peer.schema = agent.schema();
    peer.first_step = at(0ms);
    engine.begin({peer});

    CHECK(engine.tick(at(0ms)));
    CHECK(engine.run().status == ScenarioStatus::Failed);
    CHECK(engine.run().steps[0].status == StepStatus::Failed);
    CHECK(engine.run().steps[0].code == "scenario-write");
    CHECK(engine.run().steps[0].failure.has_value());
    CHECK(!engine.run().steps[0].failure->writes.empty());
    CHECK(engine.run().steps[0].failure->writes[0].applied == std::optional<bool>(false));
    CHECK(engine.run().steps[1].status == StepStatus::NotRun);
    CHECK(!engine.run().steps[1].issued);
    CHECK_EQ(port.write_calls, std::size_t{1});
    CHECK_EQ(link->send_count, std::size_t{1});
    CHECK_EQ(agent.stats().invalid, std::uint64_t{1});
    CHECK_EQ(gain, std::int64_t{0});
}
