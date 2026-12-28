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
#include <silkit/services/can/all.hpp>
#include <silkit/services/pubsub/all.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <future>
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

    void publish_sample(std::uint64_t session, SimTime time, std::int64_t value, std::uint64_t seq)
    {
        control::Snapshot snap;
        snap.time = time;
        snap.sequence = seq;
        snap.values = {control::Value{value}};
        control::wire::Bytes scratch;
        control::wire::encode_step(session, time, /*final=*/false, {}, {}, &snap, nullptr,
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

bool wait_settled_pause(const SimulationController& controller, SimTime expected_now)
{
    return vehicle_sil::unit::eventually(
        [&] {
            const TimeState s = controller.time_state();
            return s.now == expected_now && s.settled_paused() && (!s.pause_target || *s.pause_target <= s.now);
        },
        vehicle_sil::test::scaled_timeout(15s));
}

void start_with_body_ready(SimulationController& controller, const std::vector<ParticipantRuntime*>& runtimes,
                           control_silkit::HubTransport& transport, const std::function<void()>& begin)
{
    using Clock = std::chrono::steady_clock;
    const auto timeout = vehicle_sil::test::scaled_timeout(30s);
    const auto start_limit = Clock::now() + timeout;
    controller.set_start_window([&transport, start_limit, begin](const StartWindow& window) {
        // Leave time for every start() to finish, including participants started before the controller.
        const auto deadline = std::min(Clock::now() + vehicle_sil::test::scaled_timeout(10s),
                                       std::min(start_limit, window.deadline()) - 500ms);
        CHECK(!window.cancelled() && Clock::now() < deadline);
        // Before step zero there is no step traffic to repeat an unanswered probe.
        const auto report = transport.wait_for_hellos({"Body"}, deadline, [&] { return window.cancelled(); });
        CHECK(!report.cancelled && !window.cancelled());
        CHECK(Clock::now() < deadline);
        CHECK(report.connected == std::vector<std::string>{"Body"});
        begin();
    });

    // A failed window throws from controller.start(). Collect participant starts even on that path.
    try
    {
        std::vector<std::future<void>> starters;
        for (auto* runtime : runtimes)
        {
            starters.push_back(std::async(std::launch::async, [runtime, timeout] { runtime->start(timeout); }));
        }
        controller.start(timeout);
        for (auto& starter : starters)
        {
            starter.get();
        }
    }
    catch (...)
    {
        // Quiesce step handlers before their captured test state is destroyed.
        controller.stop("start failed");
        for (auto* runtime : runtimes)
        {
            runtime->stop("start failed");
        }
        throw;
    }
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
    CHECK(wait_settled_pause(controller, SimTime{}));

    // Advance to p = 5 ms so p + C = 10 ms (unaligned to 20 ms).
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 5ms));

    // --- Case 1: Coarser sample_period reconnection during alignment wait -> scenario-not-observed ---
    prepared_kind.store(1);
    DynamicScenarioRequest req1;
    req1.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req1, "api").accepted);
    CHECK(controls.write_refusal().has_value());

    // Advance one controller step (5ms -> 10ms) to prove pre-alignment validation succeeded and
    // run_dynamic_job is parked inside the alignment-wait loop before mutating Body.
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 10ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 15ms));

    // --- Case 2: Schema mismatch (dropped variable) during alignment wait -> scenario-peer-schema, 0 writes ---
    body_wire.reconnect(103, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 25ms));

    prepared_kind.store(2);
    DynamicScenarioRequest req2;
    req2.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req2, "api").accepted);
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 30ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 35ms));

    // --- Case 3: Peer step drift during alignment wait (write-only) -> scenario-peer-step, 0 writes ---
    body_wire.reconnect(105, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 45ms));

    prepared_kind.store(3);
    DynamicScenarioRequest req3;
    req3.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req3, "api").accepted);
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 50ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 55ms));

    // --- Case 4: Step-period drift (20ms -> 40ms, sample_period = 40ms) on EveryStep read scenario ---
    // MUST classify as scenario-peer-step (NOT scenario-not-observed), start_at == nullopt, 0 writes.
    body_wire.reconnect(107, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 65ms));

    prepared_kind.store(4);
    DynamicScenarioRequest req4;
    req4.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req4, "api").accepted);
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 70ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 75ms));

    // --- Case 5: Causality drift (Input -> Output) on 2-peer parallel scenario during alignment wait ---
    // MUST reject pre-start with scenario-peer-schema, start_at == nullopt, 0 writes to BOTH Body and Good!
    body_wire.reconnect(109, 20ms, 0ms, "level", control::Causality::Input);
    CHECK(wait_body_ready(20ms, 0ms, "level", control::Causality::Input));
    controller.step(10ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 85ms));

    prepared_kind.store(5);
    DynamicScenarioRequest req5;
    req5.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req5, "api").accepted);
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 90ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 95ms));

    // --- Case 6: Peer disconnect during alignment wait on 2-peer parallel scenario ---
    // MUST reject pre-start with scenario-peer-disconnected, start_at == nullopt, 0 writes to Good and Body!
    body_wire.reconnect(111, 20ms, 0ms, "level", control::Causality::Input);
    CHECK(wait_body_ready(20ms, 0ms, "level", control::Causality::Input));
    controller.step(10ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 105ms));

    prepared_kind.store(6);
    DynamicScenarioRequest req6;
    req6.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req6, "api").accepted);
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 110ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 115ms));

    // --- Case 7: Pre-alignment failure while paused at unaligned p (Body already disconnected) ---
    // MUST fail immediately without advancing virtual time, with start_at == nullopt (never candidate origin!).
    controller.step(10ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 125ms));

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
    CHECK(wait_settled_pause(controller, SimTime{} + 145ms));

    prepared_kind.store(8);
    DynamicScenarioRequest req9;
    req9.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req9, "api").accepted);
    CHECK(controls.write_refusal().has_value());
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 150ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 155ms));

    // --- Case 10: Same-incarnation reconnect (only connection_id changes) during alignment wait ---
    // Multi-ECU parallel scenario (Body + Good): Body keeps the exact same incarnation & schema,
    // but Hub assigns a new connection_id -> MUST reject pre-start with scenario-peer-reconnected,
    // start_at == nullopt, over_at == nullopt, 0 writes to BOTH Body (old & new link) and Good.
    controller.step(10ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 165ms));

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
    CHECK(wait_settled_pause(controller, SimTime{} + 170ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 175ms));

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
    CHECK(wait_settled_pause(controller, SimTime{} + 185ms));

    prepared_kind.store(9);
    DynamicScenarioRequest req12;
    req12.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req12, "api").accepted);
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 190ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 195ms));

    // --- Case 13: Unused / skipped-only ECU reconnects with drifted step & dropped var -> NO false reject ---
    // Body is only referenced by a skipped step (inactive); Good is the sole active ECU and keeps its
    // connection generation unchanged. Reconnecting Body with step=40ms, sample_period=50ms, and a
    // dropped variable (`other` instead of `level`) MUST NOT falsely reject the scenario!
    body_wire.reconnect(116, 20ms, 0ms, "level");
    CHECK(wait_body_ready(20ms, 0ms, "level"));
    controller.step(10ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 205ms));

    prepared_kind.store(10);
    DynamicScenarioRequest req13;
    req13.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req13, "api").accepted);
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 210ms));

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

    CHECK(wait_settled_pause(controller, SimTime{} + 250ms));

    // --- Case 14: Unchanged connection generation across alignment wait succeeds after earlier failures ---
    // Submit at unaligned p = 265 ms (p + 5 ms = 270 ms -> aligns to 280 ms) with no reconnects.
    controller.step(15ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 265ms));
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

TEST_CASE(runner_dynamic_first_step_propagation_non_coincident_unobserved_and_overflow_bounds)
{
    // End-to-end in-process RunScenario + control::Hub + SIL Kit verification of:
    //  1) Unobserved late-joined EcuB (first_step == nullopt, FirstStepOrigin::Unknown):
    //     - Write target rejects pre-start with scenario-write (NOT scenario-time-overflow),
    //       start_at == nullopt, over_at == nullopt, and 0 writes to BOTH EcuA and EcuB.
    //     - Read-only target is allowed without converting first_step to 0 and starts immediately
    //       at p + step (no 0-origin LCM wait).
    //  2) Observed late-joined EcuB (first_step = 805 ms, step = 100 ms) + 0-origin EcuA
    //     (first_step = 0 ms, step = 10 ms) — non-coincident step grids:
    //     - Dynamic scenario at p = 895 ms starts immediately at origin = 900 ms (no impossible
    //       common-step wait), applies EcuA at 900 ms and EcuB at 905 ms, and passes 910 ms expect.
    //  3) Offset first_step overflow control: write reflecting past kMaxMillis on 805 + 100k
    //     (which would fit under 0-origin) rejects pre-start as scenario-time-overflow with 0 writes.
    //  4) Exact boundary control: applied steps landing exactly at kMaxMillis (0 + 10k) and
    //     kMaxMillis - 95 ms (805 + 100k) are allowed past pre-start overflow checks.
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    const auto add_ecu = [&](const char* name, SimDuration step) {
        ParticipantConfig cfg;
        cfg.name = name;
        cfg.manual = true;
        cfg.describe = true;
        check.config->participants.push_back(cfg);
        ParticipantResult res;
        res.status = ParticipantStatus::Described;
        res.ecu.emplace();
        res.ecu->description.step = step;
        res.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
        check.participants.push_back(res);
    };
    add_ecu("EcuA", 10ms);
    add_ecu("EcuB", 100ms);

    RunChoices choices;
    choices.allow_scenarios = true;
    choices.start_paused = false;
    RunPlan plan = plan_run(check, nullptr, ".", choices);
    plan.timing.time_step_ms = 5;
    plan.allow_scenarios = true;

    const auto make_two_ecu_base = []() {
        Scenario sc;
        sc.samples = ScenarioSamples::EveryStep;
        sc.participants.push_back(ScenarioParticipant{"EcuA", 10ms});
        sc.participants.push_back(ScenarioParticipant{"EcuB", 100ms});

        ScenarioVariable va;
        va.participant = 0;
        va.name = "level";
        va.source = "level";
        va.type = control::ValueType::Integer;
        va.text = "EcuA.level";
        sc.variables.push_back(va);

        ScenarioVariable vb;
        vb.participant = 1;
        vb.name = "level";
        vb.source = "level";
        vb.type = control::ValueType::Integer;
        vb.text = "EcuB.level";
        sc.variables.push_back(vb);
        return sc;
    };

    std::atomic<int> prepared_kind{0};
    RunObservers observers;
    observers.prepare_dynamic_scenario = [&](const DynamicScenarioRequest& req, std::int64_t,
                                             std::optional<std::int64_t>) -> PreparedDynamicScenario {
        PreparedDynamicScenario out;
        out.findings_file = req.scenario.empty() ? "<inline>" : req.scenario;
        const int kind = prepared_kind.load();
        Scenario sc = make_two_ecu_base();
        std::string label;
        if (kind == 1)
        {
            // Parallel write to EcuA (0 ms) and unobserved EcuB (40 ms): must reject with 0 writes to BOTH.
            label = "dyn_unobserved_write.yaml";
            ScenarioStep b1;
            b1.kind = StepKind::Set;
            b1.line = 4;
            b1.text = "set EcuA.level = 11";
            b1.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{11}}, "EcuA.level = 11", 4});
            sc.steps.push_back(b1);

            ScenarioStep b2;
            b2.kind = StepKind::Set;
            b2.line = 6;
            b2.after_ms = 40;
            b2.text = "set EcuB.level = 22";
            b2.writes.push_back(ScenarioWrite{1, control::Value{std::int64_t{22}}, "EcuB.level = 22", 6});
            sc.steps.push_back(b2);

            ScenarioParallelGroup grp;
            grp.line = 3;
            grp.first_step = 0;
            grp.step_count = 2;
            grp.length_ms = 40;
            grp.branch_first_steps = {0, 1};
            grp.start_order = {{0, 0}, {40, 1}};
            sc.parallel_groups.push_back(grp);
        }
        else if (kind == 2)
        {
            // Read-only scenario referencing unobserved EcuB: must NOT fail and must start at p + step.
            label = "dyn_unobserved_read.yaml";
            ScenarioStep w;
            w.kind = StepKind::WaitUntil;
            w.line = 3;
            w.at_ms = 0;
            w.within_ms = 200;
            w.text = "wait_until EcuB.level == 0 within 200 ms";
            ScenarioCondition c;
            c.variable = 1;
            c.text = "EcuB.level == 0";
            c.line = 3;
            c.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{0}}, 0.0, std::nullopt});
            w.conditions.push_back(c);
            sc.steps.push_back(w);
        }
        else if (kind == 3)
        {
            // Non-coincident observed EcuA (0 + 10k) & EcuB (805 + 100k) at origin = 900 ms.
            label = "dyn_non_coincident.yaml";
            ScenarioStep s1;
            s1.kind = StepKind::Set;
            s1.line = 3;
            s1.at_ms = 0;
            s1.text = "set EcuA.level = 11, EcuB.level = 22";
            s1.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{11}}, "EcuA.level = 11", 3});
            s1.writes.push_back(ScenarioWrite{1, control::Value{std::int64_t{22}}, "EcuB.level = 22", 3});
            sc.steps.push_back(s1);

            ScenarioStep s2;
            s2.kind = StepKind::Expect;
            s2.line = 4;
            s2.at_ms = 10;
            s2.text = "expect EcuA.level == 11 and EcuB.level == 22";
            ScenarioCondition ca;
            ca.variable = 0;
            ca.text = "EcuA.level == 11";
            ca.line = 4;
            ca.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{11}}, 0.0, std::nullopt});
            s2.conditions.push_back(ca);
            ScenarioCondition cb;
            cb.variable = 1;
            cb.text = "EcuB.level == 22";
            cb.line = 4;
            cb.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{22}}, 0.0, std::nullopt});
            s2.conditions.push_back(cb);
            sc.steps.push_back(s2);
        }
        else if (kind == 4)
        {
            // Offset overflow control: at origin = 1000 ms, nominal kMaxMillis - 5 ms reflects to
            // kMaxMillis under 0-origin but to kMaxMillis + 5 ms under first_step = 805 ms -> overflow!
            label = "dyn_offset_overflow.yaml";
            ScenarioStep s1;
            s1.kind = StepKind::Set;
            s1.line = 3;
            s1.at_ms = 0;
            s1.text = "set EcuA.level = 77";
            s1.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{77}}, "EcuA.level = 77", 3});
            sc.steps.push_back(s1);

            ScenarioStep s2;
            s2.kind = StepKind::Set;
            s2.line = 4;
            s2.at_ms = config::kMaxMillis - 1005;
            s2.text = "set EcuB.level = 88";
            s2.writes.push_back(ScenarioWrite{1, control::Value{std::int64_t{88}}, "EcuB.level = 88", 4});
            sc.steps.push_back(s2);
        }
        else
        {
            // Exact boundary control: at origin = 1000 ms, EcuB write lands at kMaxMillis - 95 ms
            // (exact last step on 805 + 100k) and EcuA write lands at exact kMaxMillis (0 + 10k).
            // Step 1 fails immediately at 1000 ms with scenario-failed after proving pre-start allowed it.
            label = "dyn_exact_boundary.yaml";
            ScenarioStep s1;
            s1.kind = StepKind::Expect;
            s1.line = 3;
            s1.at_ms = 0;
            s1.text = "expect EcuA.level == 999";
            ScenarioCondition ca;
            ca.variable = 0;
            ca.text = "EcuA.level == 999";
            ca.line = 3;
            ca.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{999}}, 0.0, std::nullopt});
            s1.conditions.push_back(ca);
            sc.steps.push_back(s1);

            ScenarioStep s2;
            s2.kind = StepKind::Set;
            s2.line = 4;
            s2.at_ms = config::kMaxMillis - 1095;
            s2.text = "set EcuB.level = 88";
            s2.writes.push_back(ScenarioWrite{1, control::Value{std::int64_t{88}}, "EcuB.level = 88", 4});
            sc.steps.push_back(s2);

            ScenarioStep s3;
            s3.kind = StepKind::Set;
            s3.line = 5;
            s3.at_ms = config::kMaxMillis - 1000;
            s3.text = "set EcuA.level = 99";
            s3.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{99}}, "EcuA.level = 99", 5});
            sc.steps.push_back(s3);
        }
        ScenarioCheck chk;
        chk.file = std::move(label);
        chk.steps = sc.steps.size();
        chk.scenario = std::move(sc);
        out.check = std::move(chk);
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
    RunSamples samples({"EcuA", "EcuB"}, {}, /*keep_history=*/true);
    RunCanRecorder can_recorder;
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    scenario.prepare(5ms);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = registry.uri;
    ctrlOpts.required_participants = {"EcuA"};
    ctrlOpts.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
    SimulationController controller(ctrlOpts);
    samples.tap(control.hub(), 5ms, [&] { return controller.time_state().now; });
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    attach_controller(controls.time(), controller, 5, std::nullopt);

    // 0-origin coordinated EcuA (step = 10 ms).
    ParticipantRuntime ecu_a(
        vehicle_sil::unit::coordinated_options("EcuA", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    std::atomic<std::int64_t> a_level{0};
    std::mutex apply_mutex;
    std::vector<std::pair<SimTime, std::int64_t>> a_applies;
    std::vector<std::pair<SimTime, std::int64_t>> b_applies;
    SimTime a_step_now{};
    SimTime b_step_now{};

    control::AgentOptions a_opts;
    a_opts.sample_period = 0ms;
    control::Agent a_agent(a_opts);
    a_agent.input(
        "level",
        [&a_level]() -> std::int64_t { return a_level.load(); },
        [&](std::int64_t v) {
            a_level.store(v);
            const std::lock_guard lock(apply_mutex);
            a_applies.emplace_back(a_step_now, v);
        });
    control_silkit::AgentTransportOptions a_topts;
    a_topts.step = 10ms;
    control_silkit::AgentTransport a_transport(a_agent, ecu_a, a_topts);
    ecu_a.set_step_handler([&](SimTime now, SimDuration) {
        a_step_now = now;
        a_agent.on_step_begin(now);
        a_agent.on_step_end(now);
    });

    std::thread a_thread([&] {
        try
        {
            ecu_a.start(vehicle_sil::test::scaled_timeout(30s));
        }
        catch (const std::exception&)
        {
        }
    });

    // Late-joining autonomous EcuB (created later at virtual time 800 ms, step = 100 ms).
    std::unique_ptr<ParticipantRuntime> ecu_b;
    std::unique_ptr<control::Agent> b_agent;
    std::unique_ptr<control_silkit::AgentTransport> b_transport;
    std::thread b_thread;
    std::atomic<std::int64_t> b_level{0};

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
            ecu_a.request_stop("done");
        }
        catch (...)
        {
        }
        if (ecu_b)
        {
            try
            {
                ecu_b->request_stop("done");
            }
            catch (...)
            {
            }
        }
        if (b_thread.joinable())
        {
            b_thread.join();
        }
        if (a_thread.joinable())
        {
            a_thread.join();
        }
        if (ecu_b)
        {
            try
            {
                ecu_b->stop("done");
            }
            catch (...)
            {
            }
        }
        try
        {
            ecu_a.stop("done");
        }
        catch (...)
        {
        }
        scenario.end();
        samples.untap();
    }};

    controller.start(vehicle_sil::test::scaled_timeout(30s));
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& link : transport.links())
            {
                if (link.participant == "EcuA" && link.state == control_silkit::LinkState::Connected && link.ready)
                {
                    return true;
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));

    scenario.start_dynamic(controller, transport);
    CHECK(wait_settled_pause(controller, SimTime{}));

    // Advance to p = 800 ms so EcuA has observed first_step = 0 ms, then attach autonomous late-join
    // EcuB with expect_late_join("EcuB") so Hub marks it FirstStepOrigin::Unknown (unobserved).
    // Creating AgentTransport before calling ecu_b->start() publishes Hello and completes the
    // Ready handshake while EcuB has not yet taken its first simulation step (guaranteed unobserved).
    controller.step(800ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 800ms));
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& peer : control.hub().peers())
            {
                if (peer.participant == "EcuA" && peer.connected)
                {
                    return peer.first_step == std::optional<SimTime>(SimTime{});
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));

    control.hub().expect_late_join("EcuB");
    {
        ParticipantRuntimeOptions b_rt_opts;
        b_rt_opts.participant_name = "EcuB";
        b_rt_opts.registry_uri = registry.uri;
        b_rt_opts.lifecycle_mode = LifecycleMode::Autonomous;
        b_rt_opts.virtual_time = VirtualTimeOptions{100ms, std::nullopt};
        ecu_b = std::make_unique<ParticipantRuntime>(std::move(b_rt_opts));

        control::AgentOptions b_opts;
        b_opts.sample_period = 0ms;
        b_agent = std::make_unique<control::Agent>(b_opts);
        b_agent->input(
            "level",
            [&b_level]() -> std::int64_t { return b_level.load(); },
            [&](std::int64_t v) {
                b_level.store(v);
                const std::lock_guard lock(apply_mutex);
                b_applies.emplace_back(b_step_now, v);
            });
        control_silkit::AgentTransportOptions b_topts;
        b_topts.step = 100ms;
        b_transport = std::make_unique<control_silkit::AgentTransport>(*b_agent, *ecu_b, b_topts);
        ecu_b->set_step_handler([&](SimTime now, SimDuration) {
            b_step_now = now;
            b_agent->on_step_begin(now);
            b_agent->on_step_end(now);
        });
    }

    // Wait until EcuB's control link is Connected+Ready while still unobserved (no step yet at p = 800 ms).
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            bool link_ok = false;
            for (const auto& link : transport.links())
            {
                if (link.participant == "EcuB" && link.state == control_silkit::LinkState::Connected && link.ready)
                {
                    link_ok = true;
                    break;
                }
            }
            if (!link_ok)
            {
                return false;
            }
            for (const auto& peer : control.hub().peers())
            {
                if (peer.participant == "EcuB" && peer.connected)
                {
                    return !peer.first_step.has_value() && peer.first_step_origin == control::FirstStepOrigin::Unknown;
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));

    // --- Case 1: Unobserved late-join write target -> scenario-write (NOT overflow), 0 writes ---
    prepared_kind.store(1);
    DynamicScenarioRequest req1;
    req1.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req1, "api").accepted);
    const auto res1 = events.wait_result(1, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res1.has_value());
    CHECK(res1->status == ScenarioStatus::Failed);
    CHECK(res1->code == "scenario-write");
    CHECK(res1->message.find("no observed first step time") != std::string::npos);
    CHECK(!res1->start_at.has_value());
    CHECK(!res1->over_at.has_value());
    CHECK(controller.time_state().now == SimTime{} + 800ms);
    CHECK(!controls.write_refusal().has_value());
    {
        const std::lock_guard lock(apply_mutex);
        CHECK(a_applies.empty());
        CHECK(b_applies.empty());
    }

    // --- Case 2: Unobserved late-join read-only scenario -> allowed, immediate start at 805 ms ---
    // Step 5 ms to 805 ms BEFORE starting ecu_b so run_dynamic_job() deterministically runs
    // query_and_validate_peers(), scenario_aligned_origin() (immediate 805 ms, not 900 ms), and
    // begin_at(800 ms) while EcuB.first_step is strictly std::nullopt. Then start EcuB at 805 ms
    // so its first step runs at 805 ms (latched as first_step = 805 ms) and satisfies wait_until.
    prepared_kind.store(2);
    DynamicScenarioRequest req2;
    req2.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req2, "api").accepted);
    controller.step(5ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 805ms));

    b_thread = std::thread([&] {
        try
        {
            ecu_b->start(vehicle_sil::test::scaled_timeout(30s));
        }
        catch (const std::exception&)
        {
        }
    });
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& peer : control.hub().peers())
            {
                if (peer.participant == "EcuB" && peer.connected)
                {
                    return peer.first_step == std::optional<SimTime>(SimTime{} + 805ms);
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));
    controller.step(15ms);
    const auto res2 = events.wait_result(2, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res2.has_value());
    CHECK(res2->status == ScenarioStatus::Passed);
    CHECK(res2->start_at == std::optional<SimTime>(SimTime{} + 805ms));
    CHECK(res2->steps[0].at == std::optional<SimTime>(SimTime{} + 805ms));
    CHECK(!controls.write_refusal().has_value());

    CHECK(wait_settled_pause(controller, SimTime{} + 820ms));

    // --- Case 3: Non-coincident EcuA (0 + 10k) & EcuB (805 + 100k) at origin = 900 ms ---
    // Advance to p = 895 ms (p + 5 ms = 900 ms). Must start immediately at 900 ms without waiting
    // for an impossible common step, apply EcuA at 900 ms and EcuB at 905 ms, and pass 910 ms expect.
    controller.step(75ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 895ms));

    prepared_kind.store(3);
    DynamicScenarioRequest req3;
    req3.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req3, "api").accepted);
    controller.step(30ms);
    const auto res3 = events.wait_result(3, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res3.has_value());
    CHECK(res3->status == ScenarioStatus::Passed);
    CHECK(res3->start_at == std::optional<SimTime>(SimTime{} + 900ms));
    CHECK(res3->steps[0].at == std::optional<SimTime>(SimTime{} + 905ms));
    CHECK(res3->steps[1].at == std::optional<SimTime>(SimTime{} + 910ms));
    CHECK(!controls.write_refusal().has_value());
    {
        const std::lock_guard lock(apply_mutex);
        CHECK_EQ(a_applies.size(), std::size_t{1});
        CHECK(a_applies[0].first == SimTime{} + 900ms);
        CHECK_EQ(a_applies[0].second, std::int64_t{11});
        CHECK_EQ(b_applies.size(), std::size_t{1});
        CHECK(b_applies[0].first == SimTime{} + 905ms);
        CHECK_EQ(b_applies[0].second, std::int64_t{22});
    }

    CHECK(wait_settled_pause(controller, SimTime{} + 925ms));

    // --- Case 4: Offset first_step overflow control -> scenario-time-overflow, 0 writes ---
    // Advance to p = 995 ms (origin = 1000 ms). EcuB step at kMaxMillis - 5 ms reflects to
    // kMaxMillis + 5 ms on 805 + 100k -> must reject pre-start with 0 writes to BOTH ECUs.
    controller.step(70ms);
    CHECK(wait_settled_pause(controller, SimTime{} + 995ms));

    prepared_kind.store(4);
    DynamicScenarioRequest req4;
    req4.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req4, "api").accepted);
    const auto res4 = events.wait_result(4, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res4.has_value());
    CHECK(res4->status == ScenarioStatus::Failed);
    CHECK(res4->code == "scenario-time-overflow");
    CHECK(!res4->start_at.has_value());
    CHECK(!res4->over_at.has_value());
    CHECK(!controls.write_refusal().has_value());
    {
        const std::lock_guard lock(apply_mutex);
        CHECK_EQ(a_applies.size(), std::size_t{1});
        CHECK_EQ(b_applies.size(), std::size_t{1});
    }

    // --- Case 5: Exact boundary control -> allowed past pre-start overflow check ---
    // At p = 995 ms (origin = 1000 ms), EcuB write reflects to kMaxMillis - 95 ms and EcuA write
    // reflects to exact kMaxMillis. Pre-start MUST accept it (start_at == 1000 ms) so step 1 runs
    // and fails with scenario-failed (never scenario-time-overflow).
    prepared_kind.store(5);
    DynamicScenarioRequest req5;
    req5.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req5, "api").accepted);
    controller.step(15ms);
    const auto res5 = events.wait_result(5, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res5.has_value());
    CHECK(res5->status == ScenarioStatus::Failed);
    CHECK(res5->start_at == std::optional<SimTime>(SimTime{} + 1000ms));
    CHECK(res5->code.empty());
    CHECK(res5->steps[0].code == "scenario-failed");
    CHECK(!controls.write_refusal().has_value());

    controller.stop("done");
    ecu_a.request_stop("done");
    ecu_b->request_stop("done");
    b_thread.join();
    a_thread.join();
    ecu_b->stop("done");
    ecu_a.stop("done");
    WatchResult watched;
    watched.end = WatchEnd::Ended;
    scenario.finish(controller, watched, /*for_scenario=*/false, outcome);
    samples.untap();
    cleaned_up = true;

    CHECK_EQ(outcome.scenario.dynamic_results.size(), std::size_t{5});
    const std::vector<Finding> findings = assess_run(outcome);
    bool saw_write = false;
    bool saw_overflow = false;
    for (const Finding& f : findings)
    {
        if (f.severity == Severity::Error && f.code == "scenario-write")
        {
            saw_write = true;
        }
        if (f.severity == Severity::Error && f.code == "scenario-time-overflow")
        {
            saw_overflow = true;
        }
    }
    CHECK(saw_write);
    CHECK(saw_overflow);
}

TEST_CASE(runner_scenario_lookahead_10ms_ng_suppresses_11ms_write_static_and_dynamic)
{
    const auto make_body_check_report = [](SimDuration ecu_step) {
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        ParticipantConfig cfg;
        cfg.name = "Body";
        cfg.manual = true;
        cfg.describe = true;
        check.config->participants.push_back(cfg);
        ParticipantResult res;
        res.status = ParticipantStatus::Described;
        res.ecu.emplace();
        res.ecu->description.step = ecu_step;
        res.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
        check.participants.push_back(res);
        return check;
    };

    const auto make_expect_then_set = [](std::int64_t expect_at_ms, std::int64_t expected_level,
                                         std::int64_t write_value) {
        Scenario sc;
        sc.samples = ScenarioSamples::EveryStep;
        sc.participants.push_back(ScenarioParticipant{"Body", 1ms});

        ScenarioVariable lvl;
        lvl.participant = 0;
        lvl.name = "level";
        lvl.source = "level";
        lvl.type = control::ValueType::Integer;
        lvl.text = "Body.level";
        sc.variables.push_back(lvl);

        ScenarioStep s0;
        s0.kind = StepKind::Expect;
        s0.line = 3;
        s0.at_ms = expect_at_ms;
        s0.text = "expect Body.level == " + std::to_string(expected_level);
        ScenarioCondition cond;
        cond.variable = 0;
        cond.text = "Body.level == " + std::to_string(expected_level);
        cond.line = 3;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{expected_level}, 0.0, std::nullopt});
        s0.conditions.push_back(cond);
        sc.steps.push_back(s0);

        ScenarioStep s1;
        s1.kind = StepKind::Set;
        s1.line = 4;
        s1.after_ms = 1;
        s1.text = "set Body.level = " + std::to_string(write_value);
        s1.writes.push_back(ScenarioWrite{0, control::Value{write_value}, "Body.level = " + std::to_string(write_value), 4});
        sc.steps.push_back(s1);
        return sc;
    };

    // --- Part A: Static RunScenario with 1ms SimulationController + real 1ms ECU + record_after_fail = 5ms ---
    // Case A1 (NG at 10ms): 11ms write of 80 is NEVER sent/applied/recorded; ECU stays 0 through 15ms.
    // Case A2 (Passing control at 10ms): 11ms write of 80 IS applied at 11ms.
    for (const bool should_pass : {false, true})
    {
        CheckReport check = make_body_check_report(1ms);
        ScenarioCheck sc_check;
        sc_check.file = should_pass ? "static_ok.yaml" : "static_ng.yaml";
        sc_check.scenario = make_expect_then_set(/*expect_at_ms=*/10, /*expected_level=*/1, /*write_value=*/80);
        sc_check.steps = sc_check.scenario->steps.size();

        RunChoices choices;
        choices.timeline = should_pass ? "static_ok.timeline.json" : "static_ng.timeline.json";
        choices.record_after_fail = 5ms;
        RunPlan plan = plan_run(check, &sc_check, ".", choices);
        plan.timing.time_step_ms = 1;

        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/true);
        controls.set_time_lock({});
        controls.set_phase(Phase::Running);

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, plan.scenario(), controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Body"}, TrafficPlan{});
        RunCanRecorder can_recorder;
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        scenario.prepare(1ms);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Body"};
        ctrlOpts.time_control = TimeControlOptions{.step = 1ms, .speed = std::nullopt};
        SimulationController controller(ctrlOpts);
        samples.tap(control.hub(), 1ms, [&] { return controller.time_state().now; });
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        attach_controller(controls.time(), controller, 1, std::nullopt);
        controller.guard_from(SimTime{});

        ParticipantRuntime ecu(
            vehicle_sil::unit::coordinated_options("Body", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
        std::atomic<std::int64_t> level{0};
        std::mutex log_mutex;
        std::vector<std::pair<SimTime, std::int64_t>> apply_log;
        std::vector<std::pair<SimTime, std::int64_t>> step_values;
        SimTime step_now{};

        control::AgentOptions a_opts;
        a_opts.sample_period = 0ms;
        control::Agent agent(a_opts);
        agent.input(
            "level",
            [&level]() -> std::int64_t { return level.load(); },
            [&](std::int64_t v) {
                level.store(v);
                const std::lock_guard lock(log_mutex);
                apply_log.emplace_back(step_now, v);
            });
        control_silkit::AgentTransportOptions a_topts;
        a_topts.step = 1ms;
        control_silkit::AgentTransport a_transport(agent, ecu, a_topts);
        ecu.set_step_handler([&](SimTime now, SimDuration) {
            step_now = now;
            agent.on_step_begin(now);
            if (should_pass && now == SimTime{} + 10ms)
            {
                level.store(1);
            }
            {
                const std::lock_guard lock(log_mutex);
                step_values.emplace_back(now, level.load());
            }
            agent.on_step_end(now);
        });

        start_with_body_ready(controller, {&ecu}, transport, [&] {
            scenario.begin(transport, [] { return false; });
        });
        scenario.start(controller, outcome);

        std::uint64_t gen = 0;
        CHECK(vehicle_sil::unit::eventually(
            [&] {
                if (scenario.over())
                {
                    return true;
                }
                (void)scenario.wait_for_completion(gen, 50ms);
                return scenario.over();
            },
            vehicle_sil::test::scaled_timeout(20s)));

        controls.time().detach();
        controller.stop("done");
        static_cast<void>(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)));
        ecu.stop("done");

        WatchResult watched;
        watched.end = WatchEnd::Ended;
        watched.state = SilKit::Services::Orchestration::ParticipantState::Shutdown;
        scenario.finish(controller, watched, /*for_scenario=*/true, outcome);
        samples.untap();

        CHECK(outcome.scenario.result.has_value());
        const ScenarioRun& res = *outcome.scenario.result;
        if (!should_pass)
        {
            CHECK(res.status == ScenarioStatus::Failed);
            CHECK(res.steps[0].status == StepStatus::Failed);
            CHECK(res.steps[0].at == std::optional<SimTime>(SimTime{} + 10ms));
            CHECK(res.steps[1].status == StepStatus::NotRun);
            CHECK(!res.steps[1].issued);
            {
                const std::lock_guard lock(log_mutex);
                CHECK(apply_log.empty());
                bool saw_15ms = false;
                for (const auto& [t, v] : step_values)
                {
                    if (t <= SimTime{} + 15ms)
                    {
                        CHECK_EQ(v, std::int64_t{0});
                        if (t == SimTime{} + 15ms)
                        {
                            saw_15ms = true;
                        }
                    }
                }
                CHECK(saw_15ms);
            }
            CHECK(outcome.scenario.timeline_record != nullptr);
            CHECK(outcome.scenario.timeline_record->recorded_to() == std::optional<SimTime>(SimTime{} + 15ms));
            bool found_written_series = false;
            bool found_sampled_series = false;
            for (const auto& s : outcome.scenario.timeline_record->series())
            {
                if (!s.sampled)
                {
                    found_written_series = true;
                    CHECK(s.written.empty());
                }
                else
                {
                    found_sampled_series = true;
                    CHECK(!s.samples.empty());
                    CHECK(s.last_sample == std::optional<SimTime>(SimTime{} + 15ms));
                    for (const auto& run : s.samples)
                    {
                        CHECK_EQ(std::get<std::int64_t>(run.value), std::int64_t{0});
                    }
                }
            }
            CHECK(found_written_series);
            CHECK(found_sampled_series);
        }
        else
        {
            CHECK(res.status == ScenarioStatus::Passed);
            CHECK(res.steps[0].status == StepStatus::Passed);
            CHECK(res.steps[0].at == std::optional<SimTime>(SimTime{} + 10ms));
            CHECK(res.steps[1].status == StepStatus::Passed);
            CHECK(res.steps[1].issued);
            CHECK(res.steps[1].at == std::optional<SimTime>(SimTime{} + 11ms));
            {
                const std::lock_guard lock(log_mutex);
                CHECK_EQ(apply_log.size(), std::size_t{1});
                CHECK(apply_log[0].first == SimTime{} + 11ms);
                CHECK_EQ(apply_log[0].second, std::int64_t{80});
            }
        }
    }

    // --- Part B: Dynamic RunScenario with 1ms SimulationController + real 1ms ECU ---
    {
        CheckReport check = make_body_check_report(1ms);
        RunChoices choices;
        choices.allow_scenarios = true;
        choices.start_paused = false;
        RunPlan plan = plan_run(check, nullptr, ".", choices);
        plan.timing.time_step_ms = 1;
        plan.allow_scenarios = true;

        RunObservers observers;
        observers.prepare_dynamic_scenario = [&](const DynamicScenarioRequest& req, std::int64_t,
                                                 std::optional<std::int64_t>) -> PreparedDynamicScenario {
            PreparedDynamicScenario out;
            out.findings_file = req.scenario.empty() ? "<inline>" : req.scenario;
            ScenarioCheck chk;
            chk.file = "dyn_lookahead.yaml";
            chk.steps = 2;
            chk.scenario = make_expect_then_set(/*expect_at_ms=*/10, /*expected_level=*/1, /*write_value=*/80);
            out.check = std::move(chk);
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
        RunSamples samples({"Body"}, {}, /*keep_history=*/true);
        RunCanRecorder can_recorder;
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        scenario.prepare(1ms);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Body"};
        ctrlOpts.time_control = TimeControlOptions{.step = 1ms, .start_paused = true};
        SimulationController controller(ctrlOpts);
        samples.tap(control.hub(), 1ms, [&] { return controller.time_state().now; });
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        attach_controller(controls.time(), controller, 1, std::nullopt);

        ParticipantRuntime ecu(
            vehicle_sil::unit::coordinated_options("Body", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
        std::atomic<std::int64_t> level{0};
        std::atomic<std::int64_t> flip_at_ms{-1};
        std::mutex log_mutex;
        std::vector<std::pair<SimTime, std::int64_t>> apply_log;
        SimTime step_now{};

        control::AgentOptions a_opts;
        a_opts.sample_period = 0ms;
        control::Agent agent(a_opts);
        agent.input(
            "level",
            [&level]() -> std::int64_t { return level.load(); },
            [&](std::int64_t v) {
                level.store(v);
                const std::lock_guard lock(log_mutex);
                apply_log.emplace_back(step_now, v);
            });
        control_silkit::AgentTransportOptions a_topts;
        a_topts.step = 1ms;
        control_silkit::AgentTransport a_transport(agent, ecu, a_topts);
        ecu.set_step_handler([&](SimTime now, SimDuration) {
            step_now = now;
            agent.on_step_begin(now);
            const std::int64_t target = flip_at_ms.load();
            if (target >= 0 && now == SimTime{} + std::chrono::milliseconds(target))
            {
                level.store(1);
            }
            agent.on_step_end(now);
        });

        vehicle_sil::unit::start_together(controller, {&ecu}, vehicle_sil::test::scaled_timeout(30s));
        CHECK(vehicle_sil::unit::eventually(
            [&] {
                for (const auto& link : transport.links())
                {
                    if (link.participant == "Body" && link.state == control_silkit::LinkState::Connected && link.ready)
                    {
                        return true;
                    }
                }
                return false;
            },
            vehicle_sil::test::scaled_timeout(15s)));
        scenario.start_dynamic(controller, transport);
        CHECK(wait_settled_pause(controller, SimTime{}));

        // Dynamic Case 1 (NG): advance to 5ms, submit -> origin = 6ms, expect at 16ms fails -> 17ms write suppressed.
        controller.step(5ms);
        CHECK(wait_settled_pause(controller, SimTime{} + 5ms));

        DynamicScenarioRequest req1;
        req1.yaml = "dummy";
        CHECK(controls.submit_dynamic_scenario(req1, "api").accepted);
        controller.step(20ms);
        const auto res1 = events.wait_result(1, vehicle_sil::test::scaled_timeout(15s));
        CHECK(res1.has_value());
        CHECK(res1->status == ScenarioStatus::Failed);
        CHECK(res1->start_at == std::optional<SimTime>(SimTime{} + 6ms));
        CHECK(res1->steps[0].status == StepStatus::Failed);
        CHECK(res1->steps[0].at == std::optional<SimTime>(SimTime{} + 16ms));
        CHECK(res1->steps[1].status == StepStatus::NotRun);
        CHECK(!res1->steps[1].issued);
        CHECK(wait_settled_pause(controller, SimTime{} + 25ms));
        {
            const std::lock_guard lock(log_mutex);
            CHECK(apply_log.empty());
        }

        // Dynamic Case 2 (Passing control): at p = 25ms, origin = 26ms, flip Body.level = 1 at 36ms -> 37ms applies 80.
        flip_at_ms.store(36);
        DynamicScenarioRequest req2;
        req2.yaml = "dummy";
        CHECK(controls.submit_dynamic_scenario(req2, "api").accepted);
        controller.step(20ms);
        const auto res2 = events.wait_result(2, vehicle_sil::test::scaled_timeout(15s));
        CHECK(res2.has_value());
        CHECK(res2->status == ScenarioStatus::Passed);
        CHECK(res2->start_at == std::optional<SimTime>(SimTime{} + 26ms));
        CHECK(res2->steps[0].at == std::optional<SimTime>(SimTime{} + 36ms));
        CHECK(res2->steps[1].at == std::optional<SimTime>(SimTime{} + 37ms));
        CHECK(wait_settled_pause(controller, SimTime{} + 45ms));
        {
            const std::lock_guard lock(log_mutex);
            CHECK_EQ(apply_log.size(), std::size_t{1});
            CHECK(apply_log[0].first == SimTime{} + 37ms);
            CHECK_EQ(apply_log[0].second, std::int64_t{80});
        }

        controls.time().detach();
        controller.stop("done");
        static_cast<void>(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)));
        ecu.stop("done");
        WatchResult watched;
        watched.end = WatchEnd::Ended;
        scenario.finish(controller, watched, /*for_scenario=*/false, outcome);
        samples.untap();
    }
}

TEST_CASE(runner_scenario_settle_for_tick_unobserved_late_join_exits_without_hanging)
{
    // Unobserved late-joining peer (`FirstStepOrigin::Unknown`, `SettleState::Undetermined`)
    // during `settle_for_tick()` must exit immediately without hanging and never treat unobserved
    // as 0, failing the gating check (`Body.level == 0`) and suppressing the subsequent write to EcuA.
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    const auto add_peer = [&](const char* name, SimDuration step) {
        ParticipantConfig cfg;
        cfg.name = name;
        cfg.manual = true;
        cfg.describe = true;
        check.config->participants.push_back(cfg);
        ParticipantResult res;
        res.status = ParticipantStatus::Described;
        res.ecu.emplace();
        res.ecu->description.step = step;
        res.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
        check.participants.push_back(res);
    };
    add_peer("EcuA", 1ms);
    add_peer("Body", 10ms);

    RunChoices choices;
    choices.allow_scenarios = true;
    choices.start_paused = false;
    RunPlan plan = plan_run(check, nullptr, ".", choices);
    plan.timing.time_step_ms = 1;
    plan.allow_scenarios = true;

    RunObservers observers;
    observers.prepare_dynamic_scenario = [](const DynamicScenarioRequest& req, std::int64_t,
                                            std::optional<std::int64_t>) -> PreparedDynamicScenario {
        Scenario sc;
        sc.samples = ScenarioSamples::EveryStep;
        sc.participants.push_back(ScenarioParticipant{"Body", 10ms});
        sc.participants.push_back(ScenarioParticipant{"EcuA", 1ms});

        ScenarioVariable bv;
        bv.participant = 0;
        bv.name = "level";
        bv.source = "level";
        bv.type = control::ValueType::Integer;
        bv.text = "Body.level";
        sc.variables.push_back(bv);

        ScenarioVariable av;
        av.participant = 1;
        av.name = "level";
        av.source = "level";
        av.type = control::ValueType::Integer;
        av.text = "EcuA.level";
        sc.variables.push_back(av);

        ScenarioStep s0;
        s0.kind = StepKind::Expect;
        s0.line = 3;
        s0.at_ms = 10;
        s0.text = "expect Body.level == 0";
        ScenarioCondition cond;
        cond.variable = 0;
        cond.text = "Body.level == 0";
        cond.line = 3;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{0}}, 0.0, std::nullopt});
        s0.conditions.push_back(cond);
        sc.steps.push_back(s0);

        ScenarioStep s1;
        s1.kind = StepKind::Set;
        s1.line = 4;
        s1.after_ms = 1;
        s1.text = "set EcuA.level = 80";
        s1.writes.push_back(ScenarioWrite{1, control::Value{std::int64_t{80}}, "EcuA.level = 80", 4});
        sc.steps.push_back(s1);

        PreparedDynamicScenario out;
        out.findings_file = req.scenario.empty() ? "<inline>" : req.scenario;
        ScenarioCheck chk;
        chk.file = "dyn_unobserved_late_join.yaml";
        chk.steps = sc.steps.size();
        chk.scenario = std::move(sc);
        out.check = std::move(chk);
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
    control.hub().retain_incarnation_history("Body");
    CHECK(control.hub().expect_late_join("Body"));

    RunSamples samples({"EcuA", "Body"}, {}, /*keep_history=*/true);
    RunCanRecorder can_recorder;
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    scenario.prepare(1ms);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = registry.uri;
    ctrlOpts.required_participants = {"EcuA"};
    ctrlOpts.time_control = TimeControlOptions{.step = 1ms, .start_paused = true};
    SimulationController controller(ctrlOpts);
    samples.tap(control.hub(), 1ms, [&] { return controller.time_state().now; });
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    attach_controller(controls.time(), controller, 1, std::nullopt);

    ParticipantRuntime ecu_a(
        vehicle_sil::unit::coordinated_options("EcuA", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
    std::atomic<std::int64_t> a_level{0};
    std::atomic<int> a_writes{0};
    control::AgentOptions a_opts;
    a_opts.sample_period = 0ms;
    control::Agent a_agent(a_opts);
    a_agent.input(
        "level",
        [&a_level]() -> std::int64_t { return a_level.load(); },
        [&](std::int64_t v) {
            a_level.store(v);
            a_writes.fetch_add(1, std::memory_order_acq_rel);
        });
    control_silkit::AgentTransportOptions a_topts;
    a_topts.step = 1ms;
    control_silkit::AgentTransport a_transport(a_agent, ecu_a, a_topts);
    ecu_a.set_step_handler([&](SimTime now, SimDuration) {
        a_agent.on_step_begin(now);
        a_agent.on_step_end(now);
    });

    vehicle_sil::unit::start_together(controller, {&ecu_a}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& link : transport.links())
            {
                if (link.participant == "EcuA" && link.state == control_silkit::LinkState::Connected && link.ready)
                {
                    return true;
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));
    scenario.start_dynamic(controller, transport);
    CHECK(wait_settled_pause(controller, SimTime{}));

    // Late-join wire peer connects as "Body" (FirstStepOrigin::Unknown) and emits NO samples yet ->
    // Hub classifies Body as SettleState::Undetermined at every paused timestamp.
    ReconnectingWirePeer body_wire("BodyWire", registry.uri);
    body_wire.reconnect(/*session=*/9001, /*step=*/10ms, /*sample_period=*/10ms, "level");
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& link : transport.links())
            {
                if (link.participant == "Body" && link.state == control_silkit::LinkState::Connected && link.ready)
                {
                    return true;
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));

    // Confirm Hub reports Body as FirstStepOrigin::Unknown and SettleState::Undetermined.
    const auto latest = control.hub().latest_of({"Body"});
    CHECK_EQ(latest.size(), std::size_t{1});
    CHECK(!latest[0].first_step.has_value());
    CHECK(latest[0].first_step_origin == control::FirstStepOrigin::Unknown);
    CHECK(control::peer_settle_state(latest[0], SimTime{} + 11ms) == control::SettleState::Undetermined);
    CHECK(!control::any_waiting_at(latest, SimTime{} + 11ms));

    DynamicScenarioRequest req;
    req.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req, "api").accepted);
    controller.step(15ms);
    const auto res = events.wait_result(1, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res.has_value());
    CHECK(res->status == ScenarioStatus::Incomplete);
    CHECK(res->steps[0].status == StepStatus::Unfinished);
    CHECK(res->steps[0].code == "scenario-first-step-unobserved");
    CHECK(res->steps[1].status == StepStatus::NotRun);
    CHECK(!res->steps[1].issued);
    CHECK_EQ(a_writes.load(std::memory_order_acquire), 0);
    CHECK_EQ(a_level.load(), std::int64_t{0});

    CHECK(wait_settled_pause(controller, SimTime{} + 15ms));

    controls.time().detach();
    controller.stop("done");
    static_cast<void>(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)));
    ecu_a.stop("done");
    WatchResult watched;
    watched.end = WatchEnd::Ended;
    scenario.finish(controller, watched, /*for_scenario=*/false, outcome);
    samples.untap();
}

TEST_CASE(runner_scenario_expect_can_at_boundary_passes_with_delayed_can_sender)
{
    // Real SIL Kit SimulationController + RunScenario + RunCanRecorder + Body (background dither
    // at 1ms) + non-control CanSender sending RawStd11 Counter == 7 at 10ms after Body finishes
    // step 10ms. Because RunScenario keeps CAN strictly < p (no bus-level barrier at t == p),
    // expect_can within_ms: 10 (match: any) must wait until p = 11ms and PASS deterministically.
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

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    NetworkConfig net;
    net.name = "CAN1";
    net.kind = NetworkKind::Can;
    check.config->networks.push_back(net);
    ParticipantConfig body_cfg;
    body_cfg.name = "Body";
    body_cfg.manual = true;
    body_cfg.describe = true;
    check.config->participants.push_back(body_cfg);
    ParticipantResult body_res;
    body_res.status = ParticipantStatus::Described;
    body_res.ecu.emplace();
    body_res.ecu->description.step = 1ms;
    body_res.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
    control::VariableInfo level_var;
    level_var.name = "level";
    level_var.type = control::ValueType::Integer;
    level_var.causality = control::Causality::Input;
    body_res.ecu->description.variables.push_back(level_var);
    check.participants.push_back(body_res);

    ScenarioCatalog catalog = scenario_catalog(check);
    ScenarioContext sctx;
    sctx.can_networks = {"CAN1"};
    sctx.read_codec = [&](const std::string& path, std::string&) -> std::optional<std::string> {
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
    const ScenarioRead read_res = read_scenario(yaml, catalog, sctx);
    if (!read_res.findings.empty())
    {
        std::string msg = "unexpected findings:";
        for (const auto& f : read_res.findings)
        {
            msg += " [" + f.code + "] " + f.message + ";";
        }
        throw std::runtime_error(msg);
    }
    CHECK(read_res.scenario.has_value());

    ScenarioCheck sc_check;
    sc_check.file = "can_boundary.yaml";
    sc_check.scenario = *read_res.scenario;
    sc_check.steps = sc_check.scenario->steps.size();

    RunChoices choices;
    choices.record_can = true;
    RunPlan plan = plan_run(check, &sc_check, ".", choices);
    plan.timing.time_step_ms = 1;

    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/true);
    controls.set_time_lock({});
    controls.set_phase(Phase::Running);

    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, plan.scenario(), controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({"Body"}, TrafficPlan{});
    RunCanRecorder can_recorder;
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    scenario.prepare(1ms);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = registry.uri;
    ctrlOpts.required_participants = {"Body", "CanSender"};
    ctrlOpts.time_control = TimeControlOptions{.step = 1ms, .speed = std::nullopt};
    SimulationController controller(ctrlOpts);

    auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN1"});
    can_recorder.tap(controller.runtime(), {"CAN1"},
                     CanTapOptions{.live = false, .scenario = true, .ring_log = ring});
    samples.tap(control.hub(), 1ms, [&] { return controller.time_state().now; });
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    attach_controller(controls.time(), controller, 1, std::nullopt);
    controller.guard_from(SimTime{});

    std::mutex sync_mutex;
    std::condition_variable sync_cv;
    bool body_finished_10ms = false;
    bool stopping = false;

    ParticipantRuntime body_rt(
        vehicle_sil::unit::coordinated_options("Body", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
    std::atomic<std::int64_t> level{0};
    control::AgentOptions a_opts;
    a_opts.sample_period = 0ms;
    control::Agent agent(a_opts);
    agent.input(
        "level", [&level]() -> std::int64_t { return level.load(); }, [&](std::int64_t v) { level.store(v); });
    control_silkit::AgentTransportOptions a_topts;
    a_topts.step = 1ms;
    control_silkit::AgentTransport a_transport(agent, body_rt, a_topts);
    body_rt.set_step_handler([&](SimTime now, SimDuration) {
        agent.on_step_begin(now);
        agent.on_step_end(now);
        if (now == SimTime{} + 10ms)
        {
            {
                const std::lock_guard lock(sync_mutex);
                body_finished_10ms = true;
            }
            sync_cv.notify_all();
        }
    });

    ParticipantRuntime sender_rt(
        vehicle_sil::unit::coordinated_options("CanSender", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
    auto* can_ctrl = sender_rt.participant().CreateCanController("CAN", "CAN1");
    sender_rt.add_communication_ready_handler([can_ctrl] { can_ctrl->Start(); });
    sender_rt.set_step_handler([&](SimTime now, SimDuration) {
        if (now == SimTime{} + 10ms)
        {
            std::unique_lock lock(sync_mutex);
            sync_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(5s),
                             [&] { return body_finished_10ms || stopping; });
            // Allow the controller's 10ms tick to run before transmitting at t == 10ms.
            sync_cv.wait_for(lock, 40ms, [&] { return stopping; });
            lock.unlock();
            const std::array<std::uint8_t, 8> payload{7u, 0u, 0u, 0u, 0u, 0u, 0u, 0u};
            SilKit::Services::Can::CanFrame frame{};
            frame.canId = 0x123u;
            frame.dlc = 8;
            frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
            can_ctrl->SendFrame(frame);
        }
    });

    start_with_body_ready(controller, {&body_rt, &sender_rt}, transport, [&] {
        can_recorder.ring_begins(/*gated=*/true);
        can_recorder.scenario_begins(/*gated=*/true);
        scenario.begin(transport, [] { return false; });
    });
    scenario.start(controller, outcome);

    std::uint64_t gen = 0;
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            if (scenario.over())
            {
                return true;
            }
            (void)scenario.wait_for_completion(gen, 50ms);
            return scenario.over();
        },
        vehicle_sil::test::scaled_timeout(20s)));

    {
        const std::lock_guard lock(sync_mutex);
        stopping = true;
    }
    sync_cv.notify_all();
    controls.time().detach();
    controller.stop("done");
    static_cast<void>(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)));
    body_rt.stop("done");
    sender_rt.stop("done");

    WatchResult watched;
    watched.end = WatchEnd::Ended;
    watched.state = SilKit::Services::Orchestration::ParticipantState::Shutdown;
    scenario.finish(controller, watched, /*for_scenario=*/true, outcome);
    can_recorder.untap();
    samples.untap();

    CHECK(outcome.scenario.result.has_value());
    CHECK(outcome.scenario.result->status == ScenarioStatus::Passed);
    CHECK(outcome.scenario.result->steps[0].status == StepStatus::Passed);
    CHECK(outcome.scenario.result->steps[1].status == StepStatus::Passed);
}

TEST_CASE(runner_scenario_variable_settle_preserves_can_ring_log_arbitration_order_and_cutoff)
{
    // Real SIL Kit SimulationController + RunScenario + RunCanRecorder + CanRingLog:
    // Body settles a variable check at 10ms (gating an 11ms write of 80) while CanLow transmits
    // 0x200 immediately at 10ms and CanHigh transmits higher-priority 0x100 at 10ms after Body and
    // CanLow have run step 10ms.
    // - PASS control (Body.level == 1 at 10ms): CanRingLog must hold 10ms frames until p = 11ms
    //   and commit 0x100 strictly BEFORE 0x200 in canonical arbitration order.
    // - NG case (Body.level == 0 at 10ms): 11ms write is suppressed AND CanRingLog cutoff stays
    //   strictly < 10ms (0 frames at t == 10ms; neither 0x200 nor 0x100 leaks).
    for (const bool should_pass : {true, false})
    {
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        NetworkConfig net;
        net.name = "CAN1";
        net.kind = NetworkKind::Can;
        check.config->networks.push_back(net);
        ParticipantConfig body_cfg;
        body_cfg.name = "Body";
        body_cfg.manual = true;
        body_cfg.describe = true;
        check.config->participants.push_back(body_cfg);
        ParticipantResult body_res;
        body_res.status = ParticipantStatus::Described;
        body_res.ecu.emplace();
        body_res.ecu->description.step = 1ms;
        body_res.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
        check.participants.push_back(body_res);

        Scenario sc;
        sc.samples = ScenarioSamples::EveryStep;
        sc.participants.push_back(ScenarioParticipant{"Body", 1ms});
        ScenarioVariable lvl;
        lvl.participant = 0;
        lvl.name = "level";
        lvl.source = "level";
        lvl.type = control::ValueType::Integer;
        lvl.text = "Body.level";
        sc.variables.push_back(lvl);

        ScenarioStep s0;
        s0.kind = StepKind::Expect;
        s0.line = 3;
        s0.at_ms = 10;
        s0.text = "expect Body.level == 1";
        ScenarioCondition cond;
        cond.variable = 0;
        cond.text = "Body.level == 1";
        cond.line = 3;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{1}}, 0.0, std::nullopt});
        s0.conditions.push_back(cond);
        sc.steps.push_back(s0);

        ScenarioStep s1;
        s1.kind = StepKind::Set;
        s1.line = 4;
        s1.after_ms = 1;
        s1.text = "set Body.level = 80";
        s1.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{80}}, "Body.level = 80", 4});
        sc.steps.push_back(s1);

        ScenarioStep s2;
        s2.kind = StepKind::Expect;
        s2.line = 5;
        s2.at_ms = 12;
        s2.text = "expect Body.level == 80";
        ScenarioCondition cond2;
        cond2.variable = 0;
        cond2.text = "Body.level == 80";
        cond2.line = 5;
        cond2.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{80}}, 0.0, std::nullopt});
        s2.conditions.push_back(cond2);
        sc.steps.push_back(s2);

        ScenarioCheck sc_check;
        sc_check.file = should_pass ? "can_ring_pass.yaml" : "can_ring_ng.yaml";
        sc_check.scenario = std::move(sc);
        sc_check.steps = sc_check.scenario->steps.size();

        RunChoices choices;
        choices.record_can = true;
        RunPlan plan = plan_run(check, &sc_check, ".", choices);
        plan.timing.time_step_ms = 1;

        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/true);
        controls.set_time_lock({});
        controls.set_phase(Phase::Running);

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, plan.scenario(), controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Body"}, TrafficPlan{});
        RunCanRecorder can_recorder;
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        scenario.prepare(1ms);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Body", "CanLow", "CanHigh"};
        ctrlOpts.time_control = TimeControlOptions{.step = 1ms, .speed = std::nullopt};
        SimulationController controller(ctrlOpts);

        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN1"});
        can_recorder.tap(controller.runtime(), {"CAN1"},
                         CanTapOptions{.live = false, .scenario = true, .ring_log = ring});
        samples.tap(control.hub(), 1ms, [&] { return controller.time_state().now; });
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        attach_controller(controls.time(), controller, 1, std::nullopt);
        controller.guard_from(SimTime{});
        controller.set_start_window([&](const StartWindow&) {
            CHECK(vehicle_sil::unit::eventually(
                [&] {
                    for (const auto& link : transport.links())
                    {
                        if (link.participant == "Body" && link.state == control_silkit::LinkState::Connected &&
                            link.ready)
                        {
                            return true;
                        }
                    }
                    return false;
                },
                vehicle_sil::test::scaled_timeout(10s)));
            can_recorder.ring_begins(/*gated=*/true);
            can_recorder.scenario_begins(/*gated=*/true);
            scenario.begin(transport, [] { return false; });
        });

        std::mutex sync_mutex;
        std::condition_variable sync_cv;
        bool body_done_10ms = false;
        bool low_sent_10ms = false;
        bool stopping = false;

        ParticipantRuntime body_rt(
            vehicle_sil::unit::coordinated_options("Body", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
        std::atomic<std::int64_t> level{0};
        std::atomic<int> body_writes{0};
        control::AgentOptions a_opts;
        a_opts.sample_period = 0ms;
        control::Agent agent(a_opts);
        agent.input(
            "level", [&level]() -> std::int64_t { return level.load(); },
            [&](std::int64_t v) {
                level.store(v);
                body_writes.fetch_add(1, std::memory_order_acq_rel);
            });
        control_silkit::AgentTransportOptions a_topts;
        a_topts.step = 1ms;
        control_silkit::AgentTransport a_transport(agent, body_rt, a_topts);
        body_rt.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            if (should_pass && now == SimTime{} + 10ms)
            {
                level.store(1);
            }
            agent.on_step_end(now);
            if (now == SimTime{} + 10ms)
            {
                {
                    const std::lock_guard lock(sync_mutex);
                    body_done_10ms = true;
                }
                sync_cv.notify_all();
            }
        });

        ParticipantRuntime low_rt(
            vehicle_sil::unit::coordinated_options("CanLow", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
        auto* low_can = low_rt.participant().CreateCanController("CAN", "CAN1");
        low_rt.add_communication_ready_handler([low_can] { low_can->Start(); });
        low_rt.set_step_handler([&](SimTime now, SimDuration) {
            if (now == SimTime{} + 10ms)
            {
                const std::array<std::uint8_t, 8> payload{0x20u, 0u, 0u, 0u, 0u, 0u, 0u, 0u};
                SilKit::Services::Can::CanFrame frame{};
                frame.canId = 0x200u;
                frame.dlc = 8;
                frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
                low_can->SendFrame(frame);
                {
                    const std::lock_guard lock(sync_mutex);
                    low_sent_10ms = true;
                }
                sync_cv.notify_all();
            }
        });

        ParticipantRuntime high_rt(
            vehicle_sil::unit::coordinated_options("CanHigh", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
        auto* high_can = high_rt.participant().CreateCanController("CAN", "CAN1");
        high_rt.add_communication_ready_handler([high_can] { high_can->Start(); });
        high_rt.set_step_handler([&](SimTime now, SimDuration) {
            if (now == SimTime{} + 10ms)
            {
                std::unique_lock lock(sync_mutex);
                sync_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(5s),
                                 [&] { return (body_done_10ms && low_sent_10ms) || stopping; });
                // Give RunScenario time to settle Body at 10ms and flush_ring_before(10ms) before 0x100 sends.
                sync_cv.wait_for(lock, 40ms, [&] { return stopping; });
                lock.unlock();
                const std::array<std::uint8_t, 8> payload{0x10u, 0u, 0u, 0u, 0u, 0u, 0u, 0u};
                SilKit::Services::Can::CanFrame frame{};
                frame.canId = 0x100u;
                frame.dlc = 8;
                frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
                high_can->SendFrame(frame);
            }
        });

        vehicle_sil::unit::start_together(controller, {&body_rt, &low_rt, &high_rt},
                                          vehicle_sil::test::scaled_timeout(30s));
        scenario.start(controller, outcome);

        std::uint64_t gen = 0;
        CHECK(vehicle_sil::unit::eventually(
            [&] {
                if (scenario.over())
                {
                    return true;
                }
                (void)scenario.wait_for_completion(gen, 50ms);
                return scenario.over();
            },
            vehicle_sil::test::scaled_timeout(20s)));

        {
            const std::lock_guard lock(sync_mutex);
            stopping = true;
        }
        sync_cv.notify_all();
        controls.time().detach();
        controller.stop("done");
        static_cast<void>(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)));
        body_rt.stop("done");
        low_rt.stop("done");
        high_rt.stop("done");

        WatchResult watched;
        watched.end = WatchEnd::Ended;
        watched.state = SilKit::Services::Orchestration::ParticipantState::Shutdown;
        scenario.finish(controller, watched, /*for_scenario=*/true, outcome);
        can_recorder.untap();
        samples.untap();

        CHECK(outcome.scenario.result.has_value());
        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto qr = ring->query(q);
        std::vector<std::uint32_t> ids_at_10ms;
        for (const auto& item : qr.items)
        {
            if (item.at_ns == to_ns(SimTime{} + 10ms))
            {
                ids_at_10ms.push_back(item.id);
            }
        }

        if (should_pass)
        {
            CHECK(outcome.scenario.result->status == ScenarioStatus::Passed);
            CHECK_EQ(body_writes.load(std::memory_order_acquire), 1);
            CHECK_EQ(ids_at_10ms.size(), std::size_t{2});
            CHECK_EQ(ids_at_10ms[0], std::uint32_t{0x100u});
            CHECK_EQ(ids_at_10ms[1], std::uint32_t{0x200u});
        }
        else
        {
            CHECK(outcome.scenario.result->status == ScenarioStatus::Failed);
            CHECK(outcome.scenario.result->steps[0].status == StepStatus::Failed);
            CHECK(outcome.scenario.result->steps[1].status == StepStatus::NotRun);
            CHECK(!outcome.scenario.result->steps[1].issued);
            CHECK_EQ(body_writes.load(std::memory_order_acquire), 0);
            CHECK(ids_at_10ms.empty());
        }
    }
}

TEST_CASE(runner_scenario_as_sent_availability_between_sample_periods_passes_deterministically)
{
    // Real SIL Kit samples: as_sent with step = 1ms, sample_period = 10ms, and pure availability
    // transition Inactive -> Active at t = 5ms (between value sample periods) gating an 6ms write.
    // Because Hub::wait_settled has no step-5ms completion barrier when !schedules_sample_at(5ms),
    // RunScenario must keep Body strictly < 5ms at p = 5ms and observe AvailabilitySnapshot(5ms)
    // deterministically at p = 6ms (regardless of ECU step delay).
    for (const auto step_delay : {0ms, 40ms})
    {
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        ParticipantConfig body_cfg;
        body_cfg.name = "Body";
        body_cfg.manual = true;
        body_cfg.describe = true;
        check.config->participants.push_back(body_cfg);
        ParticipantResult body_res;
        body_res.status = ParticipantStatus::Described;
        body_res.ecu.emplace();
        body_res.ecu->description.step = 1ms;
        body_res.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
        control::VariableInfo level_var;
        level_var.name = "level";
        level_var.type = control::ValueType::Integer;
        level_var.causality = control::Causality::Input;
        level_var.availability = control::Availability::Inactive;
        level_var.reports_availability = true;
        body_res.ecu->description.variables.push_back(level_var);
        check.participants.push_back(body_res);

        Scenario sc;
        sc.samples = ScenarioSamples::AsSent;
        sc.participants.push_back(ScenarioParticipant{"Body", 1ms});
        ScenarioVariable lvl;
        lvl.participant = 0;
        lvl.name = "level";
        lvl.source = "level";
        lvl.type = control::ValueType::Integer;
        lvl.text = "Body.level";
        sc.variables.push_back(lvl);

        ScenarioStep s0;
        s0.kind = StepKind::Expect;
        s0.line = 3;
        s0.at_ms = 5;
        s0.text = "expect Body.level availability active";
        ScenarioCondition cond;
        cond.variable = 0;
        cond.text = "Body.level availability active";
        cond.line = 3;
        cond.availability = control::Availability::Active;
        s0.conditions.push_back(cond);
        sc.steps.push_back(s0);

        ScenarioStep s1;
        s1.kind = StepKind::Set;
        s1.line = 4;
        s1.after_ms = 1;
        s1.text = "set Body.level = 80";
        s1.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{80}}, "Body.level = 80", 4});
        sc.steps.push_back(s1);

        ScenarioCheck sc_check;
        sc_check.file = "as_sent_avail.yaml";
        sc_check.scenario = std::move(sc);
        sc_check.steps = sc_check.scenario->steps.size();

        RunChoices choices;
        RunPlan plan = plan_run(check, &sc_check, ".", choices);
        plan.timing.time_step_ms = 1;

        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, RunControls::Observers{}, /*scenario=*/true);
        controls.set_time_lock({});
        controls.set_phase(Phase::Running);

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, plan.scenario(), controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Body"}, TrafficPlan{});
        RunCanRecorder can_recorder;
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        scenario.prepare(1ms);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Body"};
        ctrlOpts.time_control = TimeControlOptions{.step = 1ms, .speed = std::nullopt};
        SimulationController controller(ctrlOpts);
        samples.tap(control.hub(), 1ms, [&] { return controller.time_state().now; });
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        attach_controller(controls.time(), controller, 1, std::nullopt);
        controller.guard_from(SimTime{});
        controller.set_start_window([&](const StartWindow&) {
            CHECK(vehicle_sil::unit::eventually(
                [&] {
                    for (const auto& link : transport.links())
                    {
                        if (link.participant == "Body" && link.state == control_silkit::LinkState::Connected &&
                            link.ready)
                        {
                            return true;
                        }
                    }
                    return false;
                },
                vehicle_sil::test::scaled_timeout(10s)));
            scenario.begin(transport, [] { return false; });
        });

        ParticipantRuntime body_rt(
            vehicle_sil::unit::coordinated_options("Body", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
        std::atomic<std::int64_t> level{0};
        control::AgentOptions a_opts;
        a_opts.sample_period = 10ms;
        control::Agent agent(a_opts);
        control::VariableOptions v_opts;
        v_opts.availability = control::Availability::Inactive;
        agent.input(
            "level", [&level]() -> std::int64_t { return level.load(); }, [&](std::int64_t v) { level.store(v); },
            v_opts);
        control_silkit::AgentTransportOptions a_topts;
        a_topts.step = 1ms;
        control_silkit::AgentTransport a_transport(agent, body_rt, a_topts);
        std::mutex delay_mutex;
        std::condition_variable delay_cv;
        bool stopping = false;
        body_rt.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            if (now == SimTime{} + 5ms)
            {
                if (step_delay > 0ms)
                {
                    std::unique_lock lock(delay_mutex);
                    delay_cv.wait_for(lock, step_delay, [&] { return stopping; });
                }
                agent.set_availability("level", control::Availability::Active);
            }
            agent.on_step_end(now);
        });

        vehicle_sil::unit::start_together(controller, {&body_rt}, vehicle_sil::test::scaled_timeout(30s));
        scenario.start(controller, outcome);

        std::uint64_t gen = 0;
        CHECK(vehicle_sil::unit::eventually(
            [&] {
                if (scenario.over())
                {
                    return true;
                }
                (void)scenario.wait_for_completion(gen, 50ms);
                return scenario.over();
            },
            vehicle_sil::test::scaled_timeout(20s)));

        {
            const std::lock_guard lock(delay_mutex);
            stopping = true;
        }
        delay_cv.notify_all();
        controls.time().detach();
        controller.stop("done");
        static_cast<void>(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)));
        body_rt.stop("done");

        WatchResult watched;
        watched.end = WatchEnd::Ended;
        watched.state = SilKit::Services::Orchestration::ParticipantState::Shutdown;
        scenario.finish(controller, watched, /*for_scenario=*/true, outcome);
        samples.untap();

        CHECK(outcome.scenario.result.has_value());
        CHECK(outcome.scenario.result->status == ScenarioStatus::Passed);
        CHECK(outcome.scenario.result->steps[0].status == StepStatus::Passed);
        CHECK(outcome.scenario.result->steps[1].status == StepStatus::Passed);
        CHECK_EQ(level.load(), std::int64_t{80});
    }
}

TEST_CASE(runner_scenario_as_sent_late_join_unknown_first_step_at_p_passes_deterministically)
{
    // Real SIL Kit dynamic scenario (samples: as_sent, origin = 1ms) with an Autonomous late-joining
    // peer Body (FirstStepOrigin::Unknown, first_step == nullopt until its first step executes at
    // t = 11ms with a 40ms step body). Under AsSent, RunScenario must NOT evaluate Body@11ms
    // prematurely at p = 11ms; at p = 12ms SIL Kit guarantees Body finished step 11ms and the
    // scenario passes deterministically, applying EcuA.level = 80.
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    for (const auto& [name, step] : std::vector<std::pair<std::string, SimDuration>>{{"EcuA", 1ms}, {"Body", 10ms}})
    {
        ParticipantConfig cfg;
        cfg.name = name;
        cfg.manual = true;
        cfg.describe = true;
        check.config->participants.push_back(cfg);
        ParticipantResult res;
        res.status = ParticipantStatus::Described;
        res.ecu.emplace();
        res.ecu->description.step = step;
        res.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
        check.participants.push_back(res);
    }

    RunChoices choices;
    choices.allow_scenarios = true;
    choices.start_paused = false;
    RunPlan plan = plan_run(check, nullptr, ".", choices);
    plan.timing.time_step_ms = 1;
    plan.allow_scenarios = true;

    RunObservers observers;
    observers.prepare_dynamic_scenario = [](const DynamicScenarioRequest& req, std::int64_t,
                                            std::optional<std::int64_t>) -> PreparedDynamicScenario {
        Scenario sc;
        sc.samples = ScenarioSamples::AsSent;
        sc.participants.push_back(ScenarioParticipant{"Body", 10ms});
        sc.participants.push_back(ScenarioParticipant{"EcuA", 1ms});

        ScenarioVariable bv;
        bv.participant = 0;
        bv.name = "level";
        bv.source = "level";
        bv.type = control::ValueType::Integer;
        bv.text = "Body.level";
        sc.variables.push_back(bv);

        ScenarioVariable av;
        av.participant = 1;
        av.name = "level";
        av.source = "level";
        av.type = control::ValueType::Integer;
        av.text = "EcuA.level";
        sc.variables.push_back(av);

        ScenarioStep s0;
        s0.kind = StepKind::Expect;
        s0.line = 3;
        s0.at_ms = 10;
        s0.text = "expect Body.level == 1";
        ScenarioCondition cond;
        cond.variable = 0;
        cond.text = "Body.level == 1";
        cond.line = 3;
        cond.all.push_back(ScenarioComparison{Compare::Eq, control::Value{std::int64_t{1}}, 0.0, std::nullopt});
        s0.conditions.push_back(cond);
        sc.steps.push_back(s0);

        ScenarioStep s1;
        s1.kind = StepKind::Set;
        s1.line = 4;
        s1.after_ms = 1;
        s1.text = "set EcuA.level = 80";
        s1.writes.push_back(ScenarioWrite{1, control::Value{std::int64_t{80}}, "EcuA.level = 80", 4});
        sc.steps.push_back(s1);

        PreparedDynamicScenario out;
        out.findings_file = req.scenario.empty() ? "<inline>" : req.scenario;
        ScenarioCheck chk;
        chk.file = "dyn_as_sent_late_join.yaml";
        chk.steps = sc.steps.size();
        chk.scenario = std::move(sc);
        out.check = std::move(chk);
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
    control.hub().retain_incarnation_history("Body");
    CHECK(control.hub().expect_late_join("Body"));

    RunSamples samples({"EcuA", "Body"}, {}, /*keep_history=*/true);
    RunCanRecorder can_recorder;
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    scenario.prepare(1ms);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = registry.uri;
    ctrlOpts.required_participants = {"EcuA"};
    ctrlOpts.time_control = TimeControlOptions{.step = 1ms, .start_paused = true};
    SimulationController controller(ctrlOpts);
    samples.tap(control.hub(), 1ms, [&] { return controller.time_state().now; });
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    attach_controller(controls.time(), controller, 1, std::nullopt);

    ParticipantRuntime ecu_a(
        vehicle_sil::unit::coordinated_options("EcuA", registry.uri, VirtualTimeOptions{1ms, std::nullopt}));
    std::atomic<std::int64_t> a_level{0};
    control::AgentOptions a_opts;
    a_opts.sample_period = 0ms;
    control::Agent a_agent(a_opts);
    a_agent.input(
        "level", [&a_level]() -> std::int64_t { return a_level.load(); }, [&](std::int64_t v) { a_level.store(v); });
    control_silkit::AgentTransportOptions a_topts;
    a_topts.step = 1ms;
    control_silkit::AgentTransport a_transport(a_agent, ecu_a, a_topts);

    ReconnectingWirePeer body_wire("BodyWire", registry.uri);
    std::mutex delay_mutex;
    std::condition_variable delay_cv;
    bool stopping = false;
    ecu_a.set_step_handler([&](SimTime now, SimDuration) {
        a_agent.on_step_begin(now);
        if (now == SimTime{} + 11ms)
        {
            // Hold SIL Kit step 11ms so controller runs RunScenario::run_engine_tick(11ms) while
            // Body is still FirstStepOrigin::Unknown (no sample yet), then publish Body's seq=1
            // sample at 11ms before letting virtual time advance to 12ms.
            {
                std::unique_lock lock(delay_mutex);
                delay_cv.wait_for(lock, 40ms, [&] { return stopping; });
            }
            body_wire.publish_sample(/*session=*/9001, now, /*value=*/1, /*seq=*/1);
            CHECK(vehicle_sil::unit::eventually(
                [&] {
                    const auto cur = control.hub().latest_of({"Body"});
                    return !cur.empty() && cur[0].snapshot != nullptr && cur[0].snapshot->time == now;
                },
                vehicle_sil::test::scaled_timeout(5s)));
        }
        a_agent.on_step_end(now);
    });

    vehicle_sil::unit::start_together(controller, {&ecu_a}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& link : transport.links())
            {
                if (link.participant == "EcuA" && link.state == control_silkit::LinkState::Connected && link.ready)
                {
                    return true;
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));
    scenario.start_dynamic(controller, transport);
    CHECK(wait_settled_pause(controller, SimTime{}));

    body_wire.reconnect(/*session=*/9001, /*step=*/10ms, /*sample_period=*/10ms, "level");
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& link : transport.links())
            {
                if (link.participant == "Body" && link.state == control_silkit::LinkState::Connected && link.ready)
                {
                    return true;
                }
            }
            return false;
        },
        vehicle_sil::test::scaled_timeout(15s)));
    const auto latest = control.hub().latest_of({"Body"});
    CHECK_EQ(latest.size(), std::size_t{1});
    CHECK(!latest[0].first_step.has_value());
    CHECK(latest[0].first_step_origin == control::FirstStepOrigin::Unknown);

    // Submit dynamic scenario at paused 0ms -> origin = 1ms; expect Body.level == 1 at 11ms, set EcuA = 80 at 12ms.
    DynamicScenarioRequest req;
    req.yaml = "dummy";
    CHECK(controls.submit_dynamic_scenario(req, "api").accepted);
    controller.step(15ms);
    const auto res = events.wait_result(1, vehicle_sil::test::scaled_timeout(15s));
    CHECK(res.has_value());
    CHECK(res->status == ScenarioStatus::Passed);
    CHECK(res->start_at == std::optional<SimTime>(SimTime{} + 1ms));
    CHECK(res->steps[0].status == StepStatus::Passed);
    CHECK(res->steps[0].at == std::optional<SimTime>(SimTime{} + 11ms));
    CHECK(res->steps[1].status == StepStatus::Passed);
    CHECK_EQ(a_level.load(), std::int64_t{80});

    CHECK(wait_settled_pause(controller, SimTime{} + 15ms));
    {
        const std::lock_guard lock(delay_mutex);
        stopping = true;
    }
    delay_cv.notify_all();
    controls.time().detach();
    controller.stop("done");
    static_cast<void>(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)));
    ecu_a.stop("done");
    WatchResult watched;
    watched.end = WatchEnd::Ended;
    scenario.finish(controller, watched, /*for_scenario=*/false, outcome);
    samples.untap();
}
