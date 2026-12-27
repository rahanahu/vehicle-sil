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

    // Unobserved first_step == std::nullopt on Body (read): never falls back to 0, reports
    // Incomplete (scenario-first-step-unobserved) under every_step, and suppresses 910ms write.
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
        CHECK(run.status == ScenarioStatus::Incomplete);
        CHECK(run.steps[0].status == StepStatus::Unfinished);
        CHECK(run.steps[0].code == "scenario-first-step-unobserved");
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

TEST_CASE(scenario_close_record_excludes_unsettled_and_extra_samples_at_now_deterministically)
{
    // Two scenario participants (Body settled at 10ms, Door unsettled at 10ms) plus one extra
    // recorded participant (Aux). Compare Run A (only < 10ms samples for Door/Aux) against Run B
    // (Door@10ms and Aux@10ms raced into queues before tick_after_settle(10ms)): close_record()
    // must keep Body@10ms while excluding unsettled Door@10ms and extra Aux@10ms identically.
    const ScenarioCatalog cat{
        CatalogParticipant{"Body", "", 1ms, model_variables()},
        CatalogParticipant{"Door", "", 1ms, model_variables()},
    };
    const Scenario s = read(kHead + R"(
  - at_ms: 10
    expect:
      Body.level: 1
  - after_ms: 1
    set:
      Body.level: 80
  - at_ms: 50
    expect:
      Door.level: 0
)",
                            cat);

    const std::vector<RecordedVariable> extra_vars{
        RecordedVariable{"Aux", "level", "Aux.level", control::ValueType::Integer, {}, 1ms},
    };

    const auto make_snap = [](SimTime t, std::int64_t lvl, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values = {control::Value{lvl},           control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                        control::Value{false},         control::Value{0.0},             control::Value{std::int64_t{0}},
                        control::Value{std::int64_t{0}}, control::Value{false},         control::Value{0.0}};
        return snap;
    };

    const auto run_once = [&](bool race_unsettled_at_10ms) {
        TimelineRecord rec(s, {}, extra_vars);
        struct StubPort final : ScenarioPort
        {
            std::size_t writes = 0;
            std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override
            {
                ++writes;
                return writes;
            }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
            std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
        } port;

        ScenarioEngine engine(s, 1ms, port, {}, &rec);
        EnginePeer body_peer;
        body_peer.connected = true;
        body_peer.schema = model_variables();
        body_peer.first_step = at(0ms);
        EnginePeer door_peer = body_peer;
        engine.begin({body_peer, door_peer});

        EnginePeer aux_peer;
        aux_peer.connected = true;
        aux_peer.schema = model_variables();
        aux_peer.first_step = at(0ms);
        engine.begin_extra({aux_peer});

        for (std::int64_t ms = 0; ms < 10; ++ms)
        {
            const auto t = SimTime{} + std::chrono::milliseconds(ms);
            const auto seq = static_cast<std::uint64_t>(ms + 1);
            engine.sample(0, make_snap(t, 0, seq));
            engine.sample(1, make_snap(t, 0, seq));
            engine.extra_sample(0, make_snap(t, 0, seq));
            const auto req = engine.tick_begin(t);
            CHECK(!req.has_value());
            CHECK(!engine.over());
        }

        const auto req10 = engine.tick_begin(at(10ms));
        CHECK(req10.has_value());
        CHECK_EQ(req10->participants.size(), std::size_t{1});
        CHECK_EQ(req10->participants[0], std::size_t{0}); // Body only, not Door

        engine.sample(0, make_snap(at(10ms), 0, 11)); // Body fails at 10ms
        if (race_unsettled_at_10ms)
        {
            engine.sample(1, make_snap(at(10ms), 55, 11));       // Unsettled Door@10ms
            engine.extra_sample(0, make_snap(at(10ms), 99, 11)); // Extra Aux@10ms
        }
        CHECK(engine.tick_after_settle(at(10ms)));
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[1].status == StepStatus::NotRun);
        CHECK_EQ(port.writes, std::size_t{0});
        return rec;
    };

    const TimelineRecord rec_a = run_once(/*race_unsettled_at_10ms=*/false);
    const TimelineRecord rec_b = run_once(/*race_unsettled_at_10ms=*/true);

    const auto find_sampled = [](const TimelineRecord& rec, std::size_t var_idx) -> const TimelineRecord::Series& {
        for (const auto& ser : rec.series())
        {
            if (ser.sampled && ser.variable == var_idx)
            {
                return ser;
            }
        }
        throw std::runtime_error("missing sampled series");
    };

    // Scenario::variables: 0 = Body.level, 1 = Door.level; extra_variables: 2 = Aux.level
    const auto& body_a = find_sampled(rec_a, 0);
    const auto& body_b = find_sampled(rec_b, 0);
    const auto& door_a = find_sampled(rec_a, 1);
    const auto& door_b = find_sampled(rec_b, 1);
    const auto& aux_a = find_sampled(rec_a, 2);
    const auto& aux_b = find_sampled(rec_b, 2);

    CHECK(body_a.last_sample == std::optional<SimTime>(at(10ms)));
    CHECK(body_b.last_sample == std::optional<SimTime>(at(10ms)));
    CHECK_EQ(body_a.sample_count, std::uint64_t{11});
    CHECK_EQ(body_b.sample_count, std::uint64_t{11});

    CHECK(door_a.last_sample == std::optional<SimTime>(at(9ms)));
    CHECK(door_b.last_sample == std::optional<SimTime>(at(9ms)));
    CHECK_EQ(door_a.sample_count, std::uint64_t{10});
    CHECK_EQ(door_b.sample_count, std::uint64_t{10});

    CHECK(aux_a.last_sample == std::optional<SimTime>(at(9ms)));
    CHECK(aux_b.last_sample == std::optional<SimTime>(at(9ms)));
    CHECK_EQ(aux_a.sample_count, std::uint64_t{10});
    CHECK_EQ(aux_b.sample_count, std::uint64_t{10});
}

TEST_CASE(scenario_close_record_preserves_settled_unconsumed_left_and_avail_while_excluding_unsettled)
{
    // When Body is settled at 10ms (both a write ticket due at 10ms and a condition at 10ms) and
    // judge(10ms, inclusive=true) fails on the refused write BEFORE observe(10ms) runs, Body@10ms
    // lands in left_ and avail_left_ alongside unsettled Door@10ms (left_/avail_left_/disconnect_left_)
    // and extra Aux@10ms (extra_left_). close_record() must preserve Body@10ms (sample + availability)
    // while excluding unsettled Door@10ms (sample + availability + disconnect) and extra Aux@10ms.
    auto avail_vars = model_variables();
    avail_vars[0].reports_availability = true;
    avail_vars[0].availability = control::Availability::Inactive;
    const ScenarioCatalog cat{
        CatalogParticipant{"Body", "", 1ms, avail_vars},
        CatalogParticipant{"Door", "", 1ms, avail_vars},
    };
    const Scenario s = read(kHead + R"(
  - at_ms: 10
    set:
      Body.level: 42
  - after_ms: 0
    expect:
      Body.level: { availability: active, eq: 7 }
  - at_ms: 11
    set:
      Body.level: 80
  - at_ms: 50
    expect:
      Door.level: { availability: active, eq: 0 }
)",
                            cat);

    const std::vector<RecordedVariable> extra_vars{
        RecordedVariable{"Aux", "level", "Aux.level", control::ValueType::Integer, {}, 1ms},
    };
    TimelineRecord rec(s, {}, extra_vars);

    struct RefusingPort final : ScenarioPort
    {
        std::uint64_t next_ticket = 1;
        bool refuse_ticket_1 = false;
        std::size_t write_calls = 0;
        std::map<std::uint64_t, std::pair<SimTime, std::vector<control::PeerWrite>>> saved{};

        std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at_time) override
        {
            ++write_calls;
            const std::uint64_t ticket = next_ticket++;
            saved[ticket] = {at_time, std::move(writes)};
            return ticket;
        }

        void settle() override {}

        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            control::OperationResult op;
            op.seq = ticket;
            if (const auto it = saved.find(ticket); it != saved.end())
            {
                op.request.at = it->second.first;
                op.request.writes = it->second.second;
            }
            control::TargetResult tr;
            tr.peer = "Body";
            if (ticket == 1 && refuse_ticket_1)
            {
                tr.status = control::TargetStatus::Invalid;
                tr.reason = "rejected at 10ms";
            }
            else
            {
                tr.status = control::TargetStatus::Sent;
            }
            op.targets.push_back(std::move(tr));
            return op;
        }

        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    } port;

    ScenarioEngine engine(s, 1ms, port, {}, &rec);
    EnginePeer body_peer;
    body_peer.connected = true;
    body_peer.schema = avail_vars;
    body_peer.first_step = at(0ms);
    EnginePeer door_peer = body_peer;
    engine.begin({body_peer, door_peer});

    EnginePeer aux_peer;
    aux_peer.connected = true;
    aux_peer.schema = model_variables();
    aux_peer.first_step = at(0ms);
    engine.begin_extra({aux_peer});

    const auto make_snap = [](SimTime t, std::int64_t lvl, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values = {control::Value{lvl},           control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                        control::Value{false},         control::Value{0.0},             control::Value{std::int64_t{0}},
                        control::Value{std::int64_t{0}}, control::Value{false},         control::Value{0.0}};
        return snap;
    };
    const auto make_avail = [](SimTime t, control::Availability st, std::uint64_t ver) {
        auto a = std::make_shared<control::AvailabilitySnapshot>();
        a->time = t;
        a->version = ver;
        a->states.assign(9, st);
        a->since.assign(9, t);
        return a;
    };

    for (std::int64_t ms = 0; ms < 10; ++ms)
    {
        const auto t = SimTime{} + std::chrono::milliseconds(ms);
        const auto seq = static_cast<std::uint64_t>(ms + 1);
        engine.sample(0, make_snap(t, 0, seq));
        engine.sample(1, make_snap(t, 0, seq));
        engine.extra_sample(0, make_snap(t, 0, seq));
        if (ms == 0)
        {
            engine.availability(0, make_avail(t, control::Availability::Inactive, 1));
            engine.availability(1, make_avail(t, control::Availability::Inactive, 1));
        }
        const auto req = engine.tick_begin(t);
        CHECK(!req.has_value());
        CHECK(!engine.over());
    }

    // Step 0 write (at 10ms) was sent at p = 9ms; now at p = 10ms both Body (Step 1) and ticket 1
    // (Step 0) must be settled before Step 2's 11ms write.
    CHECK_EQ(port.write_calls, std::size_t{1});
    const auto req10 = engine.tick_begin(at(10ms));
    CHECK(req10.has_value());
    CHECK_EQ(req10->participants.size(), std::size_t{1});
    CHECK_EQ(req10->participants[0], std::size_t{0});
    CHECK_EQ(req10->write_tickets.size(), std::size_t{1});
    CHECK_EQ(req10->write_tickets[0], std::uint64_t{1});

    // Ticket 1 fails in judge(10ms, inclusive=true) BEFORE observe(10ms) consumes Body@10ms.
    port.refuse_ticket_1 = true;
    engine.sample(0, make_snap(at(10ms), 7, 11));
    engine.availability(0, make_avail(at(10ms), control::Availability::Active, 2));
    // Unsettled Door and extra Aux also race in at 10ms.
    engine.sample(1, make_snap(at(10ms), 77, 11));
    engine.availability(1, make_avail(at(10ms), control::Availability::Active, 2));
    engine.peer_disconnected(1, at(10ms));
    engine.extra_sample(0, make_snap(at(10ms), 88, 11));

    CHECK(engine.tick_after_settle(at(10ms)));
    CHECK(engine.run().status == ScenarioStatus::Failed);
    CHECK(engine.run().steps[0].status == StepStatus::Failed);
    CHECK(engine.run().steps[0].code == "scenario-write");
    CHECK(engine.run().steps[2].status == StepStatus::NotRun);
    CHECK(!engine.run().steps[2].issued);
    CHECK_EQ(port.write_calls, std::size_t{1});

    const auto find_sampled = [](const TimelineRecord& r, std::size_t var_idx) -> const TimelineRecord::Series& {
        for (const auto& ser : r.series())
        {
            if (ser.sampled && ser.variable == var_idx)
            {
                return ser;
            }
        }
        throw std::runtime_error("missing sampled series");
    };

    const auto& body_ser = find_sampled(rec, 0);
    const auto& door_ser = find_sampled(rec, 1);
    const auto& aux_ser = find_sampled(rec, 2);

    // Settled Body@10ms unconsumed sample AND availability transition MUST be preserved by close_record().
    CHECK(body_ser.last_sample == std::optional<SimTime>(at(10ms)));
    CHECK_EQ(body_ser.sample_count, std::uint64_t{11});
    CHECK_EQ(body_ser.availability.size(), std::size_t{2});
    CHECK(body_ser.availability[1].at == at(10ms));
    CHECK(body_ser.availability[1].state == std::optional<control::Availability>(control::Availability::Active));

    // Unsettled Door@10ms sample, availability, and disconnect MUST be excluded.
    CHECK(door_ser.last_sample == std::optional<SimTime>(at(9ms)));
    CHECK_EQ(door_ser.sample_count, std::uint64_t{10});
    CHECK_EQ(door_ser.availability.size(), std::size_t{1});
    CHECK(door_ser.availability[0].at == at(0ms));
    CHECK(door_ser.availability[0].state == std::optional<control::Availability>(control::Availability::Inactive));

    // Extra Aux@10ms sample MUST be excluded.
    CHECK(aux_ser.last_sample == std::optional<SimTime>(at(9ms)));
    CHECK_EQ(aux_ser.sample_count, std::uint64_t{10});
}

TEST_CASE(scenario_tick_begin_disallow_can_settle_keeps_can_strictly_before_p)
{
    // When callers pass allow_can_settle = false (live SIL Kit RunScenario), tick_begin(p, false)
    // must never request req.can or close a CanWatch at t == p even when another participant
    // settles at p for a variable check.
    constexpr const char* kRawCodecYaml = R"(
vehicle_sil_codec: 1
messages:
  - name: RawStd11
    can_id: 0x123
    extended: false
    length: 8
    signals:
      - name: Counter
        start_bit: 0
        length: 8
        indicators: none
)";
    const ScenarioCatalog cat{CatalogParticipant{"Body", "", 1ms, model_variables()}};
    ScenarioContext ctx;
    ctx.can_networks = {"CAN1"};
    ctx.read_codec = [&](const std::string& path, std::string&) -> std::optional<std::string> {
        if (path == "raw.yaml")
        {
            return std::string(kRawCodecYaml);
        }
        return std::nullopt;
    };

    const std::string yaml = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: raw.yaml
inputs:
  Body.level:
    dither: { triangle: { amplitude: 2, period_ms: 8 } }
steps:
  - at_ms: 0
    set:
      Body.level: 10
  - at_ms: 0
    within_ms: 10
    expect_can:
      network: CAN1
      raw:
        message: RawStd11
      match: any
      expect:
        Counter: 7
)";
    const ScenarioRead read_res = read_scenario(yaml, cat, ctx);
    if (!read_res.findings.empty())
    {
        throw std::runtime_error("unexpected findings:\n" + config::test::lines(read_res.findings));
    }
    CHECK(read_res.scenario.has_value());

    struct StubPort final : ScenarioPort
    {
        std::uint64_t next_ticket = 1;
        std::size_t writes = 0;
        std::map<std::uint64_t, std::pair<SimTime, std::vector<control::PeerWrite>>> saved{};
        std::uint64_t write(std::vector<control::PeerWrite> writes_in, SimTime at_time) override
        {
            ++writes;
            const std::uint64_t ticket = next_ticket++;
            saved[ticket] = {at_time, std::move(writes_in)};
            return ticket;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            control::OperationResult op;
            op.seq = ticket;
            if (const auto it = saved.find(ticket); it != saved.end())
            {
                op.request.at = it->second.first;
                op.request.writes = it->second.second;
                op.targets.push_back(control::TargetResult{"Body", control::TargetStatus::Applied, it->second.first,
                                                           false, "",
                                                           static_cast<std::uint32_t>(it->second.second.size())});
            }
            return op;
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    } port;

    ScenarioEngine engine(*read_res.scenario, 1ms, port);
    EnginePeer body_peer;
    body_peer.connected = true;
    body_peer.schema = model_variables();
    body_peer.first_step = at(0ms);
    engine.begin({body_peer});

    const auto make_snap = [](SimTime t, std::int64_t lvl, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values = {control::Value{lvl},           control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                        control::Value{false},         control::Value{0.0},             control::Value{std::int64_t{0}},
                        control::Value{std::int64_t{0}}, control::Value{false},         control::Value{0.0}};
        return snap;
    };

    for (std::int64_t ms = 0; ms < 10; ++ms)
    {
        const auto t = SimTime{} + std::chrono::milliseconds(ms);
        engine.sample(0, make_snap(t, 1, static_cast<std::uint64_t>(ms + 1)));
        const auto req = engine.tick_begin(t, /*allow_can_settle=*/false);
        if (req.has_value())
        {
            CHECK(!req->can);
            CHECK(!engine.tick_after_settle(t));
        }
        CHECK(!engine.over());
    }

    // At p = 10ms: the 10ms dither write ticket must settle before the 11ms dither write,
    // while req.can MUST stay false and CanWatch (until=10ms) must NOT close at t == 10ms.
    const auto req10 = engine.tick_begin(at(10ms), /*allow_can_settle=*/false);
    CHECK(req10.has_value());
    CHECK(!req10->write_tickets.empty());
    CHECK(!req10->can);

    // Settle the 10ms write ticket WITHOUT the 10ms CAN frame yet: CanWatch (until=10ms) stays open!
    engine.sample(0, make_snap(at(10ms), 1, 11));
    CHECK(!engine.tick_after_settle(at(10ms)));
    CHECK(!engine.over());

    // Now the 10ms CAN frame arrives before controller step 11ms -> observed cleanly at p = 11ms!
    CanObservation obs;
    obs.network = "CAN1";
    obs.kind = can_codec::MatchKind::Raw;
    obs.started_at = at(10ms);
    obs.at = at(10ms);
    obs.observable_at = at(10ms);
    obs.can_id = 0x123u;
    obs.payload = {7u, 0u, 0u, 0u, 0u, 0u, 0u, 0u};
    engine.can_observation(std::move(obs));
    engine.sample(0, make_snap(at(11ms), 1, 12));

    const auto req11 = engine.tick_begin(at(11ms), /*allow_can_settle=*/false);
    if (req11.has_value())
    {
        CHECK(!req11->can);
        (void)engine.tick_after_settle(at(11ms));
    }
    CHECK(engine.over());
    CHECK(engine.run().status == ScenarioStatus::Passed);
}

TEST_CASE(scenario_lookahead_every_step_missing_sample_and_restart_gap_suppress_11ms_write)
{
    // Combined every_step completeness + two-phase lookahead suppression:
    // - Missing 10ms sample -> Incomplete (scenario-missing-sample) at 10ms, suppresses 11ms write.
    // - Pre-disconnect missing 5ms sample followed by clean seq=1 restart at 10ms (matching value 1)
    //   -> Incomplete (scenario-missing-sample) at 10ms, suppresses 11ms write.
    // - Normal observed anomaly at 10ms -> Failed (scenario-failed) at 10ms, suppresses 11ms write.
    // - Clean passing control -> Passed, 11ms write IS issued.
    const ScenarioCatalog cat{CatalogParticipant{"Body", "", 1ms, model_variables()}};
    const Scenario s = read(
        "vehicle_sil_scenario: 2\n"
        "inputs:\n"
        "  Body.level:\n"
        "    dither: { triangle: { amplitude: 2, period_ms: 8 } }\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set:\n"
        "      Body.level: 10\n"
        "  - at_ms: 0\n"
        "    within_ms: 10\n"
        "    expect:\n"
        "      Body.level: 1\n"
        "  - after_ms: 1\n"
        "    set:\n"
        "      Body.level: 80\n",
        cat);

    const auto make_snap = [](SimTime t, std::int64_t lvl, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values = {control::Value{lvl},           control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                        control::Value{false},         control::Value{0.0},             control::Value{std::int64_t{0}},
                        control::Value{std::int64_t{0}}, control::Value{false},         control::Value{0.0}};
        return snap;
    };

    enum class Mode
    {
        Missing10ms,
        PreDisconnectGapThenRestartMatch,
        ObservedAnomaly,
        PassingControl,
    };

    for (const Mode mode :
         {Mode::Missing10ms, Mode::PreDisconnectGapThenRestartMatch, Mode::ObservedAnomaly, Mode::PassingControl})
    {
        struct CountingPort final : ScenarioPort
        {
            std::uint64_t next_ticket = 1;
            std::vector<SimTime> write_times{};
            std::map<std::uint64_t, std::pair<SimTime, std::vector<control::PeerWrite>>> saved{};
            std::uint64_t write(std::vector<control::PeerWrite> writes_in, SimTime at_time) override
            {
                write_times.push_back(at_time);
                const std::uint64_t ticket = next_ticket++;
                saved[ticket] = {at_time, std::move(writes_in)};
                return ticket;
            }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t ticket) override
            {
                control::OperationResult op;
                op.seq = ticket;
                if (const auto it = saved.find(ticket); it != saved.end())
                {
                    op.request.at = it->second.first;
                    op.request.writes = it->second.second;
                    op.targets.push_back(control::TargetResult{"Body", control::TargetStatus::Applied, it->second.first,
                                                               false, "",
                                                               static_cast<std::uint32_t>(it->second.second.size())});
                }
                return op;
            }
            std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
        } port;

        ScenarioEngine engine(s, 1ms, port);
        EnginePeer peer;
        peer.connected = true;
        peer.schema = model_variables();
        peer.first_step = at(0ms);
        engine.begin({peer});

        for (std::int64_t ms = 0; ms < 10; ++ms)
        {
            const auto t = SimTime{} + std::chrono::milliseconds(ms);
            if (mode == Mode::PreDisconnectGapThenRestartMatch)
            {
                if (ms < 5)
                {
                    engine.sample(0, make_snap(t, 0, static_cast<std::uint64_t>(ms + 1)));
                }
                else if (ms == 6)
                {
                    // 5ms (seq 6) dropped; 6ms arrives with seq 7.
                    engine.sample(0, make_snap(t, 0, 7));
                }
                else if (ms == 7)
                {
                    engine.peer_disconnected(0, t);
                }
            }
            else
            {
                engine.sample(0, make_snap(t, 0, static_cast<std::uint64_t>(ms + 1)));
            }
            const auto req = engine.tick_begin(t);
            if (req.has_value())
            {
                CHECK(!engine.tick_after_settle(t));
            }
            CHECK(!engine.over());
        }

        const auto req10 = engine.tick_begin(at(10ms));
        CHECK(req10.has_value());
        CHECK_EQ(req10->participants.size(), std::size_t{1});
        CHECK_EQ(req10->participants[0], std::size_t{0});

        if (mode == Mode::PreDisconnectGapThenRestartMatch)
        {
            engine.sample(0, make_snap(at(10ms), 1, 1)); // Clean restart matching value 1
        }
        else if (mode == Mode::ObservedAnomaly)
        {
            engine.sample(0, make_snap(at(10ms), 0, 11)); // All samples present, never matched 1
        }
        else if (mode == Mode::PassingControl)
        {
            engine.sample(0, make_snap(at(10ms), 1, 11)); // All samples present, matches 1 at 10ms
        }
        // Mode::Missing10ms intentionally omits Body@10ms.

        const bool over_at_10 = engine.tick_after_settle(at(10ms));
        const bool wrote_11ms =
            std::any_of(port.write_times.begin(), port.write_times.end(), [](SimTime t) { return t >= at(11ms); });
        if (mode == Mode::PassingControl)
        {
            CHECK(!over_at_10);
            CHECK(wrote_11ms);
            for (std::int64_t ms = 11; ms <= 15 && !engine.over(); ++ms)
            {
                const auto t = SimTime{} + std::chrono::milliseconds(ms);
                engine.sample(0, make_snap(t, 80, static_cast<std::uint64_t>(ms + 1)));
                if (const auto req = engine.tick_begin(t); req.has_value())
                {
                    (void)engine.tick_after_settle(t);
                }
            }
            CHECK(engine.over());
            CHECK(engine.run().status == ScenarioStatus::Passed);
            CHECK(engine.run().steps[1].status == StepStatus::Passed);
            CHECK(engine.run().steps[1].end == std::optional<SimTime>(at(12ms)));
            CHECK(engine.run().steps[2].status == StepStatus::Passed);
            CHECK(engine.run().steps[2].at == std::optional<SimTime>(at(13ms)));
        }
        else if (mode == Mode::ObservedAnomaly)
        {
            CHECK(over_at_10);
            CHECK(engine.run().status == ScenarioStatus::Failed);
            CHECK(engine.run().steps[1].status == StepStatus::Failed);
            CHECK(engine.run().steps[2].status == StepStatus::NotRun);
            CHECK(!engine.run().steps[2].issued);
            CHECK(!wrote_11ms);
        }
        else
        {
            CHECK(over_at_10);
            CHECK(engine.run().status == ScenarioStatus::Incomplete);
            CHECK(engine.run().steps[1].status == StepStatus::Unfinished);
            CHECK(engine.run().steps[1].code == "scenario-missing-sample");
            CHECK(engine.run().steps[2].status == StepStatus::NotRun);
            CHECK(!engine.run().steps[2].issued);
            CHECK(!wrote_11ms);
        }
    }
}

TEST_CASE(scenario_lookahead_wait_step_end_ms_invariant_with_or_without_unrelated_dither)
{
    // Wait-step end_ms must follow docs/scenario.md ("P + time step, where P is the first
    // controller step strictly after t") invariantly whether or not an unrelated Door dither
    // triggers settling at p == t.
    const auto run_variant = [](bool with_door_dither) {
        std::string yaml = "vehicle_sil_scenario: 2\n";
        if (with_door_dither)
        {
            yaml += "inputs:\n  Door.level:\n    dither: { triangle: { amplitude: 2, period_ms: 8 } }\n";
        }
        yaml +=
            "steps:\n"
            "  - at_ms: 0\n"
            "    set:\n"
            "      Door.level: 10\n"
            "  - at_ms: 0\n"
            "    within_ms: 10\n"
            "    expect:\n"
            "      Body.level: 1\n"
            "  - after_ms: 0\n"
            "    set:\n"
            "      Body.level: 80\n";
        const Scenario s = read(yaml, catalog(1ms, 1ms));
        World world;
        world.tick = 1ms;
        world.ecus[0].step = 1ms;
        world.ecus[0].sample_period = 1ms;
        world.ecus[0].own_level = std::make_pair(at(10ms), std::int64_t{1});
        world.ecus[1].step = 1ms;
        world.ecus[1].sample_period = 1ms;
        world.policy = [](std::size_t, SimTime) { return 2; };
        world.settle_before_write = true;
        return world.run(s, 30ms);
    };

    const ScenarioRun without_dither = run_variant(false);
    const ScenarioRun with_dither = run_variant(true);

    CHECK(without_dither.status == ScenarioStatus::Passed);
    CHECK(with_dither.status == ScenarioStatus::Passed);
    CHECK(without_dither.steps[1].at == std::optional<SimTime>(at(10ms)));
    CHECK(with_dither.steps[1].at == std::optional<SimTime>(at(10ms)));
    CHECK(without_dither.steps[1].end == std::optional<SimTime>(at(12ms)));
    CHECK(with_dither.steps[1].end == std::optional<SimTime>(at(12ms)));
    CHECK(without_dither.steps[2].at == std::optional<SimTime>(at(12ms)));
    CHECK(with_dither.steps[2].at == std::optional<SimTime>(at(12ms)));
}

TEST_CASE(scenario_tick_after_settle_omitted_participant_stays_strictly_before_p)
{
    // When a caller passes a non-null settled_participants list to tick_after_settle() that omits
    // a requested participant (no step-p completion barrier at p), the engine must keep that
    // participant's observation strictly < p and must not re-request it on the same tick.
    const ScenarioCatalog cat{CatalogParticipant{"Body", "", 1ms, model_variables()}};
    const Scenario s = read(
        "vehicle_sil_scenario: 2\n"
        "samples: as_sent\n"
        "steps:\n"
        "  - at_ms: 5\n"
        "    expect:\n"
        "      Body.level: 1\n"
        "  - after_ms: 1\n"
        "    set:\n"
        "      Body.level: 80\n",
        cat);

    struct CountingPort final : ScenarioPort
    {
        std::uint64_t next_ticket = 1;
        std::map<std::uint64_t, std::pair<SimTime, std::vector<control::PeerWrite>>> saved{};
        std::uint64_t write(std::vector<control::PeerWrite> writes_in, SimTime at_time) override
        {
            const std::uint64_t ticket = next_ticket++;
            saved[ticket] = {at_time, std::move(writes_in)};
            return ticket;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            control::OperationResult op;
            op.seq = ticket;
            if (const auto it = saved.find(ticket); it != saved.end())
            {
                op.request.at = it->second.first;
                op.request.writes = it->second.second;
                op.targets.push_back(control::TargetResult{"Body", control::TargetStatus::Applied, it->second.first,
                                                           false, "",
                                                           static_cast<std::uint32_t>(it->second.second.size())});
            }
            return op;
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    } port;

    ScenarioEngine engine(s, 1ms, port);
    EnginePeer peer;
    peer.connected = true;
    peer.schema = model_variables();
    peer.first_step = at(0ms);
    engine.begin({peer});

    const auto make_snap = [](SimTime t, std::int64_t lvl, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values = {control::Value{lvl},           control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                        control::Value{false},         control::Value{0.0},             control::Value{std::int64_t{0}},
                        control::Value{std::int64_t{0}}, control::Value{false},         control::Value{0.0}};
        return snap;
    };

    engine.sample(0, make_snap(at(0ms), 0, 1));
    for (std::int64_t ms = 0; ms < 5; ++ms)
    {
        CHECK(!engine.tick_begin(SimTime{} + std::chrono::milliseconds(ms)).has_value());
    }

    const auto req5 = engine.tick_begin(at(5ms));
    CHECK(req5.has_value());
    CHECK_EQ(req5->participants.size(), std::size_t{1});
    CHECK_EQ(req5->participants[0], std::size_t{0});

    // Report Body as unsettleable at 5ms (empty settled_participants vector).
    const std::vector<std::size_t> none_settled{};
    ScenarioEngine::SettleRequest next_req;
    CHECK(!engine.tick_after_settle(at(5ms), &next_req, &none_settled));
    CHECK(!next_req.needed());
    CHECK(!engine.over()); // Must NOT fail prematurely against stale Body.level == 0!

    // Body's 5ms sample arrives before p = 6ms -> observed cleanly at p = 6ms!
    engine.sample(0, make_snap(at(5ms), 1, 2));
    for (std::int64_t ms = 6; ms <= 8 && !engine.over(); ++ms)
    {
        const auto t = SimTime{} + std::chrono::milliseconds(ms);
        if (const auto req = engine.tick_begin(t); req.has_value())
        {
            (void)engine.tick_after_settle(t);
        }
    }
    CHECK(engine.over());
    CHECK(engine.run().status == ScenarioStatus::Passed);
    CHECK(engine.run().steps[0].status == StepStatus::Passed);
    CHECK(engine.run().steps[1].status == StepStatus::Passed);
}

TEST_CASE(scenario_mixed_settleable_and_unsettleable_watch_does_not_drop_settled_sample_at_p)
{
    // When an active multi-peer watch at p references both a settleable peer (Body) and an
    // unsettleable peer (Door, e.g. AsSent with sample_period > step and no event at p),
    // observe(p, false, true) must NOT consume Body@p while skipping watch evaluation:
    // (A) hold_for_ms: 5 with Body glitch 0 -> 99 at 5ms must FAIL at 5ms (no silent false Passed).
    // (B) within_ms: 5 with Body matching 1 at 5ms must PASS at 5ms (no false Timeout).
    auto avail_vars = model_variables();
    avail_vars[0].reports_availability = true;
    avail_vars[0].availability = control::Availability::Active;
    const ScenarioCatalog cat{
        CatalogParticipant{"Body", "", 1ms, avail_vars},
        CatalogParticipant{"Door", "", 1ms, avail_vars},
    };

    const auto make_snap = [](SimTime t, std::int64_t lvl, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values = {control::Value{lvl},           control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                        control::Value{false},         control::Value{0.0},             control::Value{std::int64_t{0}},
                        control::Value{std::int64_t{0}}, control::Value{false},         control::Value{0.0}};
        return snap;
    };
    const auto make_avail = [](SimTime t, control::Availability st, std::uint64_t ver) {
        auto a = std::make_shared<control::AvailabilitySnapshot>();
        a->time = t;
        a->version = ver;
        a->states.assign(9, st);
        a->since.assign(9, t);
        return a;
    };

    struct SimplePort final : ScenarioPort
    {
        std::uint64_t next_ticket = 1;
        std::map<std::uint64_t, std::pair<SimTime, std::vector<control::PeerWrite>>> saved{};
        std::uint64_t write(std::vector<control::PeerWrite> writes_in, SimTime at_time) override
        {
            const std::uint64_t ticket = next_ticket++;
            saved[ticket] = {at_time, std::move(writes_in)};
            return ticket;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            control::OperationResult op;
            op.seq = ticket;
            if (const auto it = saved.find(ticket); it != saved.end())
            {
                op.request.at = it->second.first;
                op.request.writes = it->second.second;
                op.targets.push_back(control::TargetResult{"Body", control::TargetStatus::Applied, it->second.first,
                                                           false, "",
                                                           static_cast<std::uint32_t>(it->second.second.size())});
            }
            return op;
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    };

    // Subcase A: hold_for_ms: 5 with Body.level glitching 0 -> 99 at 5ms (Door has no event at 5ms).
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "samples: as_sent\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    hold_for_ms: 5\n"
            "    expect:\n"
            "      Body.level: 0\n"
            "      Door.level: { availability: active }\n"
            "  - after_ms: 1\n"
            "    set:\n"
            "      Body.level: 80\n",
            cat);

        SimplePort port;
        ScenarioEngine engine(s, 1ms, port);
        EnginePeer peer;
        peer.connected = true;
        peer.schema = avail_vars;
        peer.first_step = at(0ms);
        engine.begin({peer, peer});

        engine.availability(1, make_avail(at(0ms), control::Availability::Active, 1));
        engine.sample(1, make_snap(at(0ms), 0, 1));
        for (std::int64_t ms = 0; ms < 5; ++ms)
        {
            const auto t = SimTime{} + std::chrono::milliseconds(ms);
            engine.sample(0, make_snap(t, 0, static_cast<std::uint64_t>(ms + 1)));
            CHECK(!engine.tick_begin(t).has_value());
            CHECK(!engine.over());
        }

        // At p = 5ms: Body is settled (glitch 99!), Door is unsettleable (omitted from settled_only_body).
        const auto req5 = engine.tick_begin(at(5ms));
        CHECK(req5.has_value());
        engine.sample(0, make_snap(at(5ms), 99, 6));
        const std::vector<std::size_t> settled_only_body{0};
        ScenarioEngine::SettleRequest next_req;
        CHECK(!engine.tick_after_settle(at(5ms), &next_req, &settled_only_body));
        CHECK(!next_req.needed());

        // At p = 6ms: Body@5ms (99) MUST still be observed and fail Step 0 at 5ms (no silent false Passed!).
        engine.sample(0, make_snap(at(6ms), 0, 7));
        CHECK(!engine.tick_begin(at(6ms)).has_value());
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].status == StepStatus::Failed);
        CHECK(engine.run().steps[0].at == std::optional<SimTime>(at(5ms)));
    }

    // Subcase B: within_ms: 5 with Body.level matching 1 at 5ms (Door has no event at 5ms).
    {
        const Scenario s = read(
            "vehicle_sil_scenario: 2\n"
            "samples: as_sent\n"
            "inputs:\n"
            "  Body.level:\n"
            "    dither: { triangle: { amplitude: 2, period_ms: 8 } }\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set:\n"
            "      Body.level: 10\n"
            "  - at_ms: 0\n"
            "    within_ms: 5\n"
            "    expect:\n"
            "      Body.level: 1\n"
            "      Door.level: { availability: active }\n"
            "  - after_ms: 0\n"
            "    set:\n"
            "      Body.level: 80\n",
            cat);

        SimplePort port;
        ScenarioEngine engine(s, 1ms, port);
        EnginePeer peer;
        peer.connected = true;
        peer.schema = avail_vars;
        peer.first_step = at(0ms);
        engine.begin({peer, peer});

        engine.availability(1, make_avail(at(0ms), control::Availability::Active, 1));
        engine.sample(1, make_snap(at(0ms), 0, 1));
        for (std::int64_t ms = 0; ms < 5; ++ms)
        {
            const auto t = SimTime{} + std::chrono::milliseconds(ms);
            engine.sample(0, make_snap(t, 0, static_cast<std::uint64_t>(ms + 1)));
            if (const auto req = engine.tick_begin(t); req.has_value())
            {
                const std::vector<std::size_t> settled_only_body{0};
                CHECK(!engine.tick_after_settle(t, nullptr, &settled_only_body));
            }
            CHECK(!engine.over());
        }

        // At p = 5ms: Body is settled (matches 1!), Door is unsettleable.
        const auto req5 = engine.tick_begin(at(5ms));
        CHECK(req5.has_value());
        engine.sample(0, make_snap(at(5ms), 1, 6));
        const std::vector<std::size_t> settled_only_body{0};
        ScenarioEngine::SettleRequest next_req;
        CHECK(!engine.tick_after_settle(at(5ms), &next_req, &settled_only_body));
        CHECK(!next_req.needed());

        // At p = 6ms..8ms: Body@5ms (1) MUST still be observed and PASS Step 1 at 5ms (no false Timeout!).
        for (std::int64_t ms = 6; ms <= 9 && !engine.over(); ++ms)
        {
            const auto t = SimTime{} + std::chrono::milliseconds(ms);
            engine.sample(0, make_snap(t, 0, static_cast<std::uint64_t>(ms + 1)));
            if (const auto req = engine.tick_begin(t); req.has_value())
            {
                const std::vector<std::size_t> settled_only_body{0};
                (void)engine.tick_after_settle(t, nullptr, &settled_only_body);
            }
        }
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[1].status == StepStatus::Passed);
        CHECK(engine.run().steps[1].at == std::optional<SimTime>(at(5ms)));
        CHECK(engine.run().steps[1].end == std::optional<SimTime>(at(7ms)));
    }
}

TEST_CASE(scenario_overlapping_mid_window_watch_settles_connected_peers_to_preserve_stop_on_failure)
{
    // When a failing due watch on Body at p = 5ms overlaps a mid-window within_ms watch
    // referencing {Body, Door} while all peers are settleable (samples: every_step),
    // collect_settle_request(5ms) must request BOTH Body and Door so stop-on-failure holds at 5ms
    // and suppresses the 6ms dither write on EcuC (zero leaked post-failure writes).
    const ScenarioCatalog cat{
        CatalogParticipant{"EcuC", "", 1ms, model_variables()},
        CatalogParticipant{"Body", "", 1ms, model_variables()},
        CatalogParticipant{"Door", "", 1ms, model_variables()},
    };
    const Scenario s = read(
        "vehicle_sil_scenario: 2\n"
        "inputs:\n"
        "  EcuC.level:\n"
        "    dither: { triangle: { amplitude: 2, period_ms: 8 } }\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set:\n"
        "      EcuC.level: 10\n"
        "  - at_ms: 0\n"
        "    hold_for_ms: 5\n"
        "    expect:\n"
        "      Body.level: 0\n"
        "  - at_ms: 5\n"
        "    within_ms: 10\n"
        "    expect:\n"
        "      Body.level: 1\n"
        "      Door.level: 1\n",
        cat);

    struct CountingPort final : ScenarioPort
    {
        std::uint64_t next_ticket = 1;
        std::vector<SimTime> write_times{};
        std::map<std::uint64_t, std::pair<SimTime, std::vector<control::PeerWrite>>> saved{};
        std::uint64_t write(std::vector<control::PeerWrite> writes_in, SimTime at_time) override
        {
            write_times.push_back(at_time);
            const std::uint64_t ticket = next_ticket++;
            saved[ticket] = {at_time, std::move(writes_in)};
            return ticket;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            control::OperationResult op;
            op.seq = ticket;
            if (const auto it = saved.find(ticket); it != saved.end())
            {
                op.request.at = it->second.first;
                op.request.writes = it->second.second;
                op.targets.push_back(control::TargetResult{"EcuC", control::TargetStatus::Applied, it->second.first,
                                                           false, "",
                                                           static_cast<std::uint32_t>(it->second.second.size())});
            }
            return op;
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    } port;

    const auto make_snap = [](SimTime t, std::int64_t lvl, std::uint64_t seq) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = t;
        snap->sequence = seq;
        snap->values = {control::Value{lvl},           control::Value{std::int64_t{0}}, control::Value{std::int64_t{0}},
                        control::Value{false},         control::Value{0.0},             control::Value{std::int64_t{0}},
                        control::Value{std::int64_t{0}}, control::Value{false},         control::Value{0.0}};
        return snap;
    };

    ScenarioEngine engine(s, 1ms, port);
    EnginePeer peer;
    peer.connected = true;
    peer.schema = model_variables();
    peer.first_step = at(0ms);
    engine.begin({peer, peer, peer});

    const auto idx_of = [&](std::string_view name) -> std::size_t {
        for (std::size_t i = 0; i < s.participants.size(); ++i)
        {
            if (s.participants[i].name == name)
            {
                return i;
            }
        }
        throw std::runtime_error("missing participant");
    };
    const std::size_t i_ecuc = idx_of("EcuC");
    const std::size_t i_body = idx_of("Body");
    const std::size_t i_door = idx_of("Door");

    for (std::int64_t ms = 0; ms < 5; ++ms)
    {
        const auto t = SimTime{} + std::chrono::milliseconds(ms);
        const auto seq = static_cast<std::uint64_t>(ms + 1);
        engine.sample(i_ecuc, make_snap(t, 10, seq));
        engine.sample(i_body, make_snap(t, 0, seq));
        engine.sample(i_door, make_snap(t, 0, seq));
        if (const auto req = engine.tick_begin(t); req.has_value())
        {
            CHECK(!engine.tick_after_settle(t));
        }
        CHECK(!engine.over());
    }

    // At p = 5ms: req must include BOTH Body and Door (connected via active within_ms watch).
    const auto req5 = engine.tick_begin(at(5ms));
    CHECK(req5.has_value());
    CHECK(std::find(req5->participants.begin(), req5->participants.end(), i_body) != req5->participants.end());
    CHECK(std::find(req5->participants.begin(), req5->participants.end(), i_door) != req5->participants.end());

    // Body glitches to 99 at 5ms; both Body and Door settle -> fails at 5ms with ZERO 6ms write!
    engine.sample(i_body, make_snap(at(5ms), 99, 6));
    engine.sample(i_door, make_snap(at(5ms), 0, 6));
    CHECK(engine.tick_after_settle(at(5ms)));
    CHECK(engine.over());
    CHECK(engine.run().status == ScenarioStatus::Failed);
    CHECK(engine.run().over_at == std::optional<SimTime>(at(5ms)));
    CHECK(engine.run().steps[1].status == StepStatus::Failed);
    CHECK(engine.run().steps[1].at == std::optional<SimTime>(at(5ms)));
    CHECK(std::none_of(port.write_times.begin(), port.write_times.end(),
                       [](SimTime t) { return t >= at(6ms); }));
}
