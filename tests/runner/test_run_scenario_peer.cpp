// SPDX-License-Identifier: MIT
//
// Focused unit and wiring tests for static scenario private peer lifecycle execution in
// libs/runner: Hub tap arming & early observation buffering, (connection_id, incarnation) ->
// (generation, incarnation) identity matching, fail-closed period & schema validation across
// subscribed / record-only / unsubscribed slots, bound writes, RunScenario::finish() approved-only
// first-step drain with cutoff nulling, private intake teardown & external reservation isolation,
// external control rejections, and internal RunWatch + RunScenario end-to-end stop/start.
#include "launch_test_util.hpp"
#include "run_can_recorder.hpp"
#include "run_control.hpp"
#include "run_faults.hpp"
#include "run_notes.hpp"
#include "run_output.hpp"
#include "run_participants.hpp"
#include "run_recorder.hpp"
#include "run_scenario.hpp"
#include "run_scenario_port.hpp"
#include "run_start.hpp"
#include "run_support.hpp"
#include "run_watch.hpp"
#include "silkit_test_util.hpp"
#include "test_harness.hpp"
#include "time_commands_internal.hpp"

#include "vehicle_sil/config/detail/seen_ecu.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/runner/run_plan.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <exception>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::config;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::runner::detail;
using namespace vehicle_sil::scenario;
using vehicle_sil::runner::test::run_support::NullRunEvents;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::unit::eventually;
using vehicle_sil::unit::InProcessRegistry;

struct StubLink final : control::AgentLink
{
    std::function<bool(const control::Command&)> on_send;
    int sends = 0;

    bool send(const control::Command& cmd) override
    {
        ++sends;
        return on_send ? on_send(cmd) : true;
    }
};

control::VariableInfo make_var(std::string name, control::ValueType type, control::Causality causality,
                               bool reports_avail = false, std::vector<control::EnumItem> items = {})
{
    control::VariableInfo v;
    v.name = std::move(name);
    v.type = type;
    v.causality = causality;
    v.items = std::move(items);
    if (reports_avail)
    {
        v.reports_availability = true;
        v.availability = control::Availability::Active;
    }
    return v;
}

ParticipantResult make_ecu_result(std::string name, SimDuration step, std::vector<control::VariableInfo> vars,
                                  bool with_late_join = true, bool with_every_step = true)
{
    ParticipantResult res;
    res.status = ParticipantStatus::Described;
    res.executable = VEHICLE_SIL_PROCESS_HELPER;
    res.ecu.emplace();
    res.ecu->description.name = std::move(name);
    res.ecu->description.step = step;
    res.ecu->description.variables = std::move(vars);
    res.ecu->description.features.emplace_back(ecu_executable::kFeatureAutonomousBatchStart);
    if (with_late_join)
    {
        res.ecu->description.features.emplace_back(ecu_executable::kFeatureAutonomousLateJoin);
    }
    if (with_every_step)
    {
        res.ecu->description.features.emplace_back(ecu_executable::kFeatureSampleEveryStep);
    }
    res.ecu->description.control.emplace();
    res.ecu->description.control->transport = "silkit";
    res.ecu->description.control->wire_version = static_cast<int>(control::wire::kVersion);
    return res;
}

ParticipantConfig make_ecu_config(std::string name, bool enabled, std::vector<std::string> cmd = {})
{
    ParticipantConfig p;
    p.name = std::move(name);
    p.enabled = enabled;
    p.required = true;
    p.describe = true;
    p.command = cmd.empty() ? std::vector<std::string>{VEHICLE_SIL_PROCESS_HELPER, "--read-stdin", "--exit", "0"}
                            : std::move(cmd);
    return p;
}

std::vector<std::string> helper_wait_stdin_cmd(std::string tag)
{
    return {VEHICLE_SIL_PROCESS_HELPER, "--on-stop", "0", "--out", std::move(tag) + "\n", "--read-stdin", "--exit",
            "0"};
}

control::PeerHello make_hello(std::string participant, std::string incarnation, SimDuration step,
                              std::vector<control::VariableInfo> schema, bool virtual_time = true,
                              SimDuration sample_period = SimDuration::zero())
{
    control::PeerHello h;
    h.participant = std::move(participant);
    h.incarnation = std::move(incarnation);
    h.step = step;
    h.virtual_time = virtual_time;
    h.sample_period = sample_period;
    h.schema = std::move(schema);
    return h;
}

struct ThreadJoinGuard
{
    std::thread& t;
    ~ThreadJoinGuard()
    {
        if (t.joinable())
        {
            t.join();
        }
    }
};

struct DummyStepper
{
    std::unique_ptr<ParticipantRuntime> runtime;
    std::thread starter;

    explicit DummyStepper(const std::string& registry_uri, SimDuration step = 10ms)
    {
        ParticipantRuntimeOptions opts;
        opts.participant_name = "Stepper";
        opts.registry_uri = registry_uri;
        opts.lifecycle_mode = LifecycleMode::Autonomous;
        opts.virtual_time = VirtualTimeOptions{step, std::nullopt};
        opts.wait_for_controller_ready = std::string(config::kControllerName);
        opts.shutdown_timeout = 200ms;
        runtime = std::make_unique<ParticipantRuntime>(std::move(opts));
        runtime->set_step_handler([](SimTime, SimDuration) {});
        starter = std::thread([this] {
            try
            {
                runtime->start(scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
    }

    void stop()
    {
        if (starter.joinable())
        {
            starter.join();
        }
        if (runtime)
        {
            runtime->stop("test stop");
        }
        runtime.reset();
    }

    ~DummyStepper() { stop(); }
};

struct InteractiveEcu
{
    std::unique_ptr<ParticipantRuntime> runtime;
    std::unique_ptr<control::Agent> agent;
    std::unique_ptr<control_silkit::AgentTransport> transport;
    std::atomic<std::int64_t> u{0};
    std::atomic<std::int64_t> y{0};
    std::atomic<int> steps{0};
    std::thread starter;

    InteractiveEcu(std::string name, const std::string& registry_uri, bool wait_for_controller, SimDuration step,
                   std::int64_t initial_y, bool swap_schema_order = false) :
      u(initial_y), y(initial_y)
    {
        ParticipantRuntimeOptions opts;
        opts.participant_name = std::move(name);
        opts.registry_uri = registry_uri;
        opts.lifecycle_mode = LifecycleMode::Autonomous;
        opts.virtual_time = VirtualTimeOptions{step, std::nullopt};
        if (wait_for_controller)
        {
            opts.wait_for_controller_ready = std::string(config::kControllerName);
        }
        runtime = std::make_unique<ParticipantRuntime>(std::move(opts));
        agent = std::make_unique<control::Agent>();
        const auto add_u = [&] {
            agent->input(
                "u",
                [this]() -> std::int64_t { return u.load(std::memory_order_relaxed); },
                [this](std::int64_t val) {
                    u.store(val, std::memory_order_relaxed);
                    y.store(val, std::memory_order_relaxed);
                });
        };
        const auto add_y = [&] {
            agent->output("y", [this]() -> std::int64_t { return y.load(std::memory_order_relaxed); });
        };
        if (swap_schema_order)
        {
            add_y();
            add_u();
        }
        else
        {
            add_u();
            add_y();
        }
        agent->complete_schema();
        runtime->set_step_handler([this](SimTime now, SimDuration) {
            agent->on_step_begin(now);
            steps.fetch_add(1, std::memory_order_relaxed);
            agent->on_step_end(now);
        });
        control_silkit::AgentTransportOptions tx_opts;
        tx_opts.step = step;
        transport = std::make_unique<control_silkit::AgentTransport>(*agent, *runtime, tx_opts);
    }

    void start_async()
    {
        starter = std::thread([this] {
            try
            {
                runtime->start(scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
    }

    void stop()
    {
        if (starter.joinable())
        {
            starter.join();
        }
        if (runtime)
        {
            runtime->stop("test stop");
        }
        transport.reset();
        agent.reset();
        runtime.reset();
    }

    ~InteractiveEcu() { stop(); }
};

struct HookEvents final : NullRunEvents
{
    std::function<void(const std::string&)> on_started;
    std::function<void(const std::string&, const std::string&)> on_log;

    void participant_started(const std::string& name, long, const std::vector<std::string>&,
                             const std::string&) override
    {
        if (on_started)
        {
            on_started(name);
        }
    }

    void log(const std::string& source, const std::string& line) override
    {
        if (on_log)
        {
            on_log(source, line);
        }
    }
};

struct ValidationHarness
{
    RunPlan plan;
    RunObservers observers;
    StopRequests stops;
    RunControls controls;
    RunContext ctx;
    RunOutcome outcome;
    RunOutput out;
    RunControl control;
    RunSamples samples;
    RunCanRecorder can_recorder;
    RunScenario scenario_runner;
    std::shared_ptr<StubLink> base_link = std::make_shared<StubLink>();
    std::shared_ptr<StubLink> target_link = std::make_shared<StubLink>();
    std::shared_ptr<StubLink> unsub_link = std::make_shared<StubLink>();
    std::shared_ptr<StubLink> rec_link = std::make_shared<StubLink>();

    static RunPlan make_plan(const std::string& yaml, bool with_timeline, bool with_record_only,
                             bool target_initially_enabled, bool missing_target_ecu = false,
                             bool every_step_member = true)
    {
        RunPlan p;
        p.autonomous_batch_start = true;
        p.timing.time_step_ms = 10;
        p.timing.late_tolerance_ms = 10;
        p.poll = 5ms;
        if (with_timeline)
        {
            p.timeline = "unused.timeline.json";
        }
        p.check.file = "sim.yaml";
        p.check.config.emplace();

        auto base_vars = std::vector<control::VariableInfo>{
            make_var("x", control::ValueType::Integer, control::Causality::Output),
        };
        auto target_vars = std::vector<control::VariableInfo>{
            make_var("u", control::ValueType::Integer, control::Causality::Input),
            make_var("y", control::ValueType::Integer, control::Causality::Output, /*reports_avail=*/true),
            make_var("mode", control::ValueType::Enum, control::Causality::Input, false,
                     {control::EnumItem{"off", 0}, control::EnumItem{"on", 1}}),
        };
        auto rec_vars = std::vector<control::VariableInfo>{
            make_var("r", control::ValueType::Integer, control::Causality::Output),
        };
        auto unsub_vars = std::vector<control::VariableInfo>{
            make_var("z", control::ValueType::Integer, control::Causality::Output),
        };

        p.check.config->participants.push_back(make_ecu_config("Base", true));
        p.check.participants.push_back(make_ecu_result("Base", 10ms, base_vars));

        p.check.config->participants.push_back(make_ecu_config("Target", target_initially_enabled));
        ParticipantResult target_res = make_ecu_result("Target", 10ms, target_vars);
        if (missing_target_ecu)
        {
            target_res.ecu.reset();
        }
        p.check.participants.push_back(std::move(target_res));

        p.check.config->participants.push_back(make_ecu_config("RecOnly", false));
        p.check.participants.push_back(make_ecu_result("RecOnly", 10ms, rec_vars));

        p.check.config->participants.push_back(make_ecu_config("Unsub", false));
        p.check.participants.push_back(make_ecu_result("Unsub", 10ms, unsub_vars));

        p.members.resize(4);
        p.members[1].sample_every_step = every_step_member;
        p.members[2].sample_every_step = with_record_only;
        if (with_record_only)
        {
            p.recorded_variables.push_back(RecordedVariable{"RecOnly", "r", "RecOnly.r"});
        }

        const auto catalog = scenario_catalog(p.check, /*include_checked_standby=*/true);
        auto parsed = read_scenario(yaml, catalog);
        CHECK(parsed.scenario.has_value());
        p.scenario_check.emplace();
        p.scenario_check->file = "scenario.yaml";
        p.scenario_check->scenario = std::move(parsed.scenario);
        return p;
    }

    static RunObservers make_observers(const RunPlan& p, bool populate_target_meta, bool populate_rec_meta,
                                       bool populate_unsub_meta)
    {
        RunObservers obs;
        const auto add_start = [&](std::size_t slot) {
            PeerStartRequest req;
            req.participant = p.config().participants[slot].name;
            if (p.check.participants[slot].ecu)
            {
                req.mapped_variables =
                    config::SeenEcu(p.config().participants[slot], *p.check.participants[slot].ecu).variables();
            }
            obs.scenario_starts.push_back(std::move(req));
        };
        if (populate_target_meta)
        {
            add_start(1);
        }
        if (populate_rec_meta)
        {
            add_start(2);
        }
        if (populate_unsub_meta)
        {
            add_start(3);
        }
        return obs;
    }

    ValidationHarness(const std::string& yaml, bool with_timeline = true, bool with_record_only = false,
                      bool target_initially_enabled = false, bool missing_target_ecu = false,
                      bool populate_target_meta = true, bool populate_rec_meta = true,
                      bool populate_unsub_meta = true, bool every_step_member = true) :
      plan(make_plan(yaml, with_timeline, with_record_only, target_initially_enabled, missing_target_ecu,
                     every_step_member)),
      observers(make_observers(plan, populate_target_meta, populate_rec_meta, populate_unsub_meta)),
      controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/true),
      ctx{plan.config(), plan.check, plan, observers, nullptr, plan.scenario(), controls, controls.time()},
      outcome(planned_outcome(plan)),
      out(ctx),
      control(ctx, out),
      samples({"Base", "Target", "RecOnly", "Unsub"}, TrafficPlan{}),
      can_recorder(),
      scenario_runner(ctx, out, control, samples, can_recorder)
    {
        scenario_runner.prepare(10ms);
    }
};

} // namespace

TEST_CASE(scenario_peer_samples_arm_buffer_commit_and_stale_isolation)
{
    control::Hub hub;
    std::atomic<std::int64_t> now_ns{0};
    TrafficPlan tplan;
    tplan.participants.resize(3);
    RunSamples samples({"Base", "Target", "Unsub"}, tplan);
    samples.tap(
        hub, 10ms, [&] { return SimTime{SimDuration{now_ns.load(std::memory_order_relaxed)}}; },
        /*tap_events=*/false, /*tap_generations=*/false, /*scenario_lifecycle=*/true);

    auto base_link = std::make_shared<StubLink>();
    auto v = make_var("y", control::ValueType::Integer, control::Causality::Output, /*reports_avail=*/true);
    const auto base_conn = hub.agent_connected(make_hello("Base", "base-1", 10ms, {v}), base_link);
    const auto unsub_conn = hub.agent_connected(make_hello("Unsub", "unsub-1", 10ms, {v}), std::make_shared<StubLink>());

    // Capture initial approved generations (Base=1, Target=0 standby, Unsub=1 unsubscribed).
    std::vector<std::uint64_t> approved(3, 0);
    for (const auto& peer : hub.peers())
    {
        if (peer.participant == "Base")
        {
            approved[0] = peer.generation;
        }
        else if (peer.participant == "Unsub")
        {
            approved[2] = peer.generation;
        }
    }
    CHECK_EQ(approved[0], 1U);
    CHECK_EQ(approved[2], 1U);

    // Pre-begin FirstStep on an approved generation is retained by scenario_begins.
    hub.agent_values(base_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{10}}});
    samples.scenario_begins({"base-1", "", ""}, /*capture_availability=*/true, approved);

    // Unsubscribed approved peer's FirstStep still flows into first_step_queue_ without subscribing samples.
    hub.agent_values(unsub_conn, control::Snapshot{SimTime{10ms}, 1, {std::int64_t{99}}});
    auto initial_events = samples.take_scenario_events();
    CHECK(initial_events.samples.empty());
    CHECK_EQ(initial_events.first_steps.size(), 2U);
    CHECK_EQ(initial_events.first_steps[0].participant, 0U);
    CHECK_EQ(initial_events.first_steps[0].generation, 1U);
    CHECK(initial_events.first_steps[0].at == SimTime{0ms});
    CHECK_EQ(initial_events.first_steps[1].participant, 2U);
    CHECK_EQ(initial_events.first_steps[1].generation, 1U);
    CHECK(initial_events.first_steps[1].at == SimTime{10ms});

    // Arm start for Target BEFORE submitting/connecting.
    samples.arm_start("Target");

    // Stale/failed generation connects first and emits early sample, availability, disconnect, and FirstStep.
    auto stale_link = std::make_shared<StubLink>();
    const auto stale_conn = hub.agent_connected(make_hello("Target", "target-stale", 10ms, {v}), stale_link);
    now_ns.store(to_ns(SimTime{20ms}), std::memory_order_relaxed);
    hub.agent_values(stale_conn, control::Snapshot{SimTime{20ms}, 1, {std::int64_t{777}}});
    hub.agent_availability(stale_conn, SimTime{20ms}, 1, {control::Availability::Active});
    hub.agent_disconnected(stale_conn);

    // Nothing from armed Target has leaked into public queues or take_first_steps().
    CHECK(samples.take_first_steps().empty());
    auto mid_events = samples.take_scenario_events();
    CHECK(mid_events.samples.empty());
    CHECK(mid_events.availability.empty());
    CHECK(mid_events.disconnects.empty());
    CHECK(mid_events.first_steps.empty());

    // Real generation connects while still armed -> replaces stale armed generation & discards stale data.
    auto real_link = std::make_shared<StubLink>();
    const auto real_conn = hub.agent_connected(make_hello("Target", "target-real", 10ms, {v}), real_link);
    now_ns.store(to_ns(SimTime{30ms}), std::memory_order_relaxed);
    hub.agent_values(real_conn, control::Snapshot{SimTime{30ms}, 1, {std::int64_t{42}}});
    hub.agent_availability(real_conn, SimTime{30ms}, 1, {control::Availability::Inactive});

    // Still private until commit_start.
    CHECK(samples.take_first_steps().empty());
    CHECK(samples.take_scenario_events().samples.empty());

    control::PeerInfo real_peer;
    for (const auto& peer : hub.peers())
    {
        if (peer.participant == "Target")
        {
            real_peer = peer;
        }
    }
    CHECK(real_peer.incarnation == "target-real");
    CHECK_EQ(real_peer.generation, 2U);

    // Commit exact match: only real generation's early sample, availability, and FirstStep surface.
    CHECK(samples.commit_start(real_peer, /*subscribe_samples=*/true));
    auto committed = samples.take_scenario_events();
    CHECK_EQ(committed.samples.size(), 1U);
    CHECK_EQ(committed.samples[0].first, 1U);
    CHECK_EQ(std::get<std::int64_t>(committed.samples[0].second->values[0]), 42);
    CHECK_EQ(committed.availability.size(), 1U);
    CHECK(committed.availability[0].second->states[0] == control::Availability::Inactive);
    CHECK(committed.disconnects.empty());
    CHECK_EQ(committed.first_steps.size(), 1U);
    CHECK_EQ(committed.first_steps[0].participant, 1U);
    CHECK_EQ(committed.first_steps[0].generation, 2U);
    CHECK(committed.first_steps[0].at == SimTime{30ms});

    // Confirmed stop clears Target subscriptions and generation; subsequent unapproved reconnect does not leak.
    samples.commit_stop("Target");
    hub.agent_disconnected(real_conn);
    const auto rogue_conn = hub.agent_connected(make_hello("Target", "target-rogue", 10ms, {v}), std::make_shared<StubLink>());
    hub.agent_values(rogue_conn, control::Snapshot{SimTime{50ms}, 1, {std::int64_t{999}}});
    CHECK(samples.take_first_steps().empty());
    auto after_stop = samples.take_scenario_events();
    CHECK(after_stop.samples.empty());
    CHECK(after_stop.disconnects.empty());
    CHECK(after_stop.first_steps.empty());

    // Mismatched commit_start returns false and disarms, discarding buffered data cleanly.
    samples.arm_start("Target");
    const auto bad_conn = hub.agent_connected(make_hello("Target", "target-bad", 10ms, {v}), std::make_shared<StubLink>());
    hub.agent_values(bad_conn, control::Snapshot{SimTime{60ms}, 1, {std::int64_t{123}}});
    control::PeerInfo wrong = real_peer; // old generation 2 != current generation 4
    CHECK(!samples.commit_start(wrong, /*subscribe_samples=*/true));
    CHECK(samples.take_first_steps().empty());
    CHECK(samples.take_scenario_events().samples.empty());

    samples.untap();
}

TEST_CASE(scenario_peer_port_bound_writes_and_action_results)
{
    StopRequests stops;
    RunControls controls(stops);
    control::Hub hub;
    ScenarioHubPort port(hub, controls);

    auto v = make_var("u", control::ValueType::Integer, control::Causality::Input);
    auto link1 = std::make_shared<StubLink>();
    link1->on_send = [&](const control::Command& cmd) {
        hub.agent_submitted(hub.peers()[0].connection_id, cmd.seq, {});
        return true;
    };
    const auto conn1 = hub.agent_connected(make_hello("A", "inc-1", 10ms, {v}), link1);

    port.targets.emplace();
    (*port.targets)["A"] = control::PeerTarget{conn1, "inc-1"};

    // Bound write to matching (conn1, inc-1) succeeds.
    const std::uint64_t ok_seq =
        port.write({control::PeerWrite{"A", "u", control::Value{std::int64_t{5}}, std::nullopt}}, SimTime{10ms});
    port.settle();
    const auto ok_op = port.result(ok_seq);
    CHECK(ok_op.has_value());
    CHECK_EQ(ok_op->targets.size(), 1U);
    CHECK(ok_op->targets[0].status == control::TargetStatus::Queued);
    CHECK_EQ(link1->sends, 1);

    // Replace A with a new generation without updating port.targets -> Hub rejects bound write.
    auto link2 = std::make_shared<StubLink>();
    const auto conn2 = hub.agent_connected(make_hello("A", "inc-2", 10ms, {v}), link2);
    CHECK(conn2 != conn1);
    const std::uint64_t mismatch_seq =
        port.write({control::PeerWrite{"A", "u", control::Value{std::int64_t{7}}, std::nullopt}}, SimTime{20ms});
    port.settle();
    const auto mismatch_op = port.result(mismatch_seq);
    CHECK(mismatch_op.has_value());
    CHECK(mismatch_op->targets[0].status == control::TargetStatus::Invalid);
    CHECK_EQ(link2->sends, 0);

    // Erase A from targets (stopped) -> Hub rejects bound write.
    port.targets->erase("A");
    const std::uint64_t erased_seq =
        port.write({control::PeerWrite{"A", "u", control::Value{std::int64_t{9}}, std::nullopt}}, SimTime{30ms});
    port.settle();
    const auto erased_op = port.result(erased_seq);
    CHECK(erased_op.has_value());
    CHECK(erased_op->targets[0].status == control::TargetStatus::Invalid);
    CHECK_EQ(link2->sends, 0);

    // Operator stop throws OperatorStop on submit=true and !finalizing poll, but allows finalizing poll.
    int calls = 0;
    port.action = [&](const ScenarioStep&, bool) {
        ++calls;
        return PeerActionResult::failure("late failure");
    };
    ScenarioStep step;
    step.kind = StepKind::Stop;
    step.ecu = "A";
    stops.request(stop_source::kStopCommand);
    bool threw_submit = false;
    try
    {
        static_cast<void>(port.peer_action(step, /*submit=*/true));
    }
    catch (const ScenarioHubPort::OperatorStop&)
    {
        threw_submit = true;
    }
    CHECK(threw_submit);

    bool threw_poll = false;
    try
    {
        static_cast<void>(port.peer_action(step, /*submit=*/false));
    }
    catch (const ScenarioHubPort::OperatorStop&)
    {
        threw_poll = true;
    }
    CHECK(threw_poll);
    CHECK_EQ(calls, 0);

    port.finalizing = true;
    const PeerActionResult final_res = port.peer_action(step, /*submit=*/false);
    CHECK(final_res.status == PeerActionStatus::Failure);
    CHECK(final_res.reason == "late failure");
    CHECK_EQ(calls, 1);
}

TEST_CASE(scenario_peer_restarted_validation_fail_closed_and_index_rebind)
{
    const auto run_start_case = [](const std::string& target_name, const std::string& yaml, bool with_record_only,
                                   bool missing_ecu, bool populate_meta,
                                   std::function<control::PeerHello()> make_live_hello, bool expect_pass,
                                   std::string_view expected_err_substr = {},
                                   bool send_early_sample_before_complete = false,
                                   bool mismatch_outcome_conn = false) {
        ValidationHarness h(yaml, /*with_timeline=*/true, with_record_only, /*target_initially_enabled=*/false,
                            missing_ecu, populate_meta, populate_meta, populate_meta, /*every_step_member=*/true);

        std::atomic<std::int64_t> now_ns{0};
        h.samples.tap(
            h.control.hub(), 10ms, [&] { return SimTime{SimDuration{now_ns.load(std::memory_order_relaxed)}}; },
            /*tap_events=*/false, /*tap_generations=*/false, /*scenario_lifecycle=*/true);

        const auto base_v = make_var("x", control::ValueType::Integer, control::Causality::Output);
        const auto base_conn = h.control.hub().agent_connected(make_hello("Base", "base-1", 10ms, {base_v}), h.base_link);
        h.control.hub().agent_values(base_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{1}}});

        InProcessRegistry reg;
        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Stepper"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(h.control.hub(), controller.runtime());

        h.scenario_runner.begin(transport, [] { return false; });
        CHECK(!h.scenario_runner.refused());

        h.scenario_runner.start(controller, h.outcome);
        controller.guard_from(SimTime{});
        DummyStepper stepper(reg.uri);
        std::thread start_thread([&] {
        try
        {
            controller.start(scaled_timeout(15s));
        }
        catch (const std::exception&)
        {
        }
    });
        const auto stop_all = [&] {
            controller.stop("test done");
            stepper.stop();
            if (start_thread.joinable())
            {
                start_thread.join();
            }
        };
        struct StopGuard
        {
            std::function<void()> fn;
            ~StopGuard()
            {
                if (fn)
                {
                    fn();
                }
            }
        } stop_guard{stop_all};

        DroppedPeerOp pending;
        CHECK(eventually([&] {
            pending = h.scenario_runner.take_action();
            return pending.start.has_value() || h.scenario_runner.over();
        }, scaled_timeout(10s)));

        if (pending.start.has_value())
        {
            CHECK(pending.start->participant == target_name);
            CHECK(static_cast<bool>(pending.start->on_complete));

            auto live_link = std::make_shared<StubLink>();
            control::PeerHello live_hello = make_live_hello();
            const std::string live_inc = live_hello.incarnation;
            const auto live_conn = h.control.hub().agent_connected(std::move(live_hello), live_link);
            if (send_early_sample_before_complete)
            {
                now_ns.store(to_ns(SimTime{10ms}), std::memory_order_relaxed);
                // Reordered schema for Target: [mode, y, u] -> y is index 1 (value 55).
                h.control.hub().agent_values(
                    live_conn, control::Snapshot{SimTime{10ms}, 1,
                                                 {std::int64_t{0}, std::int64_t{55}, std::int64_t{55}}});
            }

            PeerStartOutcome start_out;
            start_out.completion = PeerStartCompletion::Started;
            start_out.decision.accepted = true;
            start_out.decision.participant = target_name;
            start_out.connection_id = mismatch_outcome_conn ? (live_conn + 999) : live_conn;
            start_out.incarnation = live_inc;
            pending.start->on_complete(start_out);
        }

        CHECK(eventually([&] { return h.scenario_runner.over(); }, scaled_timeout(10s)));
        stop_all();
        stop_guard.fn = {};
        WatchResult watched;
        watched.end = WatchEnd::Interrupted;
        h.scenario_runner.finish(controller, watched, /*for_scenario=*/true, h.outcome);
        h.samples.untap();

        CHECK(h.outcome.scenario.result.has_value());
        if (expect_pass)
        {
            CHECK(h.outcome.scenario.result->status == ScenarioStatus::Passed);
        }
        else
        {
            CHECK(h.outcome.scenario.result->status == ScenarioStatus::Failed);
            CHECK(!h.outcome.scenario.result->steps.empty());
            CHECK(h.outcome.scenario.result->steps[0].code == "scenario-peer");
            if (!expected_err_substr.empty())
            {
                CHECK(h.outcome.scenario.result->steps[0].message.find(expected_err_substr) != std::string::npos);
            }
            if (h.outcome.scenario.timeline_record)
            {
                for (const auto& pg : h.outcome.scenario.timeline_record->peer_generations())
                {
                    CHECK(pg.participant != target_name);
                }
            }
        }
        return h.outcome;
    };

    const auto good_target_vars = [] {
        return std::vector<control::VariableInfo>{
            make_var("u", control::ValueType::Integer, control::Causality::Input),
            make_var("y", control::ValueType::Integer, control::Causality::Output, /*reports_avail=*/true),
            make_var("mode", control::ValueType::Enum, control::Causality::Input, false,
                     {control::EnumItem{"off", 0}, control::EnumItem{"on", 1}}),
        };
    };

    const std::string target_yaml = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    start: Target\n";
    const std::string target_read_yaml =
        "vehicle_sil_scenario: 2\nsteps:\n"
        "  - at_ms: 0\n    start: Target\n"
        "  - expect: { Target.y: 55 }\n    within_ms: 200\n";
    const std::string rec_yaml = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    start: RecOnly\n";
    const std::string unsub_yaml = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    start: Unsub\n";

    // 1. Period drift (10ms -> 50ms) fails closed on subscribed, record-only, and unsubscribed slots.
    run_start_case("Target", target_yaml, false, false, true,
                   [&] { return make_hello("Target", "t-drift", 50ms, good_target_vars()); }, false, "step period");
    run_start_case(
        "RecOnly", rec_yaml, true, false, true,
        [&] {
            return make_hello("RecOnly", "r-drift", 50ms,
                              {make_var("r", control::ValueType::Integer, control::Causality::Output)});
        },
        false, "step period");
    run_start_case(
        "Unsub", unsub_yaml, false, false, true,
        [&] {
            return make_hello("Unsub", "u-drift", 50ms,
                              {make_var("z", control::ValueType::Integer, control::Causality::Output)});
        },
        false, "step period");

    // 2. Invalid wire periods (step == 0, virtual_time == false, negative sample_period) fail closed.
    run_start_case("Target", target_yaml, false, false, true,
                   [&] { return make_hello("Target", "t-zero", 0ms, good_target_vars()); }, false, "invalid live");
    run_start_case("Target", target_yaml, false, false, true,
                   [&] { return make_hello("Target", "t-rt", 10ms, good_target_vars(), /*virtual_time=*/false); },
                   false, "invalid live");
    run_start_case("Target", target_yaml, false, false, true,
                   [&] { return make_hello("Target", "t-neg-sp", 10ms, good_target_vars(), true, -1ms); }, false,
                   "sample period");

    // 3. Missing expected metadata (no mapped_variables or missing checked ECU) fails closed.
    run_start_case("Target", target_yaml, false, false, /*populate_meta=*/false,
                   [&] { return make_hello("Target", "t-nometa", 10ms, good_target_vars()); }, false, "no prepared");
    run_start_case("Target", target_yaml, false, /*missing_ecu=*/true, /*populate_meta=*/true,
                   [&] { return make_hello("Target", "t-noecu", 10ms, good_target_vars()); }, false, "virtual step");

    // 4. Schema drift: type, causality, enum items, availability, duplicate live names.
    run_start_case("Target", target_yaml, false, false, true,
                   [&] {
                       auto vars = good_target_vars();
                       vars[0].type = control::ValueType::Real;
                       return make_hello("Target", "t-type", 10ms, std::move(vars));
                   },
                   false, "variable schema");
    run_start_case("Target", target_yaml, false, false, true,
                   [&] {
                       auto vars = good_target_vars();
                       vars[0].causality = control::Causality::Output;
                       return make_hello("Target", "t-caus", 10ms, std::move(vars));
                   },
                   false, "variable schema");
    run_start_case("Target", target_yaml, false, false, true,
                   [&] {
                       auto vars = good_target_vars();
                       vars[2].items = {control::EnumItem{"off", 0}, control::EnumItem{"alt", 2}};
                       return make_hello("Target", "t-enum", 10ms, std::move(vars));
                   },
                   false, "variable schema");
    run_start_case("Target", target_yaml, false, false, true,
                   [&] {
                       auto vars = good_target_vars();
                       vars[1].availability.reset();
                       return make_hello("Target", "t-avail", 10ms, std::move(vars));
                   },
                   false, "variable schema");
    run_start_case("Target", target_yaml, false, false, true,
                   [&] {
                       auto vars = good_target_vars();
                       vars.push_back(vars[0]);
                       return make_hello("Target", "t-dup", 10ms, std::move(vars));
                   },
                   false, "duplicate");

    // 5. Coarse sample cadence (> step) fails closed on EveryStep for subscribed and --record-only slots.
    run_start_case("Target", target_read_yaml, false, false, true,
                   [&] { return make_hello("Target", "t-coarse", 10ms, good_target_vars(), true, 20ms); }, false,
                   "scenario-not-observed");
    run_start_case(
        "RecOnly", rec_yaml, /*with_record_only=*/true, false, true,
        [&] {
            return make_hello("RecOnly", "r-coarse", 10ms,
                              {make_var("r", control::ValueType::Integer, control::Causality::Output)}, true, 20ms);
        },
        false, "scenario-not-observed");

    // 6. Mismatched PeerStartOutcome connection_id vs live Hub peer fails closed.
    run_start_case("Target", target_yaml, false, false, true,
                   [&] { return make_hello("Target", "t-conn-mismatch", 10ms, good_target_vars()); }, false,
                   "start binding changed", false, /*mismatch_outcome_conn=*/true);

    // 7. Reordered live schema (shifted indices) + early sample passes and reads from the new live index,
    //    recording generation with "unknown" origin and Hub-observed first_step.
    auto ok_outcome = run_start_case(
        "Target", target_read_yaml, false, false, true,
        [&] {
            auto vars = good_target_vars();
            std::vector<control::VariableInfo> shifted{vars[2], vars[1], vars[0]};
            return make_hello("Target", "t-shifted", 10ms, std::move(shifted), true, 10ms);
        },
        /*expect_pass=*/true, {}, /*send_early_sample_before_complete=*/true);
    CHECK(ok_outcome.scenario.timeline_record != nullptr);
    bool found_target_gen = false;
    for (const auto& pg : ok_outcome.scenario.timeline_record->peer_generations())
    {
        if (pg.participant == "Target")
        {
            found_target_gen = true;
            CHECK_EQ(pg.generation, 1U);
            CHECK(pg.first_step_origin == "unknown");
            CHECK(pg.first_step == std::optional<SimTime>(SimTime{10ms}));
        }
    }
    CHECK(found_target_gen);
}

TEST_CASE(scenario_peer_finish_approved_only_first_step_drain_and_cutoff)
{
    // Use real in-process Base ECU (via SIL Kit AgentTransport) so step 0 passes cleanly at 10ms,
    // establishing recorded_to() == 10ms, while Unsub is an approved unsubscribed peer on Hub and
    // Target is an in-flight armed unapproved start when operator stop interrupts the run.
    InProcessRegistry reg;
    auto base_vars = std::vector<control::VariableInfo>{
        make_var("u", control::ValueType::Integer, control::Causality::Input),
        make_var("y", control::ValueType::Integer, control::Causality::Output),
    };
    auto target_vars = base_vars;
    auto unsub_vars = std::vector<control::VariableInfo>{
        make_var("z", control::ValueType::Integer, control::Causality::Output),
    };

    RunPlan plan;
    plan.autonomous_batch_start = true;
    plan.timing.time_step_ms = 10;
    plan.timing.late_tolerance_ms = 10;
    plan.poll = 5ms;
    plan.timeline = "cutoff.timeline.json";
    plan.check.file = "sim.yaml";
    plan.check.config.emplace();
    plan.check.config->participants.push_back(make_ecu_config("Base", true));
    plan.check.participants.push_back(make_ecu_result("Base", 10ms, base_vars));
    plan.check.config->participants.push_back(make_ecu_config("Target", false));
    plan.check.participants.push_back(make_ecu_result("Target", 10ms, target_vars));
    plan.check.config->participants.push_back(make_ecu_config("Unsub", true));
    plan.check.participants.push_back(make_ecu_result("Unsub", 10ms, unsub_vars));
    plan.members.resize(3);
    plan.members[0].sample_every_step = true;

    const std::string yaml =
        "vehicle_sil_scenario: 2\nsteps:\n"
        "  - at_ms: 10\n    expect: { Base.y: 1 }\n"
        "  - after_ms: 0\n    start: Target\n";
    const auto catalog = scenario_catalog(plan.check, /*include_checked_standby=*/true);
    auto parsed = read_scenario(yaml, catalog);
    CHECK(parsed.scenario.has_value());
    plan.scenario_check.emplace();
    plan.scenario_check->file = "cutoff.yaml";
    plan.scenario_check->scenario = std::move(parsed.scenario);

    RunObservers observers;
    PeerStartRequest req;
    req.participant = "Target";
    req.mapped_variables = config::SeenEcu(plan.config().participants[1], *plan.check.participants[1].ecu).variables();
    observers.scenario_starts.push_back(std::move(req));

    StopRequests stops;
    RunControls controls(stops, false, RunControls::Observers{}, /*scenario=*/true);
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, plan.scenario(), controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput out(ctx);
    RunControl control(ctx, out);
    RunSamples samples({"Base", "Target", "Unsub"}, TrafficPlan{});
    RunCanRecorder can_recorder;
    RunScenario scenario_runner(ctx, out, control, samples, can_recorder);
    scenario_runner.prepare(10ms);

    SimulationControllerOptions ctrl_opts;
    ctrl_opts.participant_name = std::string(config::kControllerName);
    ctrl_opts.registry_uri = reg.uri;
    ctrl_opts.required_participants = {"Base"};
    ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
    ctrl_opts.autonomous_participants = true;
    SimulationController controller(std::move(ctrl_opts));
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    samples.tap(
        control.hub(), 10ms, [&] { return controller.runtime().now(); }, false, false, /*scenario_lifecycle=*/true);

    // Connect Unsub directly on Hub (approved generation 1, unsubscribed from scenario variables).
    auto unsub_link = std::make_shared<StubLink>();
    const auto unsub_conn = control.hub().agent_connected(make_hello("Unsub", "unsub-1", 10ms, unsub_vars), unsub_link);

    // Connect Base as a real in-process SIL Kit ECU emitting y=1 at every step, and run begin() in start_window.
    controller.set_start_window([&](const StartWindow&) {
        CHECK(eventually([&] {
            const auto link = transport.link("Base");
            return link && link->state == control_silkit::LinkState::Connected && link->ready;
        }, scaled_timeout(10s)));
        scenario_runner.begin(transport, [] { return false; });
    });
    controller.guard_from(SimTime{});
    InteractiveEcu base_ecu("Base", reg.uri, true, 10ms, /*initial_y=*/1);
    base_ecu.start_async();
    std::thread start_thread([&] {
        try
        {
            controller.start(scaled_timeout(15s));
        }
        catch (const std::exception&)
        {
        }
    });
    ThreadJoinGuard join_start{start_thread};

    CHECK(eventually([&] { return controller.runtime().state() == SilKit::Services::Orchestration::ParticipantState::Running; },
                     scaled_timeout(10s)));
    scenario_runner.start(controller, outcome);

    DroppedPeerOp pending;
    CHECK(eventually([&] {
        pending = scenario_runner.take_action();
        return pending.start.has_value();
    }, scaled_timeout(10s)));

    // Request operator stop BEFORE completing start: Target.
    stops.request(stop_source::kStopCommand);
    controller.abort();
    base_ecu.stop();
    start_thread.join();

    // Inject two late FirstStep observations BEFORE finish():
    // 1. Approved unsubscribed peer Unsub observes seq==1 strictly past the frozen controller time
    //    (beyond any possible cut_short() horizon, regardless of -O3 virtual-time speed): must be nulled by close().
    const SimTime beyond_cutoff = controller.time_state().now + 500ms;
    control.hub().agent_values(unsub_conn, control::Snapshot{beyond_cutoff, 1, {std::int64_t{7}}});
    // 2. Armed unapproved peer Target connects and emits seq==1 at 0ms (<= cutoff): must never appear.
    auto target_link = std::make_shared<StubLink>();
    const auto target_conn =
        control.hub().agent_connected(make_hello("Target", "target-unapproved", 10ms, target_vars), target_link);
    control.hub().agent_values(target_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{99}, std::int64_t{99}}});

    PeerStartOutcome handed;
    handed.completion = PeerStartCompletion::HandedOver;
    handed.decision.accepted = true;
    handed.decision.participant = "Target";
    pending.start->on_complete(handed);

    WatchResult watched;
    watched.end = WatchEnd::Interrupted;
    scenario_runner.finish(controller, watched, /*for_scenario=*/false, outcome);
    samples.untap();

    CHECK(outcome.scenario.result.has_value());
    CHECK(outcome.scenario.result->status == ScenarioStatus::Incomplete);
    CHECK(outcome.scenario.result->steps[0].status == StepStatus::Passed);
    CHECK(outcome.scenario.result->steps[1].status == StepStatus::Unfinished);
    CHECK(outcome.scenario.timeline_record != nullptr);
    const auto& rec = *outcome.scenario.timeline_record;
    CHECK(rec.recorded_to().has_value());
    CHECK(*rec.recorded_to() < beyond_cutoff);

    bool saw_base = false;
    bool saw_unsub = false;
    bool saw_target = false;
    for (const auto& pg : rec.peer_generations())
    {
        if (pg.participant == "Base")
        {
            saw_base = true;
            CHECK(pg.first_step == std::optional<SimTime>(SimTime{0ms}));
        }
        else if (pg.participant == "Unsub")
        {
            saw_unsub = true;
            CHECK(!pg.first_step.has_value());
        }
        else if (pg.participant == "Target")
        {
            saw_target = true;
        }
    }
    CHECK(saw_base);
    CHECK(saw_unsub);
    CHECK(!saw_target);
}

TEST_CASE(scenario_peer_private_intake_close_and_external_controls_rejection)
{
    const std::string yaml = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    start: Target\n";
    ValidationHarness h(yaml, /*with_timeline=*/false, /*with_record_only=*/false, /*target_initially_enabled=*/false);

    const auto check_external_rejected = [&](PeerStartRejection expected_start, PeerStopRejection expected_stop) {
        PeerStartRequest sr;
        sr.participant = "Target";
        PeerStartOutcome sr_out;
        sr.on_complete = [&](const PeerStartOutcome& o) { sr_out = o; };
        const auto s_intake = h.controls.request_peer_start(std::move(sr));
        CHECK(!s_intake.accepted_for_watch);
        CHECK(s_intake.rejection == expected_start);
        CHECK(sr_out.completion == PeerStartCompletion::Rejected);

        PeerStopRequest st;
        st.participant = "Base";
        st.connection_id = 1;
        PeerStopOutcome st_out;
        st.on_complete = [&](const PeerStopOutcome& o) { st_out = o; };
        const auto p_intake = h.controls.request_peer_stop(std::move(st));
        CHECK(!p_intake.accepted_for_watch);
        CHECK(p_intake.rejection == expected_stop);
        CHECK(st_out.completion == PeerStopCompletion::Rejected);

        CHECK(!h.controls.peer_start_available());
        const auto wr = h.controls.write_refusal();
        CHECK(wr.has_value());
        CHECK(wr->reason == std::string(reason::kScenarioRunning));
    };

    check_external_rejected(PeerStartRejection::NotRunning, PeerStopRejection::NotRunning);
    h.controls.set_phase(Phase::Waiting);
    check_external_rejected(PeerStartRejection::NotRunning, PeerStopRejection::NotRunning);

    InProcessRegistry reg;
    SimulationControllerOptions ctrl_opts;
    ctrl_opts.participant_name = std::string(config::kControllerName);
    ctrl_opts.registry_uri = reg.uri;
    ctrl_opts.required_participants = {"Stepper"};
    ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
    ctrl_opts.autonomous_participants = true;
    SimulationController controller(std::move(ctrl_opts));
    h.controls.set_time_lock({});
    runner::detail::attach_controller(h.controls.time(), controller, 10, std::nullopt);
    h.controls.set_phase(Phase::Running);
    RunControlsAccess::open_peer_op_intake(h.controls);
    check_external_rejected(PeerStartRejection::ScenarioRunning, PeerStopRejection::ScenarioRunning);

    h.samples.tap(h.control.hub(), 10ms, [] { return SimTime{0ms}; }, false, false, /*scenario_lifecycle=*/true);
    control_silkit::HubTransport transport(h.control.hub(), controller.runtime());
    h.scenario_runner.begin(transport, [] { return false; });
    h.scenario_runner.start(controller, h.outcome);
    controller.guard_from(SimTime{});
    DummyStepper stepper(reg.uri);
    std::thread start_thread([&] {
        try
        {
            controller.start(scaled_timeout(15s));
        }
        catch (const std::exception&)
        {
        }
    });

    // Verify RunWatch::close_peer_ops() closes private intake and delivers exact-once NotRunning rejection.
    {
        RunParticipants participants(h.ctx, h.out, h.outcome, std::filesystem::current_path());
        RunNotes notes(h.ctx, participants);
        RunRecorder recorder(h.ctx, h.control, h.samples, h.can_recorder);
        RunFaultSimulator fault_sim(h.ctx, h.out);
        RunStart start(h.ctx, h.out, h.control, notes, h.scenario_runner, recorder, h.can_recorder, h.samples,
                       participants, fault_sim, h.outcome);
        RunWatch watch(h.ctx, h.out, notes, h.samples, h.scenario_runner, recorder, h.can_recorder, start,
                       participants, fault_sim, h.outcome, {}, &h.control.hub());

        CHECK(eventually([&] { return h.scenario_runner.has_pending_action(); }, scaled_timeout(10s)));
        std::exception_ptr close_err;
        watch.close_peer_ops(close_err);
        CHECK(!close_err);
        CHECK(!h.scenario_runner.has_pending_action());
        // Idempotent second call must not double-notify or throw.
        watch.close_peer_ops(close_err);
        CHECK(!close_err);
        CHECK(eventually([&] { return h.scenario_runner.over(); }, scaled_timeout(10s)));
    }

    const Command stop_cmd = h.controls.time().apply(Command::make("stop"), "stdin");
    CHECK(stop_cmd.accepted);
    controller.stop("global stop");
    stepper.stop();
    start_thread.join();

    WatchResult watched;
    watched.end = WatchEnd::Interrupted;
    h.scenario_runner.finish(controller, watched, /*for_scenario=*/false, h.outcome);
    h.samples.untap();
    CHECK(h.outcome.scenario.result.has_value());
    CHECK(h.outcome.scenario.result->status == ScenarioStatus::Incomplete);

    h.controls.set_phase(Phase::Stopping);
    check_external_rejected(PeerStartRejection::NotRunning, PeerStopRejection::NotRunning);
    h.controls.set_phase(Phase::Ended);
    check_external_rejected(PeerStartRejection::NotRunning, PeerStopRejection::NotRunning);
}

TEST_CASE(scenario_peer_internal_watch_stop_and_start_end_to_end)
{
    InProcessRegistry reg;

    auto base_vars = std::vector<control::VariableInfo>{
        make_var("u", control::ValueType::Integer, control::Causality::Input),
        make_var("y", control::ValueType::Integer, control::Causality::Output),
    };
    auto target_vars = base_vars;

    RunPlan plan;
    plan.autonomous_batch_start = true;
    plan.timing.time_step_ms = 10;
    plan.timing.late_tolerance_ms = 10;
    plan.poll = 5ms;
    plan.start_timeout_ms = static_cast<std::int64_t>(scaled_timeout(10s).count());
    plan.stop_timeout_ms = static_cast<std::int64_t>(scaled_timeout(10s).count());
    plan.timeline = "mem.timeline.json";
    plan.check.file = "sim.yaml";
    plan.check.config.emplace();
    plan.check.config->participants.push_back(make_ecu_config("Base", true, helper_wait_stdin_cmd("base-ready")));
    plan.check.participants.push_back(make_ecu_result("Base", 10ms, base_vars));
    plan.check.config->participants.push_back(make_ecu_config("Target", true, helper_wait_stdin_cmd("target-ready")));
    plan.check.participants.push_back(make_ecu_result("Target", 10ms, target_vars));
    plan.members.resize(2);
    plan.members[0].sample_every_step = true;
    plan.members[1].sample_every_step = true;

    const std::string yaml =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set: { Target.u: 60 }\n"
        "  - at_ms: 20\n"
        "    expect: { Target.y: 60 }\n"
        "  - at_ms: 30\n"
        "    stop: Target\n"
        "  - after_ms: 20\n"
        "    start: Target\n"
        "  - expect: { Target.y: 10 }\n"
        "    within_ms: 500\n"
        "  - after_ms: 10\n"
        "    set: { Target.u: 80 }\n"
        "  - expect: { Target.y: 80 }\n"
        "    within_ms: 500\n";
    const auto catalog = scenario_catalog(plan.check, true);
    auto parsed = read_scenario(yaml, catalog);
    CHECK(parsed.scenario.has_value());
    plan.scenario_check.emplace();
    plan.scenario_check->file = "lifecycle.yaml";
    plan.scenario_check->scenario = std::move(parsed.scenario);

    RunObservers observers;
    PeerStartRequest start_req;
    start_req.participant = "Target";
    start_req.effective_participant = plan.config().participants[1];
    start_req.result = plan.check.participants[1];
    start_req.mapped_variables = config::SeenEcu(plan.config().participants[1], *plan.check.participants[1].ecu).variables();
    start_req.sample_every_step = true;
    observers.scenario_starts.push_back(std::move(start_req));

    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/true);

    std::mutex ecu_mutex;
    std::unique_ptr<InteractiveEcu> base_ecu;
    std::unique_ptr<InteractiveEcu> target_ecu;
    std::thread target_stopper;
    std::thread shutdown_stopper;
    std::atomic<int> target_starts{0};

    HookEvents events;
    events.on_started = [&](const std::string& name) {
        if (name == "Target")
        {
            const int n = target_starts.fetch_add(1) + 1;
            if (n >= 2)
            {
                auto fresh = std::make_unique<InteractiveEcu>("Target", reg.uri, /*wait_for_controller=*/false, 10ms,
                                                              /*initial_y=*/10, /*swap_schema_order=*/true);
                fresh->start_async();
                const std::lock_guard lock(ecu_mutex);
                target_ecu = std::move(fresh);
            }
        }
    };
    events.on_log = [&](const std::string& source, const std::string& line) {
        if (source == "vehicle_sil_launch" && line.find("stopping Target (individual stop)") != std::string::npos)
        {
            std::unique_ptr<InteractiveEcu> to_stop;
            {
                const std::lock_guard lock(ecu_mutex);
                to_stop = std::move(target_ecu);
            }
            if (to_stop)
            {
                target_stopper = std::thread([ecu = std::move(to_stop)]() mutable { ecu->stop(); });
            }
        }
    };

    RunContext ctx{plan.config(), plan.check, plan, observers, &events, plan.scenario(), controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput out(ctx);
    RunControl control(ctx, out);
    RunSamples samples({"Base", "Target"}, TrafficPlan{});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, out, outcome, std::filesystem::current_path());
    auto occupants = participants.enable_active_occupants();
    CHECK(occupants != nullptr);
    RunNotes notes(ctx, participants);
    RunScenario scenario_runner(ctx, out, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunFaultSimulator fault_sim(ctx, out);
    RunStart start(ctx, out, control, notes, scenario_runner, recorder, can_recorder, samples, participants, fault_sim,
                   outcome);
    RunWatch watch(ctx, out, notes, samples, scenario_runner, recorder, can_recorder, start, participants, fault_sim,
                   outcome, {}, &control.hub());

    outcome.setup.registry_uri = reg.uri;
    participants.set_registry_uri(reg.uri);
    CHECK(out.open_logs(outcome));

    SimulationControllerOptions ctrl_opts;
    ctrl_opts.participant_name = std::string(config::kControllerName);
    ctrl_opts.registry_uri = reg.uri;
    ctrl_opts.required_participants = {"Base", "Target"};
    ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
    ctrl_opts.autonomous_participants = true;
    SimulationController controller(std::move(ctrl_opts));
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    controller.set_before_stop([&] {
        control.hub().mark_run_ending();
        std::unique_ptr<InteractiveEcu> b;
        std::unique_ptr<InteractiveEcu> t;
        {
            const std::lock_guard lock(ecu_mutex);
            b = std::move(base_ecu);
            t = std::move(target_ecu);
        }
        if (b || t)
        {
            shutdown_stopper = std::thread([b = std::move(b), t = std::move(t)]() mutable {
                if (t)
                {
                    t->stop();
                }
                if (b)
                {
                    b->stop();
                }
            });
        }
    });
    controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
    controls.set_time_lock({});
    runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
    samples.tap(
        control.hub(), 10ms, [&] { return controller.runtime().now(); }, /*tap_events=*/false,
        /*tap_generations=*/false, /*scenario_lifecycle=*/true);
    controller.guard_from(SimTime{});
    scenario_runner.prepare(10ms);

    CHECK(participants.start_children(reg.uri, RunParticipants::Which::Others));
    {
        const std::lock_guard lock(ecu_mutex);
        base_ecu = std::make_unique<InteractiveEcu>("Base", reg.uri, true, 10ms, 0);
        target_ecu = std::make_unique<InteractiveEcu>("Target", reg.uri, true, 10ms, 20);
        base_ecu->start_async();
        target_ecu->start_async();
    }

    controls.set_phase(Phase::Waiting);
    CHECK(start.wait_for_start(controller, transport));
    scenario_runner.start(controller, outcome);
    const RunWatch::Watched watched = watch.watch(controller, &transport);
    const int interrupts = watch.settle(controller, watched);
    std::exception_ptr teardown_err;
    // The dummy process_helper children are not SIL Kit participants, so skip the ran=true
    // self-exit wait and signal/reap them directly via end_children(false, ...).
    participants.end_children(/*ran=*/false, interrupts, teardown_err);
    CHECK(!teardown_err);

    if (target_stopper.joinable())
    {
        target_stopper.join();
    }
    if (shutdown_stopper.joinable())
    {
        shutdown_stopper.join();
    }
    {
        const std::lock_guard lock(ecu_mutex);
        target_ecu.reset();
        base_ecu.reset();
    }
    samples.untap();

    CHECK(watched.for_scenario);
    CHECK(outcome.scenario.result.has_value());
    CHECK(outcome.scenario.result->status == ScenarioStatus::Passed);
    CHECK_EQ(target_starts.load(), 2);
    CHECK(outcome.scenario.timeline_record != nullptr);

    int target_gens = 0;
    for (const auto& pg : outcome.scenario.timeline_record->peer_generations())
    {
        if (pg.participant == "Target")
        {
            ++target_gens;
            if (pg.generation == 1)
            {
                CHECK(pg.first_step_origin == "zero");
            }
            else if (pg.generation == 2)
            {
                CHECK(pg.first_step_origin == "unknown");
                CHECK(pg.first_step.has_value());
                CHECK(*pg.first_step > SimTime{0ms});
            }
        }
    }
    CHECK_EQ(target_gens, 2);
}

TEST_CASE(scenario_peer_watch_rejects_stopping_last_live_ecu_and_handover_on_global_stop)
{
    // Part A: Stopping the sole live virtual ECU is rejected by RunWatch with PermissionDenied -> scenario-peer fail.
    {
        InProcessRegistry reg;
        auto vars = std::vector<control::VariableInfo>{
            make_var("u", control::ValueType::Integer, control::Causality::Input),
            make_var("y", control::ValueType::Integer, control::Causality::Output),
        };
        RunPlan plan;
        plan.autonomous_batch_start = true;
        plan.timing.time_step_ms = 10;
        plan.timing.late_tolerance_ms = 10;
        plan.poll = 5ms;
        plan.start_timeout_ms = static_cast<std::int64_t>(scaled_timeout(10s).count());
        plan.stop_timeout_ms = static_cast<std::int64_t>(scaled_timeout(10s).count());
        plan.check.file = "sim.yaml";
        plan.check.config.emplace();
        plan.check.config->participants.push_back(make_ecu_config("Solo", true, helper_wait_stdin_cmd("solo-ready")));
        plan.check.participants.push_back(make_ecu_result("Solo", 10ms, vars));
        plan.members.resize(1);
        plan.members[0].sample_every_step = true;

        const auto catalog = scenario_catalog(plan.check, true);
        auto parsed = read_scenario("vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 10\n    stop: Solo\n", catalog);
        CHECK(parsed.scenario.has_value());
        plan.scenario_check.emplace();
        plan.scenario_check->file = "solo.yaml";
        plan.scenario_check->scenario = std::move(parsed.scenario);

        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops, false, RunControls::Observers{}, /*scenario=*/true);
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, plan.scenario(), controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput out(ctx);
        RunControl control(ctx, out);
        RunSamples samples({"Solo"}, TrafficPlan{});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, out, outcome, std::filesystem::current_path());
        RunNotes notes(ctx, participants);
        RunScenario scenario_runner(ctx, out, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunFaultSimulator fault_sim(ctx, out);
        RunStart start(ctx, out, control, notes, scenario_runner, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);
        RunWatch watch(ctx, out, notes, samples, scenario_runner, recorder, can_recorder, start, participants, fault_sim,
                       outcome, {}, &control.hub());

        outcome.setup.registry_uri = reg.uri;
        participants.set_registry_uri(reg.uri);
        CHECK(out.open_logs(outcome));

        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Solo"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        std::mutex ecu_mutex;
        std::unique_ptr<InteractiveEcu> solo_ecu;
        std::thread shutdown_stopper;
        controller.set_before_stop([&] {
            control.hub().mark_run_ending();
            std::unique_ptr<InteractiveEcu> s;
            {
                const std::lock_guard lock(ecu_mutex);
                s = std::move(solo_ecu);
            }
            if (s)
            {
                shutdown_stopper = std::thread([s = std::move(s)]() mutable { s->stop(); });
            }
        });
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        controls.set_time_lock({});
        runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
        samples.tap(control.hub(), 10ms, [&] { return controller.runtime().now(); }, false, false, true);
        controller.guard_from(SimTime{});
        scenario_runner.prepare(10ms);

        CHECK(participants.start_children(reg.uri, RunParticipants::Which::Others));
        {
            const std::lock_guard lock(ecu_mutex);
            solo_ecu = std::make_unique<InteractiveEcu>("Solo", reg.uri, true, 10ms, 0);
            solo_ecu->start_async();
        }

        controls.set_phase(Phase::Waiting);
        CHECK(start.wait_for_start(controller, transport));
        scenario_runner.start(controller, outcome);
        const RunWatch::Watched watched = watch.watch(controller, &transport);
        const int interrupts = watch.settle(controller, watched);
        std::exception_ptr err;
        participants.end_children(/*ran=*/false, interrupts, err);
        CHECK(!err);
        if (shutdown_stopper.joinable())
        {
            shutdown_stopper.join();
        }
        {
            const std::lock_guard lock(ecu_mutex);
            solo_ecu.reset();
        }
        samples.untap();

        CHECK(watched.for_scenario);
        CHECK(outcome.scenario.result.has_value());
        CHECK(outcome.scenario.result->status == ScenarioStatus::Failed);
        CHECK(outcome.scenario.result->steps[0].code == "scenario-peer");
        CHECK(outcome.scenario.result->steps[0].message.find("last live virtual ECU") != std::string::npos);
    }

    // Part B: Global Stop during an active private mid-run start hands over cleanly with exact-once completion.
    {
        InProcessRegistry reg;
        auto vars = std::vector<control::VariableInfo>{
            make_var("u", control::ValueType::Integer, control::Causality::Input),
            make_var("y", control::ValueType::Integer, control::Causality::Output),
        };
        RunPlan plan;
        plan.autonomous_batch_start = true;
        plan.timing.time_step_ms = 10;
        plan.timing.late_tolerance_ms = 10;
        plan.poll = 5ms;
        plan.start_timeout_ms = static_cast<std::int64_t>(scaled_timeout(15s).count());
        plan.stop_timeout_ms = static_cast<std::int64_t>(scaled_timeout(10s).count());
        plan.check.file = "sim.yaml";
        plan.check.config.emplace();
        plan.check.config->participants.push_back(make_ecu_config("Base", true, helper_wait_stdin_cmd("base-ready")));
        plan.check.participants.push_back(make_ecu_result("Base", 10ms, vars));
        plan.check.config->participants.push_back(
            make_ecu_config("Standby", false, helper_wait_stdin_cmd("standby-never-joins")));
        plan.check.participants.push_back(make_ecu_result("Standby", 10ms, vars));
        plan.members.resize(2);

        const auto catalog = scenario_catalog(plan.check, true);
        auto parsed = read_scenario("vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 10\n    start: Standby\n", catalog);
        CHECK(parsed.scenario.has_value());
        plan.scenario_check.emplace();
        plan.scenario_check->file = "handover.yaml";
        plan.scenario_check->scenario = std::move(parsed.scenario);

        RunObservers observers;
        PeerStartRequest req;
        req.participant = "Standby";
        req.effective_participant = plan.config().participants[1];
        req.result = plan.check.participants[1];
        req.mapped_variables =
            config::SeenEcu(plan.config().participants[1], *plan.check.participants[1].ecu).variables();
        observers.scenario_starts.push_back(std::move(req));

        StopRequests stops;
        RunControls controls(stops, false, RunControls::Observers{}, /*scenario=*/true);
        HookEvents events;
        events.on_started = [&](const std::string& name) {
            if (name == "Standby")
            {
                stops.request(stop_source::kStopCommand);
            }
        };

        RunContext ctx{plan.config(), plan.check, plan, observers, &events, plan.scenario(), controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput out(ctx);
        RunControl control(ctx, out);
        RunSamples samples({"Base", "Standby"}, TrafficPlan{});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, out, outcome, std::filesystem::current_path());
        RunNotes notes(ctx, participants);
        RunScenario scenario_runner(ctx, out, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunFaultSimulator fault_sim(ctx, out);
        RunStart start(ctx, out, control, notes, scenario_runner, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);
        RunWatch watch(ctx, out, notes, samples, scenario_runner, recorder, can_recorder, start, participants, fault_sim,
                       outcome, {}, &control.hub());

        outcome.setup.registry_uri = reg.uri;
        participants.set_registry_uri(reg.uri);
        CHECK(out.open_logs(outcome));

        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Base"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        std::mutex ecu_mutex;
        std::unique_ptr<InteractiveEcu> base_ecu;
        std::thread shutdown_stopper;
        controller.set_before_stop([&] {
            control.hub().mark_run_ending();
            std::unique_ptr<InteractiveEcu> b;
            {
                const std::lock_guard lock(ecu_mutex);
                b = std::move(base_ecu);
            }
            if (b)
            {
                shutdown_stopper = std::thread([b = std::move(b)]() mutable { b->stop(); });
            }
        });
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        controls.set_time_lock({});
        runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
        samples.tap(control.hub(), 10ms, [&] { return controller.runtime().now(); }, false, false, true);
        controller.guard_from(SimTime{});
        scenario_runner.prepare(10ms);

        CHECK(participants.start_children(reg.uri, RunParticipants::Which::Others));
        {
            const std::lock_guard lock(ecu_mutex);
            base_ecu = std::make_unique<InteractiveEcu>("Base", reg.uri, true, 10ms, 0);
            base_ecu->start_async();
        }

        controls.set_phase(Phase::Waiting);
        CHECK(start.wait_for_start(controller, transport));
        scenario_runner.start(controller, outcome);
        const RunWatch::Watched watched = watch.watch(controller, &transport);
        const int interrupts = watch.settle(controller, watched);
        std::exception_ptr err;
        participants.end_children(/*ran=*/false, interrupts, err);
        CHECK(!err);
        if (shutdown_stopper.joinable())
        {
            shutdown_stopper.join();
        }
        {
            const std::lock_guard lock(ecu_mutex);
            base_ecu.reset();
        }
        samples.untap();

        CHECK(!watched.for_scenario);
        CHECK(watched.result.end == WatchEnd::Interrupted);
        CHECK(outcome.scenario.result.has_value());
        CHECK(outcome.scenario.result->status == ScenarioStatus::Incomplete);
        CHECK(!participants.has_active_peer_op());
    }
}

TEST_CASE(scenario_peer_finish_preserves_late_action_failure_and_ignores_late_success)
{
    const auto run_case = [](bool deliver_failure, bool watch_failed) {
        const std::string yaml = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    start: Target\n";
        ValidationHarness h(yaml, /*with_timeline=*/true, /*with_record_only=*/false,
                            /*target_initially_enabled=*/false);
        h.samples.tap(h.control.hub(), 10ms, [] { return SimTime{0ms}; }, false, false, /*scenario_lifecycle=*/true);

        const auto base_v = make_var("x", control::ValueType::Integer, control::Causality::Output);
        const auto base_conn =
            h.control.hub().agent_connected(make_hello("Base", "base-1", 10ms, {base_v}), h.base_link);
        h.control.hub().agent_values(base_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{1}}});

        InProcessRegistry reg;
        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Stepper"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(h.control.hub(), controller.runtime());

        h.scenario_runner.begin(transport, [] { return false; });
        h.scenario_runner.start(controller, h.outcome);
        controller.guard_from(SimTime{});
        DummyStepper stepper(reg.uri);
        std::thread start_thread([&] {
        try
        {
            controller.start(scaled_timeout(15s));
        }
        catch (const std::exception&)
        {
        }
    });

        DroppedPeerOp pending;
        CHECK(eventually([&] {
            pending = h.scenario_runner.take_action();
            return pending.start.has_value();
        }, scaled_timeout(10s)));

        h.stops.request(stop_source::kStopCommand);
        controller.abort();
        stepper.stop();
        start_thread.join();

        PeerStartOutcome out;
        out.decision.participant = "Target";
        if (deliver_failure)
        {
            out.completion = PeerStartCompletion::Failed;
            out.decision.accepted = true;
            out.detail = "late spawn failure";
        }
        else
        {
            const auto target_v = make_var("y", control::ValueType::Integer, control::Causality::Output, true);
            const auto conn =
                h.control.hub().agent_connected(make_hello("Target", "t-late-ok", 10ms, {target_v}), h.target_link);
            h.control.hub().agent_values(conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{77}}});
            out.completion = PeerStartCompletion::Started;
            out.decision.accepted = true;
            out.connection_id = conn;
            out.incarnation = "t-late-ok";
        }
        pending.start->on_complete(out);

        WatchResult watched;
        watched.end = watch_failed ? WatchEnd::Failed : WatchEnd::Interrupted;
        h.scenario_runner.finish(controller, watched, /*for_scenario=*/false, h.outcome);
        h.samples.untap();
        return std::move(h.outcome);
    };

    // Late ActionStatus::Failed completed right before shutdown is preserved even through superseded().
    {
        auto outcome = run_case(/*deliver_failure=*/true, /*watch_failed=*/true);
        CHECK(outcome.scenario.result.has_value());
        CHECK(outcome.scenario.result->status == ScenarioStatus::Failed);
        CHECK(outcome.scenario.result->steps[0].code == "scenario-peer");
        CHECK(outcome.scenario.result->steps[0].message == "late spawn failure");
    }

    // Late ActionStatus::Succeeded arriving after operator stop is NOT approved during cut_short().
    {
        auto outcome = run_case(/*deliver_failure=*/false, /*watch_failed=*/false);
        CHECK(outcome.scenario.result.has_value());
        CHECK(outcome.scenario.result->status == ScenarioStatus::Incomplete);
        CHECK(outcome.scenario.result->steps[0].status == StepStatus::Unfinished);
        CHECK(outcome.scenario.timeline_record != nullptr);
        for (const auto& pg : outcome.scenario.timeline_record->peer_generations())
        {
            CHECK(pg.participant != "Target");
        }
    }
}

TEST_CASE(scenario_peer_no_premature_commit_on_stop_stop_at_and_terminal_start)
{
    const auto good_target_vars = [] {
        return std::vector<control::VariableInfo>{
            make_var("u", control::ValueType::Integer, control::Causality::Input),
            make_var("y", control::ValueType::Integer, control::Causality::Output, /*reports_avail=*/true),
            make_var("mode", control::ValueType::Enum, control::Causality::Input, false,
                     {control::EnumItem{"off", 0}, control::EnumItem{"on", 1}}),
        };
    };

    // (a) Operator stop arriving before drain(p) with a succeeded start must NOT commit
    // peer_generations_ or early samples.
    {
        const std::string yaml =
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - at_ms: 0\n    start: Target\n"
            "  - expect: { Target.y: 55 }\n    within_ms: 200\n";
        ValidationHarness h(yaml, /*with_timeline=*/true, /*with_record_only=*/false,
                            /*target_initially_enabled=*/false);
        h.samples.tap(h.control.hub(), 10ms, [] { return SimTime{0ms}; }, false, false, /*scenario_lifecycle=*/true);

        const auto base_v = make_var("x", control::ValueType::Integer, control::Causality::Output);
        const auto base_conn =
            h.control.hub().agent_connected(make_hello("Base", "base-1", 10ms, {base_v}), h.base_link);
        h.control.hub().agent_values(base_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{1}}});

        InProcessRegistry reg;
        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Stepper"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(h.control.hub(), controller.runtime());

        h.scenario_runner.begin(transport, [] { return false; });
        h.scenario_runner.start(controller, h.outcome);
        controller.guard_from(SimTime{});
        DummyStepper stepper(reg.uri);
        std::thread start_thread([&] {
            try
            {
                controller.start(scaled_timeout(15s));
            }
            catch (const std::exception&)
            {
            }
        });
        ThreadJoinGuard join_start{start_thread};

        DroppedPeerOp pending;
        CHECK(eventually([&] {
            pending = h.scenario_runner.take_action();
            return pending.start.has_value();
        }, scaled_timeout(10s)));

        // Request operator stop BEFORE delivering Started so run_engine_tick() sees check_stop()
        // before drain(p) and never commits the unapproved start.
        h.stops.request(stop_source::kStopCommand);
        const auto live_conn =
            h.control.hub().agent_connected(make_hello("Target", "t-op-stop", 10ms, good_target_vars()), h.target_link);
        h.control.hub().agent_values(
            live_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{0}, std::int64_t{55}, std::int64_t{0}}});
        PeerStartOutcome started;
        started.completion = PeerStartCompletion::Started;
        started.decision.accepted = true;
        started.decision.participant = "Target";
        started.connection_id = live_conn;
        started.incarnation = "t-op-stop";
        pending.start->on_complete(started);

        controller.abort();
        stepper.stop();
        start_thread.join();

        WatchResult watched;
        watched.end = WatchEnd::Interrupted;
        h.scenario_runner.finish(controller, watched, /*for_scenario=*/false, h.outcome);
        h.samples.untap();

        CHECK(h.outcome.scenario.result.has_value());
        CHECK(h.outcome.scenario.result->status == ScenarioStatus::Incomplete);
        CHECK(h.outcome.scenario.result->steps[0].status == StepStatus::Unfinished);
        CHECK(h.outcome.scenario.timeline_record != nullptr);
        for (const auto& pg : h.outcome.scenario.timeline_record->peer_generations())
        {
            CHECK(pg.participant != "Target");
        }
        for (const auto& series : h.outcome.scenario.timeline_record->series())
        {
            if (series.sampled)
            {
                CHECK_EQ(series.sample_count, 0U);
            }
        }
    }

    // (b) stop_at_ms finalization with a late-succeeded start must NOT commit peer_generations_ or early samples.
    {
        const std::string yaml =
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - at_ms: 0\n    start: Target\n"
            "  - expect: { Target.y: 55 }\n    within_ms: 200\n";
        ValidationHarness h(yaml, /*with_timeline=*/true, /*with_record_only=*/false,
                            /*target_initially_enabled=*/false);
        h.plan.stop_at_ms = 20;
        h.samples.tap(h.control.hub(), 10ms, [] { return SimTime{10ms}; }, false, false, /*scenario_lifecycle=*/true);

        const auto base_v = make_var("x", control::ValueType::Integer, control::Causality::Output);
        const auto base_conn =
            h.control.hub().agent_connected(make_hello("Base", "base-1", 10ms, {base_v}), h.base_link);
        h.control.hub().agent_values(base_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{1}}});

        InProcessRegistry reg;
        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Stepper"};
        ctrl_opts.stop_at = 20ms;
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(h.control.hub(), controller.runtime());

        h.scenario_runner.begin(transport, [] { return false; });
        h.scenario_runner.start(controller, h.outcome);
        controller.guard_from(SimTime{});
        DummyStepper stepper(reg.uri);
        std::thread start_thread([&] {
            try
            {
                controller.start(scaled_timeout(15s));
            }
            catch (const std::exception&)
            {
            }
        });
        ThreadJoinGuard join_start{start_thread};

        DroppedPeerOp pending;
        CHECK(eventually([&] {
            pending = h.scenario_runner.take_action();
            return pending.start.has_value();
        }, scaled_timeout(10s)));

        // Wait for controller to reach stop_at = 20ms naturally, then stop stepper so Shutdown completes.
        CHECK(eventually([&] { return controller.wall_time_to_stop_at().has_value(); }, scaled_timeout(10s)));
        stepper.stop();
        CHECK(eventually(
            [&] {
                return controller.wait_until_finished(0ms) ==
                       SilKit::Services::Orchestration::ParticipantState::Shutdown;
            },
            scaled_timeout(10s)));
        start_thread.join();

        // Deliver a late Started outcome + early sample right before finish()'s stoppedAt path runs!
        const auto live_conn =
            h.control.hub().agent_connected(make_hello("Target", "t-stop-at", 10ms, good_target_vars()), h.target_link);
        h.control.hub().agent_values(
            live_conn, control::Snapshot{SimTime{10ms}, 1, {std::int64_t{0}, std::int64_t{55}, std::int64_t{0}}});
        PeerStartOutcome started;
        started.completion = PeerStartCompletion::Started;
        started.decision.accepted = true;
        started.decision.participant = "Target";
        started.connection_id = live_conn;
        started.incarnation = "t-stop-at";
        pending.start->on_complete(started);

        WatchResult watched;
        watched.end = WatchEnd::Ended;
        watched.state = SilKit::Services::Orchestration::ParticipantState::Shutdown;
        h.scenario_runner.finish(controller, watched, /*for_scenario=*/false, h.outcome);
        h.samples.untap();

        CHECK(h.outcome.scenario.result.has_value());
        CHECK(h.outcome.scenario.result->status == ScenarioStatus::Incomplete);
        CHECK(h.outcome.scenario.result->steps[0].status == StepStatus::Unfinished);
        CHECK(h.outcome.scenario.timeline_record != nullptr);
        for (const auto& pg : h.outcome.scenario.timeline_record->peer_generations())
        {
            CHECK(pg.participant != "Target");
        }
        for (const auto& series : h.outcome.scenario.timeline_record->series())
        {
            if (series.sampled)
            {
                CHECK_EQ(series.sample_count, 0U);
            }
        }
    }

    // (c) Terminal start step that DOES pass preserves its observed first_step in TimelineRecord.
    {
        const std::string yaml = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    start: Target\n";
        ValidationHarness h(yaml, /*with_timeline=*/true, /*with_record_only=*/false,
                            /*target_initially_enabled=*/false);
        h.samples.tap(h.control.hub(), 10ms, [] { return SimTime{0ms}; }, false, false, /*scenario_lifecycle=*/true);

        const auto base_v = make_var("x", control::ValueType::Integer, control::Causality::Output);
        const auto base_conn =
            h.control.hub().agent_connected(make_hello("Base", "base-1", 10ms, {base_v}), h.base_link);
        h.control.hub().agent_values(base_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{1}}});

        InProcessRegistry reg;
        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Stepper"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(h.control.hub(), controller.runtime());

        h.scenario_runner.begin(transport, [] { return false; });
        h.scenario_runner.start(controller, h.outcome);
        controller.guard_from(SimTime{});
        DummyStepper stepper(reg.uri);
        std::thread start_thread([&] {
            try
            {
                controller.start(scaled_timeout(15s));
            }
            catch (const std::exception&)
            {
            }
        });
        ThreadJoinGuard join_start{start_thread};

        DroppedPeerOp pending;
        CHECK(eventually([&] {
            pending = h.scenario_runner.take_action();
            return pending.start.has_value();
        }, scaled_timeout(10s)));

        const auto live_conn =
            h.control.hub().agent_connected(make_hello("Target", "t-term-ok", 10ms, good_target_vars()), h.target_link);
        // Emit sequence==1 at 0ms (within terminal step cutoff) before completing Started.
        h.control.hub().agent_values(
            live_conn, control::Snapshot{SimTime{0ms}, 1, {std::int64_t{0}, std::int64_t{12}, std::int64_t{0}}});
        PeerStartOutcome started;
        started.completion = PeerStartCompletion::Started;
        started.decision.accepted = true;
        started.decision.participant = "Target";
        started.connection_id = live_conn;
        started.incarnation = "t-term-ok";
        pending.start->on_complete(started);

        CHECK(eventually([&] { return h.scenario_runner.over(); }, scaled_timeout(10s)));
        controller.abort();
        stepper.stop();
        start_thread.join();

        WatchResult watched;
        watched.end = WatchEnd::Interrupted;
        h.scenario_runner.finish(controller, watched, /*for_scenario=*/true, h.outcome);
        h.samples.untap();

        CHECK(h.outcome.scenario.result.has_value());
        CHECK(h.outcome.scenario.result->status == ScenarioStatus::Passed);
        CHECK(h.outcome.scenario.result->steps[0].status == StepStatus::Passed);
        CHECK(h.outcome.scenario.timeline_record != nullptr);
        bool saw_target = false;
        for (const auto& pg : h.outcome.scenario.timeline_record->peer_generations())
        {
            if (pg.participant == "Target")
            {
                saw_target = true;
                CHECK_EQ(pg.generation, 1U);
                CHECK(pg.first_step_origin == "unknown");
                CHECK(pg.first_step == std::optional<SimTime>(SimTime{0ms}));
            }
        }
        CHECK(saw_target);
    }
}

TEST_CASE(scenario_peer_stop_submission_forwards_crashed_tracked_peer_and_rejects_untracked)
{
    const auto good_target_vars = [] {
        return std::vector<control::VariableInfo>{
            make_var("u", control::ValueType::Integer, control::Causality::Input),
            make_var("y", control::ValueType::Integer, control::Causality::Output, /*reports_avail=*/true),
            make_var("mode", control::ValueType::Enum, control::Causality::Input, false,
                     {control::EnumItem{"off", 0}, control::EnumItem{"on", 1}}),
        };
    };

    // (a) Tracked peer disconnects (crashes) right before stop submission -> peer_action(Stop, true)
    // forwards tracked (connection_id, incarnation) to RunWatch, where PrecedingFault maps to
    // Cancelled and yields cleanly to participant-failed through superseded().
    {
        const std::string yaml = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 10\n    stop: Target\n";
        ValidationHarness h(yaml, /*with_timeline=*/false, /*with_record_only=*/false,
                            /*target_initially_enabled=*/true);
        h.samples.tap(h.control.hub(), 10ms, [] { return SimTime{0ms}; }, false, false, /*scenario_lifecycle=*/true);

        const auto base_v = make_var("x", control::ValueType::Integer, control::Causality::Output);
        static_cast<void>(h.control.hub().agent_connected(make_hello("Base", "base-1", 10ms, {base_v}), h.base_link));
        const auto target_conn =
            h.control.hub().agent_connected(make_hello("Target", "target-1", 10ms, good_target_vars()), h.target_link);

        InProcessRegistry reg;
        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Stepper"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(h.control.hub(), controller.runtime());

        h.scenario_runner.begin(transport, [] { return false; });

        // Simulate Target crashing on Hub before step 0 (at_ms: 10, stop: Target) submits.
        h.control.hub().agent_disconnected(target_conn);

        h.scenario_runner.start(controller, h.outcome);
        controller.guard_from(SimTime{});
        DummyStepper stepper(reg.uri);
        std::thread start_thread([&] {
            try
            {
                controller.start(scaled_timeout(15s));
            }
            catch (const std::exception&)
            {
            }
        });
        ThreadJoinGuard join_start{start_thread};

        DroppedPeerOp pending;
        CHECK(eventually([&] {
            pending = h.scenario_runner.take_action();
            return pending.stop.has_value();
        }, scaled_timeout(10s)));
        CHECK(pending.stop->participant == "Target");
        CHECK_EQ(pending.stop->connection_id, target_conn);
        CHECK(pending.stop->incarnation == "target-1");

        // RunWatch classifies the crashed peer as PrecedingFault -> Cancelled.
        notify_peer_stop_rejected(std::move(*pending.stop), PeerStopRejection::PrecedingFault,
                                  "required participant 'Target' already left the simulation");
        CHECK(eventually([&] { return h.scenario_runner.over(); }, scaled_timeout(10s)));

        controller.abort();
        stepper.stop();
        start_thread.join();

        WatchResult watched;
        watched.end = WatchEnd::Failed;
        h.scenario_runner.finish(controller, watched, /*for_scenario=*/false, h.outcome);
        h.samples.untap();

        CHECK(h.outcome.scenario.result.has_value());
        CHECK(h.outcome.scenario.result->status == ScenarioStatus::Incomplete);
        CHECK(h.outcome.scenario.result->steps[0].code.empty());
    }

    // (b) Untracked / standby / already-stopped peer at stop submission still fails immediately
    // with scenario-peer without forwarding to RunWatch.
    {
        const std::string yaml = "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    stop: Target\n";
        ValidationHarness h(yaml, /*with_timeline=*/false, /*with_record_only=*/false,
                            /*target_initially_enabled=*/false);
        h.samples.tap(h.control.hub(), 10ms, [] { return SimTime{0ms}; }, false, false, /*scenario_lifecycle=*/true);

        const auto base_v = make_var("x", control::ValueType::Integer, control::Causality::Output);
        static_cast<void>(h.control.hub().agent_connected(make_hello("Base", "base-1", 10ms, {base_v}), h.base_link));

        InProcessRegistry reg;
        SimulationControllerOptions ctrl_opts;
        ctrl_opts.participant_name = std::string(config::kControllerName);
        ctrl_opts.registry_uri = reg.uri;
        ctrl_opts.required_participants = {"Stepper"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms, .late_tolerance = 10ms};
        ctrl_opts.autonomous_participants = true;
        SimulationController controller(std::move(ctrl_opts));
        control_silkit::HubTransport transport(h.control.hub(), controller.runtime());

        h.scenario_runner.begin(transport, [] { return false; });
        h.scenario_runner.start(controller, h.outcome);
        controller.guard_from(SimTime{});
        DummyStepper stepper(reg.uri);
        std::thread start_thread([&] {
            try
            {
                controller.start(scaled_timeout(15s));
            }
            catch (const std::exception&)
            {
            }
        });
        ThreadJoinGuard join_start{start_thread};

        CHECK(eventually([&] { return h.scenario_runner.over(); }, scaled_timeout(10s)));
        CHECK(!h.scenario_runner.has_pending_action());

        controller.abort();
        stepper.stop();
        start_thread.join();

        WatchResult watched;
        watched.end = WatchEnd::Interrupted;
        h.scenario_runner.finish(controller, watched, /*for_scenario=*/true, h.outcome);
        h.samples.untap();

        CHECK(h.outcome.scenario.result.has_value());
        CHECK(h.outcome.scenario.result->status == ScenarioStatus::Failed);
        CHECK(h.outcome.scenario.result->steps[0].code == "scenario-peer");
        CHECK(h.outcome.scenario.result->steps[0].message.find("is not running") != std::string::npos);
    }
}

