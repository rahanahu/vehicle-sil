// SPDX-License-Identifier: MIT
#include "run_scenario_port.hpp"
#include "test_harness.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <chrono>
#include <cstdint>
#include <functional>
#include <memory>
#include <utility>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::runner::detail;
using namespace vehicle_sil::scenario;

struct Link final : control::AgentLink
{
    std::function<bool(const control::Command&)> on_send;
    int sends = 0;
    std::uint64_t ticket = 0;

    bool send(const control::Command& command) override
    {
        ++sends;
        ticket = command.seq;
        return on_send(command);
    }
};

struct Fixture
{
    StopRequests stops;
    RunControls controls{stops};
    control::Hub hub;
    ScenarioHubPort port{hub, controls};
    std::shared_ptr<Link> link = std::make_shared<Link>();
    control::ConnectionId connection;
    EnginePeer peer;
    Scenario scenario;

    Fixture()
    {
        control::VariableInfo u;
        u.name = "u";
        u.type = control::ValueType::Integer;
        u.causality = control::Causality::Input;
        peer.connected = true;
        peer.schema = {u};
        control::PeerHello hello;
        hello.participant = "A";
        hello.incarnation = "one";
        hello.step = 1ms;
        hello.schema = peer.schema;
        connection = hub.agent_connected(std::move(hello), link);
        const auto parsed = read_scenario("vehicle_sil_scenario: 2\nsteps:\n"
                                          "  - set: { A.u: 9 }\n"
                                          "  - after_ms: 1\n    set: { A.u: 80 }\n",
                                          {CatalogParticipant{"A", "", 1ms, peer.schema}});
        CHECK(parsed.scenario.has_value());
        scenario = *parsed.scenario;
    }
};

} // namespace

TEST_CASE(scenario_stop_before_dispatch_does_not_create_a_write_at_zero)
{
    Fixture f;
    TimelineRecord record(f.scenario);
    ScenarioEngine engine(f.scenario, 1ms, f.port, {}, &record);
    f.stops.request(stop_source::kStopCommand);
    try
    {
        engine.begin({f.peer});
        CHECK(false);
    }
    catch (const ScenarioHubPort::OperatorStop&)
    {
        engine.cut_short();
    }
    CHECK(engine.run().status == ScenarioStatus::Incomplete);
    CHECK(!engine.run().steps[0].issued);
    CHECK_EQ(f.link->sends, 0);
    CHECK(!record.series().empty());
    CHECK(record.series()[0].written.empty());
}

TEST_CASE(scenario_stop_during_initial_dispatch_preserves_the_hub_result_and_only_decided_failures)
{
    for (const bool dynamic : {false, true})
    {
        for (const bool stop_in_send : {false, true})
        {
            Fixture f;
            f.link->on_send = [&](const control::Command&) {
                if (stop_in_send)
                {
                    f.stops.request(stop_source::kControlStop);
                }
                return false; // the link refused this command
            };
            int failures = 0;
            ScenarioEngine engine(f.scenario, 1ms, f.port, [&](const ScenarioStepRun& step) {
                if (step.status == StepStatus::Failed)
                {
                    ++failures;
                    f.stops.request(stop_source::kControlStop);
                }
            }, nullptr, {}, {}, dynamic ? SimTime{} + 31ms : SimTime{});
            try
            {
                if (dynamic)
                {
                    engine.begin_at(SimTime{} + 30ms, {f.peer});
                }
                else
                {
                    engine.begin({f.peer});
                }
            }
            catch (const ScenarioHubPort::OperatorStop&)
            {
                CHECK(stop_in_send);
            }
            engine.cut_short();
            CHECK_EQ(f.link->sends, 1);
            const auto op = f.hub.operation(f.link->ticket);
            CHECK(op && op->targets.size() == 1);
            CHECK(op->targets[0].status == control::TargetStatus::Invalid);
            const auto& run = engine.run();
            CHECK(run.steps[0].issued);
            CHECK(!run.steps[1].issued);
            CHECK_EQ(failures, stop_in_send ? 0 : 1);
            CHECK(run.status == (stop_in_send ? ScenarioStatus::Incomplete : ScenarioStatus::Failed));
            CHECK(run.failed_at.has_value() == !stop_in_send);
            CHECK(run.steps[0].failure.has_value() == !stop_in_send);
        }
    }
}

TEST_CASE(scenario_stop_while_waiting_for_receipt_or_application_does_not_judge_the_shutdown)
{
    for (const bool queued : {false, true})
    {
        Fixture f;
        f.link->on_send = [&](const control::Command& cmd) {
            if (queued)
            {
                f.hub.agent_submitted(f.connection, cmd.seq, {});
            }
            return true;
        };
        // The first unanswered wait is a deterministic hand-off to the operator.
        f.port.give_up = [&] {
            f.stops.request(stop_source::kStopCommand);
            if (queued)
            {
                control::CommandResult cancelled;
                cancelled.seq = f.link->ticket;
                cancelled.status = control::CommandStatus::Cancelled;
                cancelled.applied_writes = 0;
                f.hub.agent_result(f.connection, cancelled);
            }
            else
            {
                f.hub.agent_submitted(f.connection, f.link->ticket, {control::SubmitStatus::Busy, "full"});
            }
            return true;
        };
        if (queued)
        {
            // At end_ms the engine waits for the result of the last set at that same step.
            f.scenario.steps.resize(1);
            f.scenario.steps[0].at_ms = 1;
            f.scenario.end_ms = 1;
        }
        ScenarioEngine engine(f.scenario, 1ms, f.port);
        try
        {
            engine.begin({f.peer});
            if (queued)
            {
                CHECK(!engine.tick_begin(SimTime{}));
                (void)engine.tick_begin(SimTime{} + 1ms);
            }
            CHECK(false);
        }
        catch (const ScenarioHubPort::OperatorStop&)
        {
            engine.cut_short();
        }
        CHECK(engine.run().status == ScenarioStatus::Incomplete);
        CHECK(engine.run().steps[0].issued);
        CHECK_EQ(f.link->sends, 1);
        const auto op = f.hub.operation(f.link->ticket);
        CHECK(op && op->targets.size() == 1);
        CHECK(op->targets[0].status == (queued ? control::TargetStatus::Cancelled : control::TargetStatus::Busy));
    }
}

TEST_CASE(scenario_stop_after_settled_success_blocks_the_next_write)
{
    for (const bool stop_on_pass : {false, true})
    {
        Fixture f;
        f.link->on_send = [&](const control::Command& cmd) {
            f.hub.agent_submitted(f.connection, cmd.seq, {});
            return true;
        };
        TimelineRecord record(f.scenario);
        ScenarioEngine engine(f.scenario, 1ms, f.port, [&](const ScenarioStepRun& step) {
            if (stop_on_pass && step.status == StepStatus::Passed)
            {
                f.stops.request(stop_source::kControlStop);
            }
        }, &record);
        engine.begin({f.peer});
        const auto req = engine.tick_begin(SimTime{});
        CHECK(req && req->write_tickets.size() == 1 && req->write_tickets[0] == f.link->ticket);
        control::CommandResult applied;
        applied.seq = f.link->ticket;
        applied.applied_at = SimTime{};
        applied.applied_writes = 1;
        f.hub.agent_result(f.connection, applied);
        try
        {
            CHECK(!engine.tick_after_settle(SimTime{}));
            CHECK(!stop_on_pass);
        }
        catch (const ScenarioHubPort::OperatorStop&)
        {
            CHECK(stop_on_pass);
        }
        CHECK_EQ(f.link->sends, stop_on_pass ? 1 : 2);
        CHECK(engine.run().steps[0].status == StepStatus::Passed);
        CHECK(engine.run().steps[1].issued == !stop_on_pass);
        CHECK(!record.series().empty());
        CHECK_EQ(record.series()[0].written.size(), stop_on_pass ? 1U : 2U);
        engine.cut_short();
        CHECK(engine.run().status == ScenarioStatus::Incomplete);
    }
}
