// SPDX-License-Identifier: MIT
//
// In-process unit tests for dynamic scenario alignment-wait pre-start re-validation
// (sample_period drift -> scenario-not-observed, step drift -> scenario-peer-step,
// schema drift -> scenario-peer-schema, overflow -> scenario-time-overflow,
// connection generation change -> scenario-peer-reconnected),
// zero-write guarantees, exclusion release, and RunOutcome failure preservation
// across subsequent passing dynamic scenarios.
#include "run_support.hpp"
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "run_can_recorder.hpp"
#include "run_control.hpp"
#include "run_output.hpp"
#include "run_scenario.hpp"
#include "time_commands_internal.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/config/IParticipantConfiguration.hpp>
#include <silkit/services/pubsub/all.hpp>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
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
using namespace vehicle_sil::runner::test::run_support;

struct RecordedDynamicEvents final : RunEvents
{
    std::mutex mutex;
    std::condition_variable cv;
    std::vector<std::pair<std::uint64_t, ScenarioRun>> results;

    void registry(const std::string&) override {}
    void control_server(const std::string&, bool, bool) override {}
    void participant(const std::string&, ParticipantState) override {}
    void participant_not_started(const std::string&, const std::string&) override {}
    void participant_failed(const std::string&, std::string_view, const std::string&) override {}
    void participant_started(const std::string&, long, const std::vector<std::string>&, const std::string&) override {}
    void participant_ended(const std::string&, const process::ExitStatus&) override {}
    void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&, const std::string&,
                            const std::vector<std::pair<std::string, std::string>>&) override
    {
    }
    void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
    void scenario_step(const ScenarioStepRun&) override {}
    void dynamic_scenario_result(std::uint64_t scenario_id, const ScenarioRun& result) override
    {
        {
            const std::lock_guard lock(mutex);
            results.emplace_back(scenario_id, result);
        }
        cv.notify_all();
    }
    void log(const std::string&, const std::string&) override {}
    void can_status(std::string_view, const std::vector<std::string>&) override {}
    void can_batch(const std::vector<std::string>&, std::span<const CapturedCanFrame>) override {}
    void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                     const std::vector<std::pair<std::string, std::uint64_t>>&) override
    {
    }
    void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
    void finding(const std::string&, const Finding&) override {}
    void time(const TimeEvent&) override {}
    [[nodiscard]] std::size_t waiting_events() const override { return 0; }

    std::optional<ScenarioRun> wait_result(std::uint64_t scenario_id, std::chrono::milliseconds timeout)
    {
        std::unique_lock lock(mutex);
        const bool ok = cv.wait_for(lock, timeout, [&] {
            for (const auto& [id, _] : results)
            {
                if (id == scenario_id)
                {
                    return true;
                }
            }
            return false;
        });
        if (!ok)
        {
            return std::nullopt;
        }
        for (const auto& [id, run] : results)
        {
            if (id == scenario_id)
            {
                return run;
            }
        }
        return std::nullopt;
    }
};

/// Minimal autonomous SIL Kit control wire peer for simulating live reconnection with altered
/// incarnation, sample_period, step, or schema during a dynamic scenario's alignment wait.
struct ReconnectingWirePeer
{
    static constexpr const char* kMediaType = "application/vnd.vehicle-sil.control";
    static constexpr const char* kHelloTopic = "vehicle_sil.control.hello";
    static constexpr const char* kStepTopic = "vehicle_sil.control.step";
    static constexpr const char* kSubmittedTopic = "vehicle_sil.control.submitted";
    static constexpr const char* kCommandTopic = "vehicle_sil.control.command";

    std::unique_ptr<SilKit::IParticipant> participant;
    SilKit::Services::PubSub::IDataPublisher* hello_pub = nullptr;
    SilKit::Services::PubSub::IDataPublisher* step_pub = nullptr;
    SilKit::Services::PubSub::IDataPublisher* submitted_pub = nullptr;
    std::atomic<std::uint64_t> active_session{0};
    std::atomic<int> commands_received{0};
    std::atomic<int> body_commands_received{0};
    std::mutex sessions_mutex;
    std::vector<std::uint64_t> owned_sessions;

    ReconnectingWirePeer(const std::string& silkit_name, const std::string& registry_uri)
    {
        participant = SilKit::CreateParticipant(
            SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(registry_uri)),
            silkit_name, registry_uri);
        hello_pub = participant->CreateDataPublisher(kHelloTopic, {kHelloTopic, kMediaType}, 1);
        step_pub = participant->CreateDataPublisher(kStepTopic, {kStepTopic, kMediaType}, 0);
        submitted_pub = participant->CreateDataPublisher(kSubmittedTopic, {kSubmittedTopic, kMediaType}, 0);
        participant->CreateDataSubscriber(
            kCommandTopic, {kCommandTopic, kMediaType},
            [this](SilKit::Services::PubSub::IDataSubscriber*, const SilKit::Services::PubSub::DataMessageEvent& ev) {
                const auto msg = control::wire::addressed({ev.data.data(), ev.data.size()});
                if (!msg)
                {
                    return;
                }
                if (msg->kind == control::wire::Kind::Probe &&
                    msg->session == active_session.load(std::memory_order_acquire))
                {
                    control::wire::Bytes bytes;
                    control::wire::encode_session(control::wire::Kind::Ready, msg->session, bytes);
                    submitted_pub->Publish({bytes.data(), bytes.size()});
                }
                else if (msg->kind == control::wire::Kind::Command)
                {
                    commands_received.fetch_add(1, std::memory_order_acq_rel);
                    const std::lock_guard lock(sessions_mutex);
                    if (std::find(owned_sessions.begin(), owned_sessions.end(), msg->session) != owned_sessions.end())
                    {
                        body_commands_received.fetch_add(1, std::memory_order_acq_rel);
                    }
                }
            });
    }

    void reconnect(std::uint64_t session, SimDuration step, SimDuration sample_period, const std::string& var_name,
                   control::Causality causality = control::Causality::Input)
    {
        {
            const std::lock_guard lock(sessions_mutex);
            owned_sessions.push_back(session);
        }
        active_session.store(session, std::memory_order_release);
        control::wire::Hello h;
        h.participant = "Body";
        h.session = session;
        h.virtual_time = true;
        h.step = step;
        h.sample_period = sample_period;
        control::VariableInfo v;
        v.name = var_name;
        v.type = control::ValueType::Integer;
        v.causality = causality;
        h.schema = {std::move(v)};
        control::wire::Bytes bytes;
        std::string err;
        CHECK(control::wire::encode_hello(h, bytes, err));
        hello_pub->Publish({bytes.data(), bytes.size()});
    }

    void disconnect()
    {
        const std::uint64_t session = active_session.exchange(0, std::memory_order_acq_rel);
        if (session == 0)
        {
            return;
        }
        control::wire::Bytes scratch;
        control::wire::encode_step(session, SimTime{}, /*final=*/true, {}, {}, nullptr, nullptr,
                                   control::wire::kMaxMessageBytes, scratch,
                                   [this](const control::wire::Bytes& msg) {
                                       step_pub->Publish({msg.data(), msg.size()});
                                   });
    }
};

ScenarioCheck make_dynamic_check(std::string file, std::string participant_name, SimDuration ecu_step,
                                 bool include_read, std::optional<std::int64_t> extra_after_ms = std::nullopt)
{
    Scenario sc;
    sc.samples = ScenarioSamples::EveryStep;
    sc.participants.push_back(ScenarioParticipant{participant_name, ecu_step});

    ScenarioVariable lvl;
    lvl.participant = 0;
    lvl.name = "level";
    lvl.source = "level";
    lvl.type = control::ValueType::Integer;
    lvl.text = participant_name + ".level";
    sc.variables.push_back(lvl);

    ScenarioStep w;
    w.kind = StepKind::Set;
    w.line = 3;
    w.text = "set " + lvl.text + " = 7";
    if (extra_after_ms)
    {
        w.after_ms = *extra_after_ms;
    }
    w.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{7}}, lvl.text + " = 7", 3});
    sc.steps.push_back(w);

    if (include_read)
    {
        ScenarioStep ex;
        ex.kind = StepKind::Expect;
        ex.line = 4;
        ex.after_ms = 20;
        ex.text = "expect " + lvl.text + " == 7";
        ScenarioCondition cond;
        cond.variable = 0;
        cond.text = lvl.text + " == 7";
        cond.line = 4;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{7}}, 0.0, std::nullopt});
        ex.conditions.push_back(cond);
        sc.steps.push_back(ex);
    }

    ScenarioCheck chk;
    chk.file = std::move(file);
    chk.steps = sc.steps.size();
    chk.scenario = std::move(sc);
    return chk;
}

ScenarioCheck make_two_peer_parallel_check(std::string file, SimDuration ecu_step)
{
    Scenario sc;
    sc.samples = ScenarioSamples::EveryStep;
    sc.participants.push_back(ScenarioParticipant{"Body", ecu_step});
    sc.participants.push_back(ScenarioParticipant{"Good", ecu_step});

    ScenarioVariable body_lvl;
    body_lvl.participant = 0;
    body_lvl.name = "level";
    body_lvl.source = "level";
    body_lvl.type = control::ValueType::Integer;
    body_lvl.text = "Body.level";
    sc.variables.push_back(body_lvl);

    ScenarioVariable good_lvl;
    good_lvl.participant = 1;
    good_lvl.name = "level";
    good_lvl.source = "level";
    good_lvl.type = control::ValueType::Integer;
    good_lvl.text = "Good.level";
    sc.variables.push_back(good_lvl);

    // Branch 1 writes Good.level at offset 0 ms; Branch 2 writes Body.level at offset 40 ms.
    // Any pre-start failure on Body MUST reject before begin_at() so Good receives 0 writes.
    ScenarioStep b1;
    b1.kind = StepKind::Set;
    b1.line = 4;
    b1.text = "set Good.level = 10";
    b1.writes.push_back(ScenarioWrite{1, control::Value{std::int64_t{10}}, "Good.level = 10", 4});
    sc.steps.push_back(b1);

    ScenarioStep b2;
    b2.kind = StepKind::Set;
    b2.line = 6;
    b2.after_ms = 40;
    b2.text = "set Body.level = 25";
    b2.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{25}}, "Body.level = 25", 6});
    sc.steps.push_back(b2);

    ScenarioParallelGroup grp;
    grp.line = 3;
    grp.first_step = 0;
    grp.step_count = 2;
    grp.length_ms = 40;
    grp.branch_first_steps = {0, 1};
    grp.start_order = {{0, 0}, {40, 1}};
    sc.parallel_groups.push_back(grp);

    ScenarioCheck chk;
    chk.file = std::move(file);
    chk.steps = sc.steps.size();
    chk.scenario = std::move(sc);
    return chk;
}

ScenarioCheck make_good_write_and_output_read_check(std::string file, SimDuration ecu_step)
{
    Scenario sc;
    sc.samples = ScenarioSamples::EveryStep;
    sc.participants.push_back(ScenarioParticipant{"Good", ecu_step});

    ScenarioVariable lvl;
    lvl.participant = 0;
    lvl.name = "level";
    lvl.source = "level";
    lvl.type = control::ValueType::Integer;
    lvl.text = "Good.level";
    sc.variables.push_back(lvl);

    ScenarioVariable status;
    status.participant = 0;
    status.name = "status";
    status.source = "status";
    status.type = control::ValueType::Integer;
    status.text = "Good.status";
    sc.variables.push_back(status);

    ScenarioStep w;
    w.kind = StepKind::Set;
    w.line = 3;
    w.text = "set Good.level = 7";
    w.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{7}}, "Good.level = 7", 3});
    sc.steps.push_back(w);

    // Adjacent check: reading a Causality::Output variable (Good.status) must remain allowed.
    ScenarioStep ex;
    ex.kind = StepKind::Expect;
    ex.line = 4;
    ex.after_ms = 20;
    ex.text = "expect Good.level == 7 and Good.status == 7";
    ScenarioCondition c1;
    c1.variable = 0;
    c1.text = "Good.level == 7";
    c1.line = 4;
    c1.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{7}}, 0.0, std::nullopt});
    ex.conditions.push_back(c1);
    ScenarioCondition c2;
    c2.variable = 1;
    c2.text = "Good.status == 7";
    c2.line = 4;
    c2.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{7}}, 0.0, std::nullopt});
    ex.conditions.push_back(c2);
    sc.steps.push_back(ex);

    ScenarioCheck chk;
    chk.file = std::move(file);
    chk.steps = sc.steps.size();
    chk.scenario = std::move(sc);
    return chk;
}

struct CountingAgentLink final : control::AgentLink
{
    std::atomic<int> sent{0};

    bool send(const control::Command&) override
    {
        sent.fetch_add(1, std::memory_order_acq_rel);
        return true;
    }
};

ScenarioCheck make_good_with_skipped_body_check(std::string file, SimDuration ecu_step)
{
    ScenarioCheck chk = make_good_write_and_output_read_check(std::move(file), ecu_step);
    Scenario& sc = *chk.scenario;
    sc.participants.push_back(ScenarioParticipant{"Body", ecu_step});

    ScenarioVariable body_lvl;
    body_lvl.participant = 1;
    body_lvl.name = "level";
    body_lvl.source = "level";
    body_lvl.type = control::ValueType::Integer;
    body_lvl.text = "Body.level";
    sc.variables.push_back(body_lvl);

    ScenarioStep skipped;
    skipped.kind = StepKind::Set;
    skipped.line = 5;
    skipped.text = "set Body.level = 99";
    skipped.skipped = "skipped unused ECU";
    skipped.writes.push_back(ScenarioWrite{2, control::Value{std::int64_t{99}}, "Body.level = 99", 5});
    sc.steps.push_back(skipped);
    chk.steps = sc.steps.size();
    return chk;
}

} // namespace

TEST_CASE(runner_dynamic_alignment_wait_revalidates_sample_period_schema_and_releases_exclusion)
{
    // Controller step C = 5 ms, ECU step P = 20 ms -> alignment = 20 ms.
    // Submit at unaligned p (p + C not a multiple of 20 ms) so RunScenario enters alignment wait,
    // mutate or reconnect Body during the wait, and verify pre-start rejection with 0 writes,
    // start_at == nullopt, over_at == nullopt, exclusion release, no false rejection on unused
    // ECU reconnect, normal pass when generation is unchanged, and RunOutcome failure retention:
    //  1) Case 1 (coarse sample_period=50ms > 20ms): scenario-not-observed
    //  2) Case 2 (schema drops `level`): scenario-peer-schema
    //  3) Case 3 (live step drifts to 40ms != 20ms): scenario-peer-step
    //  4) Case 4 (step + sample_period both drift to 40ms on EveryStep): scenario-peer-step
    //  5) Case 5 (causality Input -> Output on 2-peer parallel): scenario-peer-schema, 0 writes to Good
    //  6) Case 6 (disconnect during alignment wait on 2-peer parallel): scenario-peer-disconnected
    //  7) Case 7 (pre-alignment disconnect while paused at unaligned p): immediate fail, no time advance
    //  8) Case 8 (time overflow past kMaxMillis): scenario-time-overflow
    //  9) Case 9 (new incarnation with identical schema/step/period on 2-peer parallel): scenario-peer-reconnected
    // 10) Case 10 (same incarnation, only connection_id changed on 2-peer parallel): scenario-peer-reconnected
    // 11) Case 11 (skewed Call 1 on aligned start, advanced==false, peer!=link connection_id): scenario-peer-disconnected
    // 12) Case 12 (skewed Call 2 with drifted step=40ms on Hub while link stays at 20ms): scenario-peer-step
    // 13) Case 13 (unused/skipped-only Body reconnects with drifted step & dropped var): passes without false reject
    // 14) Case 14 (unchanged generation across alignment wait): passes; assess_run retains all prior errors.
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    for (const char* name : {"Body", "Good"})
    {
        ParticipantConfig cfg;
        cfg.name = name;
        cfg.manual = true;
        cfg.describe = true;
        check.config->participants.push_back(cfg);
        ParticipantResult res;
        res.status = ParticipantStatus::Described;
        res.ecu.emplace();
        res.ecu->description.step = 20ms;
        res.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
        check.participants.push_back(res);
    }

    RunChoices choices;
    choices.allow_scenarios = true;
    choices.start_paused = false;
    RunPlan plan = plan_run(check, nullptr, ".", choices);
    plan.timing.time_step_ms = 5;
    plan.allow_scenarios = true;

    std::atomic<int> prepared_kind{0};
    RunObservers observers;
    observers.prepare_dynamic_scenario = [&](const DynamicScenarioRequest& req, std::int64_t,
                                             std::optional<std::int64_t>) -> PreparedDynamicScenario {
        PreparedDynamicScenario out;
        out.findings_file = req.scenario.empty() ? "<inline>" : req.scenario;
        const int kind = prepared_kind.load();
        if (kind == 1)
        {
            out.check = make_dynamic_check("dyn_not_obs.yaml", "Body", 20ms, /*include_read=*/true);
        }
        else if (kind == 2)
        {
            out.check = make_dynamic_check("dyn_schema.yaml", "Body", 20ms, /*include_read=*/false);
        }
        else if (kind == 3)
        {
            out.check = make_dynamic_check("dyn_step.yaml", "Body", 20ms, /*include_read=*/false);
        }
        else if (kind == 4)
        {
            out.check = make_dynamic_check("dyn_step_read.yaml", "Body", 20ms, /*include_read=*/true);
        }
        else if (kind == 5)
        {
            out.check = make_two_peer_parallel_check("dyn_causality.yaml", 20ms);
        }
        else if (kind == 6)
        {
            out.check = make_two_peer_parallel_check("dyn_disconnect.yaml", 20ms);
        }
        else if (kind == 7)
        {
            out.check = make_dynamic_check("dyn_overflow.yaml", "Body", 20ms, /*include_read=*/false,
                                           /*extra_after_ms=*/config::kMaxMillis);
        }
        else if (kind == 8)
        {
            out.check = make_two_peer_parallel_check("dyn_reconnect_incarnation.yaml", 20ms);
        }
        else if (kind == 9)
        {
            out.check = make_two_peer_parallel_check("dyn_reconnect_conn_id.yaml", 20ms);
        }
        else if (kind == 10)
        {
            out.check = make_good_with_skipped_body_check("dyn_unused_body_reconnect.yaml", 20ms);
        }
        else
        {
            out.check = make_good_write_and_output_read_check("dyn_ok.yaml", 20ms);
        }
        return out;
    };

    RecordedDynamicEvents events;
    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/false,
                         /*allow_scenarios=*/true);
    controls.set_time_lock({});
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({"Body", "Good"}, {}, /*keep_history=*/true);
    RunCanRecorder can_recorder;
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    scenario.prepare(5ms);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = registry.uri;
    ctrlOpts.required_participants = {"Good"};
    ctrlOpts.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
    SimulationController controller(ctrlOpts);
    samples.tap(control.hub(), 5ms, [&] { return controller.time_state().now; });
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    attach_controller(controls.time(), controller, 5, std::nullopt);

    // Real coordinated participant `Good` with real Agent + AgentTransport for passing Case 5.
    ParticipantRuntime good_peer(
        vehicle_sil::unit::coordinated_options("Good", registry.uri, VirtualTimeOptions{20ms, std::nullopt}));
    std::atomic<std::int64_t> good_level{0};
    std::atomic<int> good_writes{0};
    control::AgentOptions good_opts;
    good_opts.sample_period = 0ms;
    control::Agent good_agent(good_opts);
    good_agent.input(
        "level",
        [&good_level]() -> std::int64_t { return good_level.load(); },
        [&good_level, &good_writes](std::int64_t v) {
            good_writes.fetch_add(1);
            good_level.store(v);
        });
    good_agent.output("status", [&good_level]() -> std::int64_t { return good_level.load(); });
    control_silkit::AgentTransportOptions good_topts;
    good_topts.step = 20ms;
    control_silkit::AgentTransport good_transport(good_agent, good_peer, good_topts);
    good_peer.set_step_handler([&](SimTime now, SimDuration) {
        good_agent.on_step_begin(now);
        good_agent.on_step_end(now);
    });

    // Autonomous wire peer impersonating `Body` so we can simulate live reconnections cleanly.
    ReconnectingWirePeer body_wire("BodyWireAgent", registry.uri);

    std::thread good_thread([&] {
        try
        {
            good_peer.start(vehicle_sil::test::scaled_timeout(30s));
        }
        catch (const std::exception&)
        {
        }
    });
    struct Cleanup
    {
        std::function<void()> fn;
        ~Cleanup()
        {
            if (fn)
            {
                fn();
            }
        }
    };
    bool cleaned_up = false;
    Cleanup cleanup{[&] {
        if (cleaned_up)
        {
            return;
        }
        cleaned_up = true;
        try
        {
            controller.stop("done");
        }
        catch (...)
        {
        }
        try
        {
            good_peer.request_stop("done");
        }
        catch (...)
        {
        }
        if (good_thread.joinable())
        {
            good_thread.join();
        }
        try
        {
            good_peer.stop("done");
        }
        catch (...)
        {
        }
        scenario.end();
        samples.untap();
    }};

    controller.start(vehicle_sil::test::scaled_timeout(30s));

    control::ConnectionId body_conn_id = 0;
    const auto wait_body_ready = [&](SimDuration expected_step, SimDuration expected_period,
                                     const std::string& expected_var,
                                     control::Causality expected_causality = control::Causality::Input) {
        return vehicle_sil::unit::eventually(
            [&] {
                bool link_ok = false;
                control::ConnectionId next_conn = 0;
                for (const auto& link : transport.links())
                {
                    if (link.participant == "Body" && link.state == control_silkit::LinkState::Connected && link.ready &&
                        link.step == expected_step && link.sample_period == expected_period &&
                        link.connection_id != body_conn_id)
                    {
                        link_ok = true;
                        next_conn = link.connection_id;
                        break;
                    }
                }
                if (!link_ok)
                {
                    return false;
                }
                for (const auto& p : control.hub().peers())
                {
                    if (p.participant == "Body" && p.connected && p.connection_id == next_conn)
                    {
                        for (const auto& v : p.schema)
                        {
                            if (v.name == expected_var && v.causality == expected_causality)
                            {
                                body_conn_id = next_conn;
                                return true;
                            }
                        }
                    }
                }
                return false;
            },
            vehicle_sil::test::scaled_timeout(15s));
    };
    const auto wait_body_disconnected = [&] {
        return vehicle_sil::unit::eventually(
            [&] {
                for (const auto& p : control.hub().peers())
                {
                    if (p.participant == "Body" && p.connected)
                    {
                        return false;
                    }
                }
                return true;
            },
            vehicle_sil::test::scaled_timeout(15s));
    };

    // Wait for `Good` link ready and initial `Body` wire hello ready.
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& link : transport.links())
            {
                if (link.participant == "Good" && link.state == control_silkit::LinkState::Connected && link.ready)
                {
                    return true;
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));
    body_wire.reconnect(101, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));

    scenario.start_dynamic(controller, transport);

    // Advance to p = 5 ms so p + C = 10 ms (unaligned to 20 ms).
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 5ms && controller.time_state().paused; },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 1: Coarser sample_period reconnection during alignment wait -> scenario-not-observed ---
    prepared_kind.store(1);
    DynamicScenarioRequest req1;
    req1.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req1, "api").accepted);
    CHECK(controls.write_refusal().has_value());

    // Advance one controller step (5ms -> 10ms) to prove pre-alignment validation succeeded and
    // run_dynamic_job is parked inside the alignment-wait loop before mutating Body.
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 10ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    body_wire.reconnect(102, 20ms, 50ms, "level");
    CHECK(wait_body_ready(20ms, 50ms, "level"));

    // Step to p = 15 ms (origin = 20 ms): post-alignment re-validation MUST catch scenario-not-observed with 0 writes!
    controller.step(5ms);
    const auto res1 = events.wait_result(1, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res1.has_value());
    CHECK(res1->status == ScenarioStatus::Failed);
    CHECK(!res1->over_at.has_value());
    CHECK(!res1->start_at.has_value());
    CHECK(res1->code.empty());
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 15ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 2: Schema mismatch (dropped variable) during alignment wait -> scenario-peer-schema, 0 writes ---
    body_wire.reconnect(103, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 25ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(2);
    DynamicScenarioRequest req2;
    req2.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req2, "api").accepted);
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 30ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    body_wire.reconnect(104, 20ms, 0ms, "other");
    CHECK(wait_body_ready(20ms, 0ms, "other"));

    controller.step(5ms);
    const auto res2 = events.wait_result(2, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res2.has_value());
    CHECK(res2->status == ScenarioStatus::Failed);
    CHECK(!res2->start_at.has_value());
    CHECK(!res2->over_at.has_value());
    CHECK(res2->code == "scenario-peer-schema");
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 35ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 3: Peer step drift during alignment wait (write-only) -> scenario-peer-step, 0 writes ---
    body_wire.reconnect(105, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 45ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(3);
    DynamicScenarioRequest req3;
    req3.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req3, "api").accepted);
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 50ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    body_wire.reconnect(106, 40ms, 0ms, "level");
    CHECK(wait_body_ready(40ms, 0ms, "level"));

    controller.step(5ms);
    const auto res3 = events.wait_result(3, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res3.has_value());
    CHECK(res3->status == ScenarioStatus::Failed);
    CHECK(!res3->start_at.has_value());
    CHECK(!res3->over_at.has_value());
    CHECK(res3->code == "scenario-peer-step");
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 55ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 4: Step-period drift (20ms -> 40ms, sample_period = 40ms) on EveryStep read scenario ---
    // MUST classify as scenario-peer-step (NOT scenario-not-observed), start_at == nullopt, 0 writes.
    body_wire.reconnect(107, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 65ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(4);
    DynamicScenarioRequest req4;
    req4.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req4, "api").accepted);
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 70ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    body_wire.reconnect(108, 40ms, 40ms, "level");
    CHECK(wait_body_ready(40ms, 40ms, "level"));

    controller.step(5ms);
    const auto res4 = events.wait_result(4, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res4.has_value());
    CHECK(res4->status == ScenarioStatus::Failed);
    CHECK(!res4->start_at.has_value());
    CHECK(!res4->over_at.has_value());
    CHECK(res4->code == "scenario-peer-step");
    CHECK(!res4->message.empty());
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 75ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 5: Causality drift (Input -> Output) on 2-peer parallel scenario during alignment wait ---
    // MUST reject pre-start with scenario-peer-schema, start_at == nullopt, 0 writes to BOTH Body and Good!
    body_wire.reconnect(109, 20ms, 0ms, "level", control::Causality::Input);
    CHECK(wait_body_ready(20ms, 0ms, "level", control::Causality::Input));
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 85ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(5);
    DynamicScenarioRequest req5;
    req5.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req5, "api").accepted);
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 90ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    body_wire.reconnect(110, 20ms, 0ms, "level", control::Causality::Output);
    CHECK(wait_body_ready(20ms, 0ms, "level", control::Causality::Output));

    controller.step(5ms);
    const auto res5 = events.wait_result(5, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res5.has_value());
    CHECK(res5->status == ScenarioStatus::Failed);
    CHECK(!res5->start_at.has_value());
    CHECK(!res5->over_at.has_value());
    CHECK(res5->code == "scenario-peer-schema");
    CHECK(!res5->message.empty());
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK_EQ(good_writes.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 95ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 6: Peer disconnect during alignment wait on 2-peer parallel scenario ---
    // MUST reject pre-start with scenario-peer-disconnected, start_at == nullopt, 0 writes to Good and Body!
    body_wire.reconnect(111, 20ms, 0ms, "level", control::Causality::Input);
    CHECK(wait_body_ready(20ms, 0ms, "level", control::Causality::Input));
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 105ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(6);
    DynamicScenarioRequest req6;
    req6.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req6, "api").accepted);
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 110ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    body_wire.disconnect();
    CHECK(wait_body_disconnected());

    controller.step(5ms);
    const auto res6 = events.wait_result(6, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res6.has_value());
    CHECK(res6->status == ScenarioStatus::Failed);
    CHECK(!res6->start_at.has_value());
    CHECK(!res6->over_at.has_value());
    CHECK(res6->code == "scenario-peer-disconnected");
    CHECK(!res6->message.empty());
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK_EQ(good_writes.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 115ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 7: Pre-alignment failure while paused at unaligned p (Body already disconnected) ---
    // MUST fail immediately without advancing virtual time, with start_at == nullopt (never candidate origin!).
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 125ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(6);
    DynamicScenarioRequest req7;
    req7.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req7, "api").accepted);

    const auto res7 = events.wait_result(7, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res7.has_value());
    CHECK(res7->status == ScenarioStatus::Failed);
    CHECK(!res7->start_at.has_value());
    CHECK(!res7->over_at.has_value());
    CHECK(res7->code == "scenario-peer-disconnected");
    CHECK(!res7->message.empty());
    CHECK(controller.time_state().now == SimTime{} + 125ms);
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK_EQ(good_writes.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    // --- Case 8: Pre-start scenario-time-overflow -> Failed, start_at == nullopt, over_at == nullopt, 0 writes ---
    body_wire.reconnect(112, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    prepared_kind.store(7);
    DynamicScenarioRequest req8;
    req8.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req8, "api").accepted);

    const auto res8 = events.wait_result(8, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res8.has_value());
    CHECK(res8->status == ScenarioStatus::Failed);
    CHECK(!res8->start_at.has_value());
    CHECK(!res8->over_at.has_value());
    CHECK(res8->code == "scenario-time-overflow");
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK_EQ(good_writes.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    // --- Case 9: Restart during alignment wait with new incarnation & identical schema/period ---
    // Multi-ECU parallel scenario (Body + Good): only Body reconnects with identical step=20ms,
    // sample_period=0ms, and `level` Input schema -> MUST reject pre-start with
    // scenario-peer-reconnected, start_at == nullopt, over_at == nullopt, 0 writes to BOTH Body and Good.
    body_wire.reconnect(113, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(20ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 145ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(8);
    DynamicScenarioRequest req9;
    req9.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req9, "api").accepted);
    CHECK(controls.write_refusal().has_value());
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 150ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    body_wire.reconnect(114, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));

    controller.step(5ms);
    const auto res9 = events.wait_result(9, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res9.has_value());
    CHECK(res9->status == ScenarioStatus::Failed);
    CHECK(!res9->start_at.has_value());
    CHECK(!res9->over_at.has_value());
    CHECK(res9->code == "scenario-peer-reconnected");
    CHECK(res9->message.find("Body") != std::string::npos);
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK_EQ(good_writes.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 155ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 10: Same-incarnation reconnect (only connection_id changes) during alignment wait ---
    // Multi-ECU parallel scenario (Body + Good): Body keeps the exact same incarnation & schema,
    // but Hub assigns a new connection_id -> MUST reject pre-start with scenario-peer-reconnected,
    // start_at == nullopt, over_at == nullopt, 0 writes to BOTH Body (old & new link) and Good.
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 165ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    control::PeerInfo body_before{};
    bool found_body_before = false;
    for (const auto& p : control.hub().peers())
    {
        if (p.participant == "Body" && p.connected)
        {
            body_before = p;
            found_body_before = true;
            break;
        }
    }
    CHECK(found_body_before);
    CHECK(!body_before.incarnation.empty());
    CHECK(body_before.connection_id != 0);

    prepared_kind.store(9);
    DynamicScenarioRequest req10;
    req10.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req10, "api").accepted);
    CHECK(controls.write_refusal().has_value());
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 170ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    auto same_inc_link = std::make_shared<CountingAgentLink>();
    {
        control::PeerHello same_hello;
        same_hello.participant = "Body";
        same_hello.incarnation = body_before.incarnation;
        same_hello.schema = body_before.schema;
        same_hello.virtual_time = body_before.virtual_time;
        same_hello.step = body_before.step;
        same_hello.sample_period = body_before.sample_period;
        const control::ConnectionId new_conn = control.hub().agent_connected(std::move(same_hello), same_inc_link);
        CHECK(new_conn != 0);
        CHECK(new_conn != body_before.connection_id);
        body_conn_id = new_conn;
    }
    {
        bool saw_same_inc_new_conn = false;
        for (const auto& p : control.hub().peers())
        {
            if (p.participant == "Body" && p.connected)
            {
                saw_same_inc_new_conn =
                    (p.incarnation == body_before.incarnation && p.connection_id != body_before.connection_id);
            }
        }
        CHECK(saw_same_inc_new_conn);
    }

    controller.step(5ms);
    const auto res10 = events.wait_result(10, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res10.has_value());
    CHECK(res10->status == ScenarioStatus::Failed);
    CHECK(!res10->start_at.has_value());
    CHECK(!res10->over_at.has_value());
    CHECK(res10->code == "scenario-peer-reconnected");
    CHECK(res10->message.find("Body") != std::string::npos);
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK_EQ(same_inc_link->sent.load(), 0);
    CHECK_EQ(good_writes.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 175ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 11: Torn snapshot on aligned start (advanced == false, peer conn_id != link conn_id) ---
    // At p = 175 ms, p + C = 180 ms is ALREADY aligned (advanced == false). Body's Hub PeerInfo is on
    // the direct same_inc_link (new_conn) while HubTransport::links() still holds the previous link
    // connection_id. Initial validation MUST NOT pair stale link readiness/metadata with the newer Hub
    // connection: reject pre-start with scenario-peer-disconnected and 0 writes to BOTH Good and Body!
    prepared_kind.store(9);
    DynamicScenarioRequest req11;
    req11.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req11, "api").accepted);
    const auto res11 = events.wait_result(11, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res11.has_value());
    CHECK(res11->status == ScenarioStatus::Failed);
    CHECK(!res11->start_at.has_value());
    CHECK(!res11->over_at.has_value());
    CHECK(res11->code == "scenario-peer-disconnected");
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK_EQ(same_inc_link->sent.load(), 0);
    CHECK_EQ(good_writes.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    // --- Case 12: Skewed Call 2 (Hub reconnects with step=40ms while link still reports step=20ms) ---
    // MUST preserve the specific scenario-peer-step diagnostic instead of degrading to
    // scenario-peer-reconnected, with 0 writes to BOTH Good and Body.
    body_wire.reconnect(115, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 185ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(9);
    DynamicScenarioRequest req12;
    req12.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req12, "api").accepted);
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 190ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    auto drifted_skew_link = std::make_shared<CountingAgentLink>();
    {
        control::PeerHello drifted_hello;
        drifted_hello.participant = "Body";
        drifted_hello.incarnation = "skew-step-inc";
        control::VariableInfo v;
        v.name = "level";
        v.type = control::ValueType::Integer;
        v.causality = control::Causality::Input;
        drifted_hello.schema = {std::move(v)};
        drifted_hello.virtual_time = true;
        drifted_hello.step = 40ms;
        drifted_hello.sample_period = 50ms;
        const control::ConnectionId drifted_conn =
            control.hub().agent_connected(std::move(drifted_hello), drifted_skew_link);
        CHECK(drifted_conn != 0);
        body_conn_id = drifted_conn;
    }

    controller.step(5ms);
    const auto res12 = events.wait_result(12, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res12.has_value());
    CHECK(res12->status == ScenarioStatus::Failed);
    CHECK(!res12->start_at.has_value());
    CHECK(!res12->over_at.has_value());
    CHECK(res12->code == "scenario-peer-step");
    CHECK_EQ(body_wire.commands_received.load(), 0);
    CHECK_EQ(drifted_skew_link->sent.load(), 0);
    CHECK_EQ(good_writes.load(), 0);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 195ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 13: Unused / skipped-only ECU reconnects with drifted step & dropped var -> NO false reject ---
    // Body is only referenced by a skipped step (inactive); Good is the sole active ECU and keeps its
    // connection generation unchanged. Reconnecting Body with step=40ms, sample_period=50ms, and a
    // dropped variable (`other` instead of `level`) MUST NOT falsely reject the scenario!
    body_wire.reconnect(116, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 205ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    prepared_kind.store(10);
    DynamicScenarioRequest req13;
    req13.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req13, "api").accepted);
    controller.step(5ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 210ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    body_wire.reconnect(117, 40ms, 50ms, "other");
    CHECK(wait_body_ready(40ms, 50ms, "other"));

    controller.step(40ms);
    const auto res13 = events.wait_result(13, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res13.has_value());
    CHECK(res13->status == ScenarioStatus::Passed);
    CHECK(res13->start_at.has_value());
    CHECK(*res13->start_at == SimTime{} + 220ms);
    CHECK(res13->over_at.has_value());
    CHECK_EQ(body_wire.body_commands_received.load(), 0);
    CHECK(good_writes.load() >= 1);
    CHECK(!controls.write_refusal().has_value());

    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 250ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 14: Unchanged connection generation across alignment wait succeeds after earlier failures ---
    // Submit at unaligned p = 265 ms (p + 5 ms = 270 ms -> aligns to 280 ms) with no reconnects.
    controller.step(15ms);
    CHECK(vehicle_sil::unit::eventually(
        [&] { return controller.time_state().now == SimTime{} + 265ms && controller.time_state().settled_paused(); },
        vehicle_sil::test::scaled_timeout(15s)));
    const int writes_before_case14 = good_writes.load();

    prepared_kind.store(0);
    DynamicScenarioRequest req14;
    req14.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req14, "api").accepted);

    controller.resume();
    const auto res14 = events.wait_result(14, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res14.has_value());
    CHECK(res14->status == ScenarioStatus::Passed);
    CHECK(res14->start_at.has_value());
    CHECK(*res14->start_at == SimTime{} + 280ms);
    CHECK(res14->over_at.has_value());
    CHECK(good_writes.load() > writes_before_case14);
    CHECK(!controls.write_refusal().has_value());

    // Stop simulation and finish RunScenario to inspect RunOutcome + assess_run.
    controller.stop("done");
    good_peer.request_stop("done");
    good_thread.join();
    good_peer.stop("done");
    WatchResult watched;
    watched.end = WatchEnd::Ended;
    scenario.finish(controller, watched, /*for_scenario=*/false, outcome);
    samples.untap();
    cleaned_up = true;

    CHECK_EQ(outcome.scenario.dynamic_results.size(), std::size_t{14});
    CHECK(!outcome.scenario.dynamic_results[0].not_observed.empty());
    CHECK(outcome.scenario.dynamic_results[3].not_observed.empty());
    CHECK(outcome.scenario.dynamic_results[8].result.code == "scenario-peer-reconnected");
    CHECK(outcome.scenario.dynamic_results[9].result.code == "scenario-peer-reconnected");
    CHECK(outcome.scenario.dynamic_results[10].result.code == "scenario-peer-disconnected");
    CHECK(outcome.scenario.dynamic_results[11].result.code == "scenario-peer-step");
    CHECK(outcome.scenario.dynamic_results[12].result.status == ScenarioStatus::Passed);
    CHECK(outcome.scenario.dynamic_results[13].result.status == ScenarioStatus::Passed);

    const std::vector<Finding> findings = assess_run(outcome);
    bool saw_not_observed = false;
    bool saw_schema = false;
    bool saw_step = false;
    bool saw_disconnected = false;
    bool saw_overflow = false;
    int reconnected_errors = 0;
    for (const Finding& f : findings)
    {
        if (f.severity == Severity::Error && f.code == "scenario-not-observed")
        {
            saw_not_observed = true;
        }
        if (f.severity == Severity::Error && f.code == "scenario-peer-schema")
        {
            saw_schema = true;
        }
        if (f.severity == Severity::Error && f.code == "scenario-peer-step")
        {
            saw_step = true;
        }
        if (f.severity == Severity::Error && f.code == "scenario-peer-disconnected")
        {
            saw_disconnected = true;
        }
        if (f.severity == Severity::Error && f.code == "scenario-time-overflow")
        {
            saw_overflow = true;
        }
        if (f.severity == Severity::Error && f.code == "scenario-peer-reconnected")
        {
            ++reconnected_errors;
        }
    }
    CHECK(saw_not_observed);
    CHECK(saw_schema);
    CHECK(saw_step);
    CHECK(saw_disconnected);
    CHECK(saw_overflow);
    CHECK_EQ(reconnected_errors, 2);
}
