// SPDX-License-Identifier: MIT
//
// Focused verification tests for the Hub -> RunSamples -> RunRecorder -> TimelineRecord
// generation-aware recording pipeline:
// (a) Same-name restart (Gen 1 -> Gen 2 -> Gen 3), authoritative Hub first_step, endpoints kept.
// (b) ABA incarnation reuse (inc-A -> inc-B -> inc-A = gen 3, distinct from gen 1).
// (c) 0-sample new generation (first_step == nullopt, never 0; trailing gap on Gen 1 series).
// (d) Same-incarnation reconnect (generation 1, reconnects 1, disconnected gap 1 -> 1).
// (e) Equal-value boundary across gap (break_hold emits both pre-gap and post-gap points).
// (f) Schema change across restart (reordered indices + incompatible unbind + compatible sibling).
// (g) Multiple gaps in one series (reconnect + restart + trailing disconnect).
// (h) Pre-begin connect + seq == 1 preservation, TOCTOU immunity, clean vs fault run-end.
// (i) Adjacent paths: TimelineRecord::close(to) clamping & drop_oldest() eviction with gaps.

#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "run_can_recorder.hpp"
#include "run_control.hpp"
#include "run_output.hpp"
#include "run_recorder.hpp"

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/run_plan.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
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
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::unit::eventually;
using vehicle_sil::unit::InProcessRegistry;

SimTime at(std::chrono::milliseconds ms)
{
    return SimTime{} + ms;
}

struct DummyLink final : control::AgentLink
{
    bool send(const control::Command&) override { return true; }
};

control::VariableInfo make_int_var(std::string name)
{
    control::VariableInfo v;
    v.name = std::move(name);
    v.type = control::ValueType::Integer;
    v.causality = control::Causality::Output;
    return v;
}

scenario::RecordedVariable make_recorded_int(std::string participant, std::string name)
{
    scenario::RecordedVariable rv;
    rv.text = participant + "." + name;
    rv.participant = std::move(participant);
    rv.name = std::move(name);
    rv.type = control::ValueType::Integer;
    return rv;
}

scenario::RecordedVariable make_recorded_enum(std::string participant, std::string name,
                                              std::vector<control::EnumItem> items)
{
    scenario::RecordedVariable rv;
    rv.text = participant + "." + name;
    rv.participant = std::move(participant);
    rv.name = std::move(name);
    rv.type = control::ValueType::Enum;
    rv.items = std::move(items);
    return rv;
}

control::PeerHello make_hello(std::string participant, std::string incarnation,
                              std::vector<control::VariableInfo> schema = {make_int_var("x")})
{
    control::PeerHello h;
    h.participant = std::move(participant);
    h.incarnation = std::move(incarnation);
    h.schema = std::move(schema);
    h.virtual_time = true;
    h.step = 10ms;
    return h;
}

void emit_sample(control::Hub& hub, control::ConnectionId conn, std::uint64_t seq, std::chrono::milliseconds time,
                 std::vector<control::Value> values)
{
    control::Snapshot s;
    s.time = at(time);
    s.sequence = seq;
    s.values = std::move(values);
    hub.agent_values(conn, std::move(s));
}

std::optional<control::PeerInfo> find_peer(const control::Hub& hub, std::string_view participant)
{
    for (const control::PeerInfo& info : hub.peers())
    {
        if (info.participant == participant)
        {
            return info;
        }
    }
    return std::nullopt;
}

std::vector<std::pair<SimTime, control::Value>> emitted_points(const scenario::TimelineRecord::Series& s)
{
    std::vector<std::pair<SimTime, control::Value>> out;
    for (const auto& pt : s.samples)
    {
        if (!pt.repeats)
        {
            out.emplace_back(pt.first, pt.value);
        }
    }
    return out;
}

struct InProcessSchemaEcu
{
    std::unique_ptr<ParticipantRuntime> runtime;
    std::unique_ptr<control::Agent> agent;
    std::unique_ptr<control_silkit::AgentTransport> transport;
    std::atomic<int> steps{0};
    std::thread starter;

    InProcessSchemaEcu(std::string name, const std::string& registry_uri, bool wait_for_controller,
                       const std::function<void(control::Agent&)>& declare_schema, SimDuration step = 10ms)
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
        declare_schema(*agent);
        agent->complete_schema();
        runtime->set_step_handler([this](SimTime now, SimDuration) {
            steps.fetch_add(1, std::memory_order_relaxed);
            agent->on_step_end(now);
        });
        control_silkit::AgentTransportOptions tx_opts;
        tx_opts.step = step;
        transport = std::make_unique<control_silkit::AgentTransport>(*agent, *runtime, tx_opts);
    }

    void start_async()
    {
        starter = std::thread([this] { runtime->start(scaled_timeout(30s)); });
    }

    void join_start()
    {
        if (starter.joinable())
        {
            starter.join();
        }
    }

    void stop()
    {
        join_start();
        if (runtime)
        {
            runtime->stop("test stop");
        }
        transport.reset();
        agent.reset();
        runtime.reset();
    }

    ~InProcessSchemaEcu() { stop(); }
};

struct RecorderFixture
{
    InProcessRegistry registry;
    CheckReport check;
    RunPlan plan;
    StopRequests stops;
    RunControls controls;
    RunObservers observers;
    RunContext ctx;
    RunOutcome outcome;
    RunOutput out;
    RunControl control;
    RunSamples samples;
    RunCanRecorder can_recorder;
    RunRecorder recorder;
    std::unique_ptr<SimulationController> controller;
    std::unique_ptr<control_silkit::HubTransport> transport;

    static CheckReport make_check(std::string participant_name)
    {
        CheckReport c;
        c.file = "sim.yaml";
        c.config.emplace();
        ParticipantConfig p;
        p.name = std::move(participant_name);
        p.enabled = true;
        p.required = true;
        p.manual = true;
        p.describe = false;
        c.config->participants.push_back(std::move(p));
        c.participants.emplace_back();
        return c;
    }

    static RunPlan make_plan(const CheckReport& chk, std::vector<scenario::RecordedVariable> recorded,
                             bool record_events, bool record_can = false)
    {
        RunChoices choices;
        choices.timeline = "manual.timeline.json";
        choices.recorded_variables = std::move(recorded);
        choices.record_events = record_events;
        choices.record_can = record_can;
        RunPlan p = plan_run(chk, nullptr, ".", choices);
        p.autonomous_batch_start = true;
        return p;
    }

    RecorderFixture(std::string participant_name, std::vector<scenario::RecordedVariable> recorded,
                    bool record_events = false, bool record_can = false,
                    const std::function<void(RunPlan&)>& configure = {}) :
      check(make_check(participant_name)),
      plan(make_plan(check, std::move(recorded), record_events, record_can)),
      controls(stops, /*start_paused=*/true),
      ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()},
      outcome(planned_outcome(plan)),
      out(ctx),
      control(ctx, out),
      samples({participant_name}, TrafficPlan{}),
      recorder(ctx, control, samples, can_recorder)
    {
        if (configure)
        {
            configure(plan);
        }
        SimulationControllerOptions copts;
        copts.participant_name = std::string(config::kControllerName);
        copts.registry_uri = registry.uri;
        copts.required_participants = {std::move(participant_name)};
        copts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        copts.autonomous_participants = true;
        controller = std::make_unique<SimulationController>(std::move(copts));
        transport = std::make_unique<control_silkit::HubTransport>(control.hub(), controller->runtime());
        samples.tap(control.hub(), 10ms, [this] { return controller->runtime().now(); }, record_events,
                    recorder.active());
    }

    ~RecorderFixture()
    {
        samples.untap();
        transport.reset();
        controller.reset();
    }
};

} // namespace

// (a) Same-name restart (Gen 1 -> Gen 2 -> Gen 3):
// Records all generations with authoritative Hub first_step (never guessing from seq > 1),
// preserves real sample endpoints (30 ms, 80 ms), and records generation_changed gaps.
TEST_CASE(run_recorder_same_name_restart_records_all_generations_and_gaps)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();

    // Gen 1 connects before begin(); seq == 1 at 10ms, seq == 2 at 30ms.
    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    CHECK(find_peer(hub, "A")->generation == 1);
    fix.recorder.begin(*fix.transport);

    emit_sample(hub, c1, 1, 10ms, {control::Value{std::int64_t{100}}});
    emit_sample(hub, c1, 2, 30ms, {control::Value{std::int64_t{101}}});
    fix.recorder.drain();

    hub.agent_disconnected(c1);
    CHECK(hub.expect_late_join("A"));

    // Gen 2 connects after expect_late_join -> first_step_origin == "unknown", first sample at 80ms.
    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
    CHECK(find_peer(hub, "A")->generation == 2);
    emit_sample(hub, c2, 1, 80ms, {control::Value{std::int64_t{200}}});
    emit_sample(hub, c2, 2, 90ms, {control::Value{std::int64_t{201}}});
    fix.recorder.drain();

    hub.agent_disconnected(c2);

    // Gen 3 emits only seq == 2 (never seq == 1) -> Hub never latches first_step, proving
    // RunSamples/RunRecorder rely solely on Hub's authoritative FirstStep event.
    const control::ConnectionId c3 = hub.agent_connected(make_hello("A", "inc-3"), std::make_shared<DummyLink>());
    CHECK(find_peer(hub, "A")->generation == 3);
    emit_sample(hub, c3, 2, 120ms, {control::Value{std::int64_t{300}}});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c3);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{3});

    CHECK(rec->peer_generations()[0].participant == "A");
    CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
    CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(10ms)});
    CHECK(rec->peer_generations()[0].first_step_origin == "zero");
    CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{0});

    CHECK(rec->peer_generations()[1].participant == "A");
    CHECK_EQ(rec->peer_generations()[1].generation, std::uint64_t{2});
    CHECK(rec->peer_generations()[1].first_step == std::optional<SimTime>{at(80ms)});
    CHECK(rec->peer_generations()[1].first_step_origin == "unknown");
    CHECK_EQ(rec->peer_generations()[1].reconnects, std::uint64_t{0});

    CHECK(rec->peer_generations()[2].participant == "A");
    CHECK_EQ(rec->peer_generations()[2].generation, std::uint64_t{3});
    CHECK(!rec->peer_generations()[2].first_step.has_value());
    CHECK(rec->peer_generations()[2].first_step_origin == "unknown");
    CHECK_EQ(rec->peer_generations()[2].reconnects, std::uint64_t{0});

    CHECK_EQ(rec->series().size(), std::size_t{1});
    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{5});
    CHECK(s.first_sample == std::optional<SimTime>{at(10ms)});
    CHECK(s.last_sample == std::optional<SimTime>{at(120ms)});
    CHECK_EQ(s.gaps.size(), std::size_t{2});

    // Gap 1: real sample endpoints 30ms and 80ms preserved (50ms is strictly unobserved).
    CHECK(s.gaps[0].after == at(30ms));
    CHECK(s.gaps[0].before == std::optional<SimTime>{at(80ms)});
    CHECK(s.gaps[0].kind == "generation_changed");
    CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
    CHECK(s.gaps[0].to_generation == std::optional<std::uint64_t>{2});

    // Gap 2: 90ms -> 120ms (Gen 2 -> Gen 3).
    CHECK(s.gaps[1].after == at(90ms));
    CHECK(s.gaps[1].before == std::optional<SimTime>{at(120ms)});
    CHECK(s.gaps[1].kind == "generation_changed");
    CHECK_EQ(s.gaps[1].from_generation, std::uint64_t{2});
    CHECK(s.gaps[1].to_generation == std::optional<std::uint64_t>{3});

    const auto pts = emitted_points(s);
    CHECK_EQ(pts.size(), std::size_t{5});
    CHECK(pts[0].first == at(10ms) && pts[0].second == control::Value{std::int64_t{100}});
    CHECK(pts[1].first == at(30ms) && pts[1].second == control::Value{std::int64_t{101}});
    CHECK(pts[2].first == at(80ms) && pts[2].second == control::Value{std::int64_t{200}});
    CHECK(pts[3].first == at(90ms) && pts[3].second == control::Value{std::int64_t{201}});
    CHECK(pts[4].first == at(120ms) && pts[4].second == control::Value{std::int64_t{300}});
}

// (b) ABA incarnation reuse (inc-A -> inc-B -> inc-A):
// Keyed by authoritative Hub generation (1 -> 2 -> 3), preserving ABA monotonicity even across
// forget_peer() for registered participants, and checking PeerInfo::generation for unregistered peers.
TEST_CASE(run_recorder_aba_incarnation_reuse_distinguishes_gen3_from_gen1)
{
    // Unregistered peer still gets monotonic PeerInfo::generation >= 1 without allocating history.
    {
        control::Hub local_hub;
        const auto u1 = local_hub.agent_connected(make_hello("U", "inc-A"), std::make_shared<DummyLink>());
        CHECK_EQ(find_peer(local_hub, "U")->generation, std::uint64_t{1});
        local_hub.agent_disconnected(u1);
        const auto u1_re = local_hub.agent_connected(make_hello("U", "inc-A"), std::make_shared<DummyLink>());
        CHECK_EQ(find_peer(local_hub, "U")->generation, std::uint64_t{1});
        local_hub.agent_disconnected(u1_re);
        const auto u2 = local_hub.agent_connected(make_hello("U", "inc-B"), std::make_shared<DummyLink>());
        CHECK_EQ(find_peer(local_hub, "U")->generation, std::uint64_t{2});
        local_hub.agent_disconnected(u2);
        const auto u3 = local_hub.agent_connected(make_hello("U", "inc-A"), std::make_shared<DummyLink>());
        CHECK_EQ(find_peer(local_hub, "U")->generation, std::uint64_t{3});
        local_hub.agent_disconnected(u3);
    }

    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();

    // Gen 1: inc-A
    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-A"), std::make_shared<DummyLink>());
    CHECK_EQ(find_peer(hub, "A")->generation, std::uint64_t{1});
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c1, 1, 10ms, {control::Value{std::int64_t{10}}});
    hub.agent_disconnected(c1);
    CHECK(hub.forget_peer("A"));

    // Gen 2: inc-B (after forget_peer)
    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-B"), std::make_shared<DummyLink>());
    CHECK_EQ(find_peer(hub, "A")->generation, std::uint64_t{2});
    emit_sample(hub, c2, 1, 30ms, {control::Value{std::int64_t{20}}});
    hub.agent_disconnected(c2);
    CHECK(hub.forget_peer("A"));

    // Gen 3: reuses inc-A (after forget_peer -> still generation 3!)
    const control::ConnectionId c3 = hub.agent_connected(make_hello("A", "inc-A"), std::make_shared<DummyLink>());
    CHECK_EQ(find_peer(hub, "A")->generation, std::uint64_t{3});
    emit_sample(hub, c3, 1, 60ms, {control::Value{std::int64_t{30}}});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c3);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{3});
    CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
    CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(10ms)});
    CHECK_EQ(rec->peer_generations()[1].generation, std::uint64_t{2});
    CHECK(rec->peer_generations()[1].first_step == std::optional<SimTime>{at(30ms)});
    CHECK_EQ(rec->peer_generations()[2].generation, std::uint64_t{3});
    CHECK(rec->peer_generations()[2].first_step == std::optional<SimTime>{at(60ms)});

    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{3});
    CHECK_EQ(s.gaps.size(), std::size_t{2});
    CHECK(s.gaps[0].after == at(10ms) && s.gaps[0].before == std::optional<SimTime>{at(30ms)});
    CHECK(s.gaps[0].kind == "generation_changed");
    CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
    CHECK(s.gaps[0].to_generation == std::optional<std::uint64_t>{2});
    CHECK(s.gaps[1].after == at(30ms) && s.gaps[1].before == std::optional<SimTime>{at(60ms)});
    CHECK(s.gaps[1].kind == "generation_changed");
    CHECK_EQ(s.gaps[1].from_generation, std::uint64_t{2});
    CHECK(s.gaps[1].to_generation == std::optional<std::uint64_t>{3});
}

// (c) 0-sample new generation (inc-B connects, emits 0 samples, never runs seq == 1):
// peer_generations records Gen 2 with first_step == nullopt (NEVER 0) and series emits a trailing
// generation_changed gap (after: 30ms, before: nullopt, from_generation: 1, to_generation: 2).
TEST_CASE(run_recorder_zero_sample_new_generation_records_null_first_step_and_trailing_gap)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-A"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c1, 1, 10ms, {control::Value{std::int64_t{10}}});
    emit_sample(hub, c1, 2, 30ms, {control::Value{std::int64_t{11}}});
    fix.recorder.drain();
    hub.agent_disconnected(c1);

    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-B"), std::make_shared<DummyLink>());
    CHECK_EQ(find_peer(hub, "A")->generation, std::uint64_t{2});
    CHECK(!find_peer(hub, "A")->first_step.has_value());
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c2);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{2});
    CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
    CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(10ms)});
    CHECK_EQ(rec->peer_generations()[1].generation, std::uint64_t{2});
    CHECK(!rec->peer_generations()[1].first_step.has_value());
    CHECK_EQ(rec->peer_generations()[1].reconnects, std::uint64_t{0});

    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{2});
    CHECK_EQ(s.gaps.size(), std::size_t{1});
    CHECK(s.gaps[0].after == at(30ms));
    CHECK(!s.gaps[0].before.has_value());
    CHECK(s.gaps[0].kind == "generation_changed");
    CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
    CHECK(s.gaps[0].to_generation == std::optional<std::uint64_t>{2});
}

// (d) Same-incarnation reconnect (inc-A -> disconnect -> inc-A reconnect):
// Keeps generation == 1, increments reconnects == 1, preserves first_step, and emits a
// "disconnected" gap from generation 1 to generation 1.
TEST_CASE(run_recorder_same_incarnation_reconnect_records_reconnects_and_disconnected_gap)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-A"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c1, 1, 10ms, {control::Value{std::int64_t{42}}});
    emit_sample(hub, c1, 2, 20ms, {control::Value{std::int64_t{42}}});
    fix.recorder.drain();

    hub.agent_disconnected(c1);
    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-A"), std::make_shared<DummyLink>());
    CHECK(c2 != c1);
    CHECK_EQ(find_peer(hub, "A")->generation, std::uint64_t{1});
    CHECK(find_peer(hub, "A")->first_step == std::optional<SimTime>{at(10ms)});

    emit_sample(hub, c2, 3, 80ms, {control::Value{std::int64_t{42}}});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c2);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
    CHECK(rec->peer_generations()[0].participant == "A");
    CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
    CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(10ms)});
    CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});

    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{3});
    CHECK_EQ(s.gaps.size(), std::size_t{1});
    CHECK(s.gaps[0].after == at(20ms));
    CHECK(s.gaps[0].before == std::optional<SimTime>{at(80ms)});
    CHECK(s.gaps[0].kind == "disconnected");
    CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
    CHECK(s.gaps[0].to_generation == std::optional<std::uint64_t>{1});

    // Equal value 42 across reconnect gap MUST emit both [10ms, 42] and [80ms, 42].
    const auto pts = emitted_points(s);
    CHECK_EQ(pts.size(), std::size_t{2});
    CHECK(pts[0].first == at(10ms) && pts[0].second == control::Value{std::int64_t{42}});
    CHECK(pts[1].first == at(80ms) && pts[1].second == control::Value{std::int64_t{42}});
}

// (e) Equal-value boundary (42 at 0/10/20/30 ms -> gap -> 42 at 80/90 ms):
// Both direct TimelineRecord::sampled(..., break_hold=true) and end-to-end RunRecorder emit BOTH
// [0, 42] and [80, 42] (repeats == false) with gap {after: 30ms, before: 80ms}.
TEST_CASE(run_recorder_equal_value_boundary_breaks_hold_across_gap)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    const control::Value v42{std::int64_t{42}};
    emit_sample(hub, c1, 1, 0ms, {v42});
    emit_sample(hub, c1, 2, 10ms, {v42});
    emit_sample(hub, c1, 3, 20ms, {v42});
    emit_sample(hub, c1, 4, 30ms, {v42});
    hub.agent_disconnected(c1);

    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
    emit_sample(hub, c2, 1, 80ms, {v42});
    emit_sample(hub, c2, 2, 90ms, {v42});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c2);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{6});
    CHECK(s.first_sample == std::optional<SimTime>{at(0ms)});
    CHECK(s.last_sample == std::optional<SimTime>{at(90ms)});
    CHECK_EQ(s.samples.size(), std::size_t{2});
    CHECK(s.samples[0].first == at(0ms) && s.samples[0].last == at(30ms) && !s.samples[0].repeats);
    CHECK(s.samples[1].first == at(80ms) && s.samples[1].last == at(90ms) && !s.samples[1].repeats);

    const auto pts = emitted_points(s);
    CHECK_EQ(pts.size(), std::size_t{2});
    CHECK(pts[0].first == at(0ms) && pts[0].second == v42);
    CHECK(pts[1].first == at(80ms) && pts[1].second == v42);

    CHECK_EQ(s.gaps.size(), std::size_t{1});
    CHECK(s.gaps[0].after == at(30ms));
    CHECK(s.gaps[0].before == std::optional<SimTime>{at(80ms)});
    CHECK(s.gaps[0].kind == "generation_changed");
    CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
    CHECK(s.gaps[0].to_generation == std::optional<std::uint64_t>{2});
}

// (f) Schema change across restart:
// Real in-process SIL Kit ECUs across 3 generations:
// - Gen 1: [x:Int=10, y:Int=20, mode:Enum{OFF,ON}=0]
// - Gen 2: reordered [y:Int=999, x:Int=777, mode:Enum{OFF,ON}=1] -> rebinds cleanly, no misread!
// - Gen 3: [x:Real=3.5, y:Int=555, mode:Enum{OFF,RUN}=1] -> x & mode unbind cleanly with
//   schema_incompatible trailing gap (no misread, no fabricated 0), while compatible sibling y
//   continues recording!
TEST_CASE(run_recorder_schema_change_across_restart_rebinds_and_flags_incompatible)
{
    const auto rv_x = make_recorded_int("A", "x");
    const auto rv_y = make_recorded_int("A", "y");
    const auto rv_mode = make_recorded_enum("A", "mode", {{"OFF", 0}, {"ON", 1}});

    RecorderFixture fix("A", {rv_x, rv_y, rv_mode});
    CHECK(fix.recorder.active());

    fix.controller->set_start_window([&](const StartWindow&) {
        const auto report =
            fix.transport->wait_for_hellos({"A"}, std::chrono::steady_clock::now() + scaled_timeout(30s));
        CHECK_EQ(report.connected.size(), std::size_t{1});
        fix.recorder.begin(*fix.transport);
    });

    // Gen 1: [x=10, y=20, mode=0]
    auto gen1 = std::make_unique<InProcessSchemaEcu>("A", fix.registry.uri, /*wait_for_controller=*/true,
                                                     [](control::Agent& a) {
                                                         a.output("x", [] { return std::int64_t{10}; });
                                                         a.output("y", [] { return std::int64_t{20}; });
                                                         a.output_enum("mode", [] { return std::int64_t{0}; },
                                                                       {{"OFF", 0}, {"ON", 1}});
                                                     });
    gen1->start_async();
    fix.controller->start(scaled_timeout(30s));
    gen1->join_start();

    CHECK(fix.controller->wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(0ms)});
    CHECK(fix.control.hub().wait_settled({"A"}, at(0ms), scaled_timeout(30s)));
    CHECK(eventually([&] { return fix.samples.observed_samples(0).count >= 1; }, 10s));
    fix.recorder.drain();

    const auto gen1_peer = find_peer(fix.control.hub(), "A");
    CHECK(gen1_peer.has_value() && gen1_peer->connected);
    const control::ConnectionId conn1 = gen1_peer->connection_id;
    CHECK_EQ(gen1_peer->generation, std::uint64_t{1});

    // Stop Gen 1 individually and advance 10ms while A is stopped so Gen 2 joins strictly after 0ms.
    CHECK(fix.controller->accept_individual_stop("A").status == PeerStopAcceptStatus::Accepted);
    gen1->stop();
    gen1.reset();
    CHECK(eventually([&] {
        const auto p = find_peer(fix.control.hub(), "A");
        return p.has_value() && !p->connected;
    }, 10s));
    fix.controller->step(10ms);
    CHECK(fix.controller->wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(10ms)});

    // Gen 2: reorders variables to [y=999, x=777, mode=1].
    const std::uint64_t before_gen2 = fix.samples.observed_samples(0).count;
    auto gen2 = std::make_unique<InProcessSchemaEcu>("A", fix.registry.uri, /*wait_for_controller=*/false,
                                                     [](control::Agent& a) {
                                                         a.output("y", [] { return std::int64_t{999}; });
                                                         a.output("x", [] { return std::int64_t{777}; });
                                                         a.output_enum("mode", [] { return std::int64_t{1}; },
                                                                       {{"OFF", 0}, {"ON", 1}});
                                                     });
    gen2->start_async();
    gen2->join_start();
    CHECK(eventually([&] {
        const auto p = find_peer(fix.control.hub(), "A");
        return p.has_value() && p->connected && p->connection_id != conn1;
    }, 10s));
    const auto gen2_peer = find_peer(fix.control.hub(), "A");
    CHECK(gen2_peer.has_value() && gen2_peer->generation == 2);

    fix.controller->step(10ms);
    CHECK(fix.controller->wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(20ms)});
    CHECK(eventually([&] { return fix.samples.observed_samples(0).count > before_gen2; }, 10s));
    fix.recorder.drain();

    const control::ConnectionId conn2 = gen2_peer->connection_id;
    gen2->stop();
    gen2.reset();
    CHECK(eventually([&] {
        const auto p = find_peer(fix.control.hub(), "A");
        return p.has_value() && !p->connected;
    }, 10s));
    fix.controller->step(10ms);
    CHECK(fix.controller->wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(30ms)});

    // Gen 3: x becomes Real, mode changes enum ON -> RUN, y remains compatible Int=555.
    const std::uint64_t before_gen3 = fix.samples.observed_samples(0).count;
    auto gen3 = std::make_unique<InProcessSchemaEcu>("A", fix.registry.uri, /*wait_for_controller=*/false,
                                                     [](control::Agent& a) {
                                                         a.output("x", [] { return 3.5; });
                                                         a.output("y", [] { return std::int64_t{555}; });
                                                         a.output_enum("mode", [] { return std::int64_t{1}; },
                                                                       {{"OFF", 0}, {"RUN", 1}});
                                                     });
    gen3->start_async();
    gen3->join_start();
    CHECK(eventually([&] {
        const auto p = find_peer(fix.control.hub(), "A");
        return p.has_value() && p->connected && p->connection_id != conn2;
    }, 10s));
    const auto gen3_peer = find_peer(fix.control.hub(), "A");
    CHECK(gen3_peer.has_value() && gen3_peer->generation == 3);

    fix.controller->step(10ms);
    CHECK(fix.controller->wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(40ms)});
    CHECK(eventually([&] { return fix.samples.observed_samples(0).count > before_gen3; }, 10s));
    fix.recorder.drain();

    fix.control.hub().mark_run_ending();
    gen3->stop();
    gen3.reset();
    fix.controller->stop("done");
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{3});
    CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
    CHECK_EQ(rec->peer_generations()[1].generation, std::uint64_t{2});
    CHECK_EQ(rec->peer_generations()[2].generation, std::uint64_t{3});

    const auto& series = rec->series();
    CHECK_EQ(series.size(), std::size_t{3});

    // Series 0 (x): Gen 1 = 10 @ 0ms, Gen 2 = 777 (NOT 999!), Gen 3 = unbound (schema_incompatible).
    const auto x_pts = emitted_points(series[0]);
    CHECK_EQ(x_pts.size(), std::size_t{2});
    CHECK(x_pts[0].first == at(0ms) && x_pts[0].second == control::Value{std::int64_t{10}});
    CHECK(x_pts[1].first >= at(10ms) && x_pts[1].second == control::Value{std::int64_t{777}});
    CHECK_EQ(series[0].gaps.size(), std::size_t{2});
    CHECK(series[0].gaps[0].kind == "generation_changed" && series[0].gaps[0].after == at(0ms) &&
          series[0].gaps[0].before == std::optional<SimTime>{x_pts[1].first} &&
          series[0].gaps[0].from_generation == 1 && series[0].gaps[0].to_generation == std::optional<std::uint64_t>{2});
    CHECK(series[0].gaps[1].kind == "schema_incompatible" && series[0].gaps[1].after >= x_pts[1].first &&
          !series[0].gaps[1].before.has_value() &&
          series[0].gaps[1].from_generation == 2 && series[0].gaps[1].to_generation == std::optional<std::uint64_t>{3});

    // Series 1 (y): compatible across ALL 3 generations (20 @ 0ms, 999 in Gen 2, 555 in Gen 3).
    const auto y_pts = emitted_points(series[1]);
    CHECK_EQ(y_pts.size(), std::size_t{3});
    CHECK(y_pts[0].first == at(0ms) && y_pts[0].second == control::Value{std::int64_t{20}});
    CHECK(y_pts[1].first == x_pts[1].first && y_pts[1].second == control::Value{std::int64_t{999}});
    CHECK(y_pts[2].first > y_pts[1].first && y_pts[2].second == control::Value{std::int64_t{555}});
    CHECK_EQ(series[1].gaps.size(), std::size_t{2});
    CHECK(series[1].gaps[0].kind == "generation_changed" && series[1].gaps[0].from_generation == 1 &&
          series[1].gaps[0].to_generation == std::optional<std::uint64_t>{2});
    CHECK(series[1].gaps[1].kind == "generation_changed" && series[1].gaps[1].from_generation == 2 &&
          series[1].gaps[1].to_generation == std::optional<std::uint64_t>{3});

    // Series 2 (mode): Gen 1 = 0, Gen 2 = 1, Gen 3 = unbound (enum items changed -> schema_incompatible).
    const auto mode_pts = emitted_points(series[2]);
    CHECK_EQ(mode_pts.size(), std::size_t{2});
    CHECK(mode_pts[0].first == at(0ms) && mode_pts[0].second == control::Value{std::int64_t{0}});
    CHECK(mode_pts[1].first == x_pts[1].first && mode_pts[1].second == control::Value{std::int64_t{1}});
    CHECK_EQ(series[2].gaps.size(), std::size_t{2});
    CHECK(series[2].gaps[1].kind == "schema_incompatible" && !series[2].gaps[1].before.has_value());
}

// (f2) Missing variable in Gen 2 unbinds cleanly with schema_incompatible while sibling continues.
TEST_CASE(run_recorder_missing_variable_in_new_generation_emits_schema_incompatible)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x"), make_recorded_int("A", "y")});
    control::Hub& hub = fix.control.hub();

    const control::ConnectionId c1 =
        hub.agent_connected(make_hello("A", "inc-1", {make_int_var("x"), make_int_var("y")}), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c1, 1, 0ms, {control::Value{std::int64_t{1}}, control::Value{std::int64_t{2}}});
    hub.agent_disconnected(c1);

    // Gen 2 drops "x" completely and keeps "y".
    const control::ConnectionId c2 =
        hub.agent_connected(make_hello("A", "inc-2", {make_int_var("y")}), std::make_shared<DummyLink>());
    emit_sample(hub, c2, 1, 50ms, {control::Value{std::int64_t{22}}});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c2);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    const auto& sx = rec->series()[0];
    const auto& sy = rec->series()[1];
    CHECK_EQ(sx.sample_count, std::uint64_t{1});
    CHECK_EQ(sx.gaps.size(), std::size_t{1});
    CHECK(sx.gaps[0].after == at(0ms) && !sx.gaps[0].before.has_value() && sx.gaps[0].kind == "schema_incompatible" &&
          sx.gaps[0].from_generation == 1 && sx.gaps[0].to_generation == std::optional<std::uint64_t>{2});

    CHECK_EQ(sy.sample_count, std::uint64_t{2});
    CHECK_EQ(sy.gaps.size(), std::size_t{1});
    CHECK(sy.gaps[0].after == at(0ms) && sy.gaps[0].before == std::optional<SimTime>{at(50ms)} &&
          sy.gaps[0].kind == "generation_changed");
}

// (g) Multiple gaps in one series: same-gen reconnect + generation restart + trailing disconnect.
TEST_CASE(run_recorder_multiple_gaps_in_one_series)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c1, 1, 0ms, {control::Value{std::int64_t{1}}});
    emit_sample(hub, c1, 2, 10ms, {control::Value{std::int64_t{2}}});
    hub.agent_disconnected(c1);

    // Reconnect same generation
    const control::ConnectionId c1b = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    emit_sample(hub, c1b, 3, 40ms, {control::Value{std::int64_t{3}}});
    hub.agent_disconnected(c1b);

    // Restart to Gen 2
    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
    emit_sample(hub, c2, 1, 80ms, {control::Value{std::int64_t{4}}});
    emit_sample(hub, c2, 2, 90ms, {control::Value{std::int64_t{5}}});
    // Disconnect Gen 2 before run ends -> trailing disconnected gap
    hub.agent_disconnected(c2);
    fix.recorder.drain();

    hub.mark_run_ending();
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{2});
    CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});
    CHECK_EQ(rec->peer_generations()[1].reconnects, std::uint64_t{0});

    const auto& s = rec->series()[0];
    CHECK_EQ(s.gaps.size(), std::size_t{3});
    CHECK(s.gaps[0].after == at(10ms) && s.gaps[0].before == std::optional<SimTime>{at(40ms)} &&
          s.gaps[0].kind == "disconnected" && s.gaps[0].from_generation == 1 &&
          s.gaps[0].to_generation == std::optional<std::uint64_t>{1});
    CHECK(s.gaps[1].after == at(40ms) && s.gaps[1].before == std::optional<SimTime>{at(80ms)} &&
          s.gaps[1].kind == "generation_changed" && s.gaps[1].from_generation == 1 &&
          s.gaps[1].to_generation == std::optional<std::uint64_t>{2});
    CHECK(s.gaps[2].after == at(90ms) && !s.gaps[2].before.has_value() &&
          s.gaps[2].kind == "disconnected" && s.gaps[2].from_generation == 2 &&
          !s.gaps[2].to_generation.has_value());
}

// (h) Pre-begin connect + seq == 1 preservation, TOCTOU immunity, clean vs fault run-end:
// 1. Pre-begin seq == 1 sample is preserved (both direct Hub and real SIL Kit ECU).
// 2. Clean shutdown after mark_run_ending() does NOT fabricate a trailing gap.
// 3. Fault end (agent_ended(..., clean=false)) after mark_run_ending() DOES emit a trailing gap.
TEST_CASE(run_recorder_pre_begin_seq1_and_shutdown_reconciliation)
{
    // Subcase 1: Pre-begin connect + seq == 1 + clean mark_run_ending() shutdown (no fake trailing gap).
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-A"), std::make_shared<DummyLink>());
        emit_sample(hub, c1, 1, 0ms, {control::Value{std::int64_t{42}}});

        // begin() runs AFTER seq == 1 at 0ms already arrived.
        fix.recorder.begin(*fix.transport);
        emit_sample(hub, c1, 2, 10ms, {control::Value{std::int64_t{43}}});
        fix.recorder.drain();

        // Clean shutdown: mark_run_ending() followed by clean disconnect must NOT fabricate a gap.
        hub.mark_run_ending();
        hub.agent_ended(c1, "clean shutdown", /*clean=*/true);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
        CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(0ms)});
        const auto& s = rec->series()[0];
        CHECK_EQ(s.sample_count, std::uint64_t{2});
        CHECK(s.first_sample == std::optional<SimTime>{at(0ms)});
        CHECK(s.last_sample == std::optional<SimTime>{at(10ms)});
        CHECK(s.gaps.empty());
    }

    // Subcase 2: Fault end (clean=false) AFTER mark_run_ending() MUST emit a trailing disconnected gap.
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-A"), std::make_shared<DummyLink>());
        fix.recorder.begin(*fix.transport);
        emit_sample(hub, c1, 1, 0ms, {control::Value{std::int64_t{42}}});
        emit_sample(hub, c1, 2, 10ms, {control::Value{std::int64_t{43}}});
        fix.recorder.drain();

        hub.mark_run_ending();
        hub.agent_ended(c1, "participant error", /*clean=*/false);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        const auto& s = rec->series()[0];
        CHECK_EQ(s.gaps.size(), std::size_t{1});
        CHECK(s.gaps[0].after == at(10ms));
        CHECK(!s.gaps[0].before.has_value());
        CHECK(s.gaps[0].kind == "disconnected");
        CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
        CHECK(!s.gaps[0].to_generation.has_value());
    }

    // Subcase 3: Concurrent restart before begin() seeds live Gen 2 (ZERO TOCTOU).
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-A"), std::make_shared<DummyLink>());
        hub.agent_disconnected(c1);
        const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-B"), std::make_shared<DummyLink>());
        emit_sample(hub, c2, 1, 10ms, {control::Value{std::int64_t{7}}});

        fix.recorder.begin(*fix.transport);
        emit_sample(hub, c2, 2, 20ms, {control::Value{std::int64_t{8}}});
        fix.recorder.drain();

        hub.mark_run_ending();
        hub.agent_disconnected(c2);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
        CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{2});
        CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(10ms)});
        const auto& s = rec->series()[0];
        CHECK_EQ(s.sample_count, std::uint64_t{2});
        CHECK(s.first_sample == std::optional<SimTime>{at(10ms)});
        CHECK(s.last_sample == std::optional<SimTime>{at(20ms)});
        CHECK(s.gaps.empty());
    }

    // Subcase 4: Real SIL Kit ECU where seq == 1 at 0ms arrives before RunRecorder::begin().
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        std::atomic<std::int64_t> counter{0};
        auto ecu = std::make_unique<InProcessSchemaEcu>("A", fix.registry.uri, /*wait_for_controller=*/true,
                                                        [&counter](control::Agent& a) {
                                                            a.output("x", [&counter] { return counter.fetch_add(1) + 100; });
                                                        });
        ecu->start_async();
        fix.controller->start(scaled_timeout(30s));
        ecu->join_start();

        const auto hellos =
            fix.transport->wait_for_hellos({"A"}, std::chrono::steady_clock::now() + scaled_timeout(30s));
        CHECK_EQ(hellos.connected.size(), std::size_t{1});
        CHECK(fix.controller->wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(0ms)});
        CHECK(fix.control.hub().wait_settled({"A"}, at(0ms), scaled_timeout(30s)));
        CHECK(fix.control.hub().latest("A") != nullptr && fix.control.hub().latest("A")->sequence == 1);

        // begin() runs AFTER seq == 1 already arrived; 0ms sample MUST be preserved!
        fix.recorder.begin(*fix.transport);
        fix.controller->step(10ms);
        CHECK(fix.controller->wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(10ms)});
        CHECK(fix.control.hub().wait_settled({"A"}, at(10ms), scaled_timeout(30s)));
        fix.recorder.drain();

        fix.control.hub().mark_run_ending();
        ecu->stop();
        ecu.reset();
        fix.controller->stop("done");
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
        CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(0ms)});
        const auto& s = rec->series()[0];
        CHECK(s.sample_count >= 2);
        CHECK(s.first_sample == std::optional<SimTime>{at(0ms)});
        CHECK(s.gaps.empty());
    }
}

// (i) Adjacent paths: TimelineRecord::close(to) clamping & drop_oldest() capacity eviction with gaps.
TEST_CASE(timeline_record_close_clamping_and_drop_oldest_with_gaps)
{
    const auto rv = make_recorded_int("A", "x");

    // 1. close(to) clamps gaps (after > to dropped, before > to -> nullopt), clears first_step > to,
    //    and sorts peer_generations by (participant, generation).
    {
        scenario::TimelineRecord rec({&rv, 1});
        rec.peer_generation(scenario::PeerGeneration{"B", 2, at(90ms), "unknown", 0});
        rec.peer_generation(scenario::PeerGeneration{"A", 2, at(80ms), "unknown", 1});
        rec.peer_generation(scenario::PeerGeneration{"A", 1, at(10ms), "zero", 0});

        rec.sampled(0, at(10ms), control::Value{std::int64_t{1}});
        rec.sampled(0, at(30ms), control::Value{std::int64_t{2}});
        rec.series_gap(0, scenario::SeriesGap{at(30ms), at(80ms), "generation_changed", 1, 2});
        rec.sampled(0, at(80ms), control::Value{std::int64_t{3}}, /*break_hold=*/true);
        rec.series_gap(0, scenario::SeriesGap{at(80ms), at(100ms), "disconnected", 2, 2});
        rec.sampled(0, at(100ms), control::Value{std::int64_t{4}}, /*break_hold=*/true);

        rec.close(at(50ms));

        // Sorted by (participant, generation), with first_step > 50ms cleared to nullopt.
        CHECK_EQ(rec.peer_generations().size(), std::size_t{3});
        CHECK(rec.peer_generations()[0].participant == "A" && rec.peer_generations()[0].generation == 1 &&
              rec.peer_generations()[0].first_step == std::optional<SimTime>{at(10ms)});
        CHECK(rec.peer_generations()[1].participant == "A" && rec.peer_generations()[1].generation == 2 &&
              !rec.peer_generations()[1].first_step.has_value());
        CHECK(rec.peer_generations()[2].participant == "B" && rec.peer_generations()[2].generation == 2 &&
              !rec.peer_generations()[2].first_step.has_value());

        const auto& s = rec.series()[0];
        CHECK_EQ(s.sample_count, std::uint64_t{2});
        CHECK(s.last_sample == std::optional<SimTime>{at(30ms)});
        // Gap 1 (30..80) clamped to trailing (30..null); Gap 2 (80..100) dropped because after > 50ms.
        CHECK_EQ(s.gaps.size(), std::size_t{1});
        CHECK(s.gaps[0].after == at(30ms));
        CHECK(!s.gaps[0].before.has_value());
        CHECK(s.gaps[0].kind == "generation_changed");
    }

    // 2. drop_oldest() evicts gaps wholly within the dropped prefix (*before <= oldest) while
    //    preserving gaps after oldest and keeping limits.dropped strictly capacity-only.
    {
        scenario::TimelineLimits limits;
        limits.points_per_series = 3;
        limits.points_total = 10;
        scenario::TimelineRecord rec({&rv, 1}, limits);

        rec.sampled(0, at(0ms), control::Value{std::int64_t{1}});
        rec.series_gap(0, scenario::SeriesGap{at(0ms), at(20ms), "disconnected", 1, 1});
        rec.sampled(0, at(20ms), control::Value{std::int64_t{2}}, /*break_hold=*/true);
        rec.series_gap(0, scenario::SeriesGap{at(20ms), at(50ms), "generation_changed", 1, 2});
        rec.sampled(0, at(50ms), control::Value{std::int64_t{3}}, /*break_hold=*/true);
        rec.sampled(0, at(60ms), control::Value{std::int64_t{4}});
        rec.series_gap(0, scenario::SeriesGap{at(60ms), std::nullopt, "disconnected", 2, std::nullopt});

        rec.close(at(60ms));

        const auto& s = rec.series()[0];
        // 4 points inserted with limit 3 -> oldest point (0ms) dropped; kept points are 20ms, 50ms, 60ms.
        CHECK_EQ(s.dropped, std::uint64_t{1});
        CHECK(s.dropped_from == std::optional<SimTime>{at(0ms)});
        CHECK(s.dropped_before == std::optional<SimTime>{at(20ms)});
        // Gap [0..20] has before == 20 <= oldest (20) -> dropped; gaps [20..50] and [60..null] preserved!
        CHECK_EQ(s.gaps.size(), std::size_t{2});
        CHECK(s.gaps[0].after == at(20ms) && s.gaps[0].before == std::optional<SimTime>{at(50ms)});
        CHECK(s.gaps[1].after == at(60ms) && !s.gaps[1].before.has_value());
    }

    // 3. drop_oldest() also evicts an open gap (before == nullopt) whose after < oldest.
    {
        scenario::TimelineLimits limits;
        limits.points_per_series = 2;
        limits.points_total = 10;
        scenario::TimelineRecord rec({&rv, 1}, limits);

        rec.sampled(0, at(10ms), control::Value{std::int64_t{1}});
        rec.series_gap(0, scenario::SeriesGap{at(10ms), std::nullopt, "disconnected", 1, std::nullopt});
        rec.sampled(0, at(30ms), control::Value{std::int64_t{2}}, /*break_hold=*/true);
        rec.sampled(0, at(40ms), control::Value{std::int64_t{3}});
        rec.series_gap(0, scenario::SeriesGap{at(40ms), std::nullopt, "disconnected", 1, std::nullopt});
        rec.close(at(40ms));

        const auto& s = rec.series()[0];
        CHECK_EQ(s.dropped, std::uint64_t{1});
        CHECK(s.dropped_before == std::optional<SimTime>{at(30ms)});
        CHECK_EQ(s.gaps.size(), std::size_t{1});
        CHECK(s.gaps[0].after == at(40ms) && !s.gaps[0].before.has_value());
    }
}

// Regression (B1): Pre-begin disconnect + reconnect preserves exact transition order, emitting the
// disconnected gap and breaking equal-value RLE hold across the unobserved disconnect.
TEST_CASE(run_recorder_pre_begin_disconnect_reconnect_preserves_gap_order)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();
    const control::Value v42{std::int64_t{42}};

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    emit_sample(hub, c1, 1, 0ms, {v42});
    hub.agent_disconnected(c1);
    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    emit_sample(hub, c2, 2, 50ms, {v42});

    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c2, 3, 60ms, {v42});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c2);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
    CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
    CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(0ms)});
    CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});

    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{3});
    const auto pts = emitted_points(s);
    CHECK_EQ(pts.size(), std::size_t{2});
    CHECK(pts[0].first == at(0ms) && pts[0].second == v42);
    CHECK(pts[1].first == at(50ms) && pts[1].second == v42);
    CHECK_EQ(s.gaps.size(), std::size_t{1});
    CHECK(s.gaps[0].after == at(0ms));
    CHECK(s.gaps[0].before == std::optional<SimTime>{at(50ms)});
    CHECK(s.gaps[0].kind == "disconnected");
    CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
    CHECK(s.gaps[0].to_generation == std::optional<std::uint64_t>{1});
}

// Regression (B2): Direct same-incarnation connection replacement in Hub::agent_connected()
// (without prior agent_disconnected()) records reconnects == 1, emits a disconnected gap, and
// breaks equal-value RLE hold.
TEST_CASE(run_recorder_direct_same_incarnation_replacement_emits_gap_and_breaks_hold)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();
    const control::Value v42{std::int64_t{42}};

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c1, 1, 0ms, {v42});
    emit_sample(hub, c1, 2, 10ms, {v42});

    // Replace active connection c1 directly with c2 of the same incarnation (no agent_disconnected).
    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    CHECK(c2 != c1);
    hub.agent_disconnected(c1); // late EOF of replaced link must be ignored
    emit_sample(hub, c2, 3, 50ms, {v42});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c2);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
    CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
    CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});

    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{3});
    const auto pts = emitted_points(s);
    CHECK_EQ(pts.size(), std::size_t{2});
    CHECK(pts[0].first == at(0ms) && pts[0].second == v42);
    CHECK(pts[1].first == at(50ms) && pts[1].second == v42);
    CHECK_EQ(s.gaps.size(), std::size_t{1});
    CHECK(s.gaps[0].after == at(10ms));
    CHECK(s.gaps[0].before == std::optional<SimTime>{at(50ms)});
    CHECK(s.gaps[0].kind == "disconnected");
    CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
    CHECK(s.gaps[0].to_generation == std::optional<std::uint64_t>{1});
}

// Regression (B3): Same-incarnation reconnect after Hub::forget_peer() preserves first_step,
// keeps generation == 1, increments reconnects == 1 (does not fire Connected twice), and preserves
// pre-begin seq == 1 samples.
TEST_CASE(run_recorder_same_incarnation_reconnect_after_forget_peer_preserves_generation)
{
    // Subcase 1: Mid-run forget_peer() followed by same-incarnation reconnect.
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        fix.recorder.begin(*fix.transport);
        emit_sample(hub, c1, 1, 0ms, {control::Value{std::int64_t{10}}});
        hub.agent_disconnected(c1);
        CHECK(hub.forget_peer("A"));

        const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        const auto p = find_peer(hub, "A");
        CHECK(p.has_value() && p->generation == 1 && !p->first_step.has_value());
        emit_sample(hub, c2, 2, 50ms, {control::Value{std::int64_t{10}}});
        fix.recorder.drain();

        hub.mark_run_ending();
        hub.agent_disconnected(c2);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
        CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
        CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(0ms)});
        CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});

        const auto& s = rec->series()[0];
        CHECK_EQ(s.sample_count, std::uint64_t{2});
        CHECK_EQ(emitted_points(s).size(), std::size_t{2});
        CHECK_EQ(s.gaps.size(), std::size_t{1});
        CHECK(s.gaps[0].after == at(0ms) && s.gaps[0].before == std::optional<SimTime>{at(50ms)} &&
              s.gaps[0].kind == "disconnected" && s.gaps[0].from_generation == 1 &&
              s.gaps[0].to_generation == std::optional<std::uint64_t>{1});
    }

    // Subcase 2: Pre-begin forget_peer() followed by same-incarnation reconnect preserves seq == 1.
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        emit_sample(hub, c1, 1, 0ms, {control::Value{std::int64_t{10}}});
        hub.agent_disconnected(c1);
        CHECK(hub.forget_peer("A"));

        const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        emit_sample(hub, c2, 2, 20ms, {control::Value{std::int64_t{10}}});

        fix.recorder.begin(*fix.transport);
        fix.recorder.drain();

        hub.mark_run_ending();
        hub.agent_disconnected(c2);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
        CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
        CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(0ms)});
        CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});

        const auto& s = rec->series()[0];
        CHECK_EQ(s.sample_count, std::uint64_t{2});
        CHECK(s.first_sample == std::optional<SimTime>{at(0ms)});
        CHECK(s.last_sample == std::optional<SimTime>{at(20ms)});
        CHECK_EQ(s.gaps.size(), std::size_t{1});
        CHECK(s.gaps[0].after == at(0ms) && s.gaps[0].before == std::optional<SimTime>{at(20ms)} &&
              s.gaps[0].kind == "disconnected");
    }
}

// Regression (B4): Retrograde timestamps on restart (e.g. unsynchronized peer resetting clock
// 50ms -> 10ms) are dropped rather than emitting invalid non-monotonic points or before < after gaps.
TEST_CASE(run_recorder_retrograde_restart_timestamp_preserves_monotonic_timeline)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c1, 1, 50ms, {control::Value{std::int64_t{10}}});
    hub.agent_disconnected(c1);

    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
    // Retrograde sample at 10ms (< 50ms) must be dropped, leaving the gap open.
    emit_sample(hub, c2, 1, 10ms, {control::Value{std::int64_t{20}}});
    // Later monotonic sample at 60ms (>= 50ms) closes the gap cleanly.
    emit_sample(hub, c2, 2, 60ms, {control::Value{std::int64_t{30}}});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c2);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{2});
    CHECK(s.first_sample == std::optional<SimTime>{at(50ms)});
    CHECK(s.last_sample == std::optional<SimTime>{at(60ms)});
    const auto pts = emitted_points(s);
    CHECK_EQ(pts.size(), std::size_t{2});
    CHECK(pts[0].first == at(50ms) && pts[0].second == control::Value{std::int64_t{10}});
    CHECK(pts[1].first == at(60ms) && pts[1].second == control::Value{std::int64_t{30}});
    CHECK_EQ(s.gaps.size(), std::size_t{1});
    CHECK(s.gaps[0].after == at(50ms) && s.gaps[0].before == std::optional<SimTime>{at(60ms)} &&
          s.gaps[0].kind == "generation_changed" && s.gaps[0].from_generation == 1 &&
          s.gaps[0].to_generation == std::optional<std::uint64_t>{2});
}

// Regression (NB-1): Post-mark_run_ending() true ABA (inc-1 -> inc-2 -> inc-1) never attributes
// post-end Gen 3 samples to Gen 1.
TEST_CASE(run_recorder_post_run_ending_aba_blocks_sample_misattribution)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")});
    control::Hub& hub = fix.control.hub();

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, c1, 1, 10ms, {control::Value{std::int64_t{100}}});
    fix.recorder.drain();

    hub.mark_run_ending();
    hub.agent_disconnected(c1);
    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
    hub.agent_disconnected(c2);
    const control::ConnectionId c3 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    emit_sample(hub, c3, 1, 50ms, {control::Value{std::int64_t{999}}});

    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    const auto& s = rec->series()[0];
    CHECK_EQ(s.sample_count, std::uint64_t{1});
    CHECK(s.last_sample == std::optional<SimTime>{at(10ms)});
    CHECK(s.samples.at(0).value == control::Value{std::int64_t{100}});
}

// Regression (R2-B1): Pre-begin rec_pre_begin_items cap overflow (>= 64) still preserves
// Disconnected/Reconnected lifecycle transitions, reconnects count, gaps, and RunRecorder's
// live connected state for post-mark_run_ending() fault reconciliation.
TEST_CASE(run_recorder_pre_begin_overflow_preserves_disconnect_reconnect_and_crash_reconciliation)
{
    const control::Value v42{std::int64_t{42}};

    // Subcase 1 (R2-B1d-1): 64 pre-begin samples + disconnect + reconnect -> begin() -> 42@700ms -> clean end.
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        for (int k = 0; k < 64; ++k)
        {
            emit_sample(hub, c1, static_cast<std::uint64_t>(k + 1), std::chrono::milliseconds{k * 10}, {v42});
        }
        hub.agent_disconnected(c1);
        const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());

        fix.recorder.begin(*fix.transport);
        emit_sample(hub, c2, 65, 700ms, {v42});
        fix.recorder.drain();

        hub.mark_run_ending();
        hub.agent_disconnected(c2);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
        CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
        CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(0ms)});
        CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});

        const auto& s = rec->series()[0];
        CHECK_EQ(s.sample_count, std::uint64_t{65});
        const auto pts = emitted_points(s);
        CHECK_EQ(pts.size(), std::size_t{2});
        CHECK(pts[0].first == at(0ms) && pts[0].second == v42);
        CHECK(pts[1].first == at(700ms) && pts[1].second == v42);
        CHECK_EQ(s.gaps.size(), std::size_t{1});
        CHECK(s.gaps[0].after == at(630ms));
        CHECK(s.gaps[0].before == std::optional<SimTime>{at(700ms)});
        CHECK(s.gaps[0].kind == "disconnected");
        CHECK_EQ(s.gaps[0].from_generation, std::uint64_t{1});
        CHECK(s.gaps[0].to_generation == std::optional<std::uint64_t>{1});
    }

    // Subcase 2 (R2-B1d-2): 63 pre-begin samples + disconnect (#64) + reconnect (#65 overflow)
    // -> begin() -> 42@700ms -> mark_run_ending() -> agent_ended(clean=false) -> finish().
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        for (int k = 0; k < 63; ++k)
        {
            emit_sample(hub, c1, static_cast<std::uint64_t>(k + 1), std::chrono::milliseconds{k * 10}, {v42});
        }
        hub.agent_disconnected(c1);
        const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());

        fix.recorder.begin(*fix.transport);
        emit_sample(hub, c2, 64, 700ms, {v42});
        fix.recorder.drain();

        hub.mark_run_ending();
        hub.agent_ended(c2, "crash after run_ending", /*clean=*/false);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
        CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});

        const auto& s = rec->series()[0];
        CHECK_EQ(s.sample_count, std::uint64_t{64});
        const auto pts = emitted_points(s);
        CHECK_EQ(pts.size(), std::size_t{2});
        CHECK(pts[0].first == at(0ms) && pts[0].second == v42);
        CHECK(pts[1].first == at(700ms) && pts[1].second == v42);
        CHECK_EQ(s.gaps.size(), std::size_t{2});
        CHECK(s.gaps[0].after == at(620ms) && s.gaps[0].before == std::optional<SimTime>{at(700ms)} &&
              s.gaps[0].kind == "disconnected" && s.gaps[0].from_generation == 1 &&
              s.gaps[0].to_generation == std::optional<std::uint64_t>{1});
        CHECK(s.gaps[1].after == at(700ms) && !s.gaps[1].before.has_value() &&
              s.gaps[1].kind == "disconnected" && s.gaps[1].from_generation == 1 &&
              !s.gaps[1].to_generation.has_value());
    }

    // Subcase 3 (adjacent): 64 pre-begin samples + disconnect + reconnect + disconnect -> begin() -> finish().
    {
        RecorderFixture fix("A", {make_recorded_int("A", "x")});
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        for (int k = 0; k < 64; ++k)
        {
            emit_sample(hub, c1, static_cast<std::uint64_t>(k + 1), std::chrono::milliseconds{k * 10}, {v42});
        }
        hub.agent_disconnected(c1);
        const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        hub.agent_disconnected(c2);

        fix.recorder.begin(*fix.transport);
        fix.recorder.drain();
        hub.mark_run_ending();
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{1});
        CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{1});

        const auto& s = rec->series()[0];
        CHECK_EQ(s.gaps.size(), std::size_t{1});
        CHECK(s.gaps[0].after == at(630ms) && !s.gaps[0].before.has_value() &&
              s.gaps[0].kind == "disconnected" && s.gaps[0].from_generation == 1 &&
              !s.gaps[0].to_generation.has_value());
    }
}

// Opt-in generation tap (Disabled phase):
// When tap_generations == false (both normal runs keep_history=false and scenario runs keep_history=true):
// 1. Hub::set_lifecycle_tap() is NOT installed by tap() and NOT cleared by untap().
// 2. Intermediate snapshots that age out of TrafficLatest / first_observed_sample / prev+curr expire
//    immediately BEFORE finish()/untap() (zero retention in rec_pre_begin_items).
// 3. Scenario queues, dynamic_scenario_begins(), observed_samples(), current_connection_first_sample(),
//    and disconnect handling remain 100% preserved.
TEST_CASE(run_samples_disabled_generation_tap_releases_snapshots_and_skips_lifecycle_tap)
{
    for (const bool keep_history : {false, true})
    {
        control::Hub hub;
        hub.retain_incarnation_history("A");

        // Probe lifecycle tap installed BEFORE RunSamples::tap(..., tap_generations=false):
        // must remain active across tap() and untap().
        std::size_t probe_events = 0;
        static_cast<void>(hub.set_lifecycle_tap([&probe_events](const control::PeerLifecycleEvent&) {
            ++probe_events;
        }));

        SimTime now = at(0ms);
        RunSamples samples({"A"}, TrafficPlan{}, keep_history);
        samples.tap(hub, 10ms, [&now] { return now; }, /*tap_events=*/false, /*tap_generations=*/false);
        CHECK(samples.tapped());

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        CHECK_EQ(probe_events, std::size_t{1}); // Connected still reached the probe tap

        // Emit 6 samples advancing controller time so samples #2 and #3 age out of Hub::latest,
        // TrafficLatest (settled_/ahead_), and keep_history_ (prev/curr).
        std::weak_ptr<const control::Snapshot> wp1;
        std::weak_ptr<const control::Snapshot> wp2;
        std::weak_ptr<const control::Snapshot> wp3;
        for (int k = 0; k < 6; ++k)
        {
            now = at(std::chrono::milliseconds{k * 10});
            emit_sample(hub, c1, static_cast<std::uint64_t>(k + 1), std::chrono::milliseconds{k * 10},
                        {control::Value{std::int64_t{k}}});
            if (k == 0)
            {
                wp1 = hub.latest("A");
            }
            else if (k == 1)
            {
                wp2 = hub.latest("A");
            }
            else if (k == 2)
            {
                wp3 = hub.latest("A");
            }
        }
        CHECK_EQ(probe_events, std::size_t{2}); // FirstStep still reached the probe tap

        // Sample #1 is legitimately held by first_observed_sample / current_first_sample.
        CHECK(!wp1.expired());
        // Intermediate samples #2 and #3 MUST have expired BEFORE finish()/untap()!
        CHECK(wp2.expired());
        CHECK(wp3.expired());

        // calling recording_generations_begins() in Disabled phase is a safe no-op.
        samples.recording_generations_begins();
        CHECK(samples.take_recorded_items().empty());

        // Adjacent scenario path stays 100% functional with tap_generations == false.
        if (keep_history)
        {
            const auto seeds = samples.dynamic_scenario_begins({"inc-1"}, at(60ms));
            CHECK_EQ(seeds.size(), std::size_t{1});
            CHECK(seeds[0] != nullptr && seeds[0]->time == at(50ms));
        }
        else
        {
            samples.scenario_begins({"inc-1"});
        }
        now = at(60ms);
        emit_sample(hub, c1, 7, 60ms, {control::Value{std::int64_t{6}}});
        hub.agent_disconnected(c1);
        const auto evs = samples.take_scenario_events();
        CHECK_EQ(evs.samples.size(), std::size_t{1});
        CHECK_EQ(evs.disconnects.size(), std::size_t{1});
        CHECK_EQ(samples.observed_samples(0).count, std::uint64_t{7});
        CHECK(samples.observed_samples(0).first != nullptr && samples.observed_samples(0).first->sequence == 1);
        CHECK(samples.current_connection_first_sample(0, "inc-1") == nullptr);
        samples.scenario_ends();

        // untap() must NOT clear the probe lifecycle tap when lifecycle_tapped_ == false.
        samples.untap();
        CHECK(!samples.tapped());
        const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
        CHECK_EQ(probe_events, std::size_t{3});
        hub.agent_disconnected(c2);
    }
}

// Pre-begin abort / startup failure (PendingBegin -> recording_ends() -> Ended):
// Pre-begin snapshots are held while pending, released immediately on recording_ends() BEFORE
// untap(), and late samples/disconnects/reconnects/new-gen connects before untap() NEVER
// re-accumulate into rec_pre_begin_items or recorder_items_.
TEST_CASE(run_samples_recording_ends_before_begin_releases_snapshots_and_blocks_reaccumulation)
{
    control::Hub hub;
    hub.retain_incarnation_history("A");

    SimTime now = at(0ms);
    RunSamples samples({"A"}, TrafficPlan{}, /*keep_history=*/false);
    samples.tap(hub, 10ms, [&now] { return now; }, /*tap_events=*/false, /*tap_generations=*/true);
    CHECK(samples.tapped());

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    std::weak_ptr<const control::Snapshot> wp2;
    std::weak_ptr<const control::Snapshot> wp3;
    for (int k = 0; k < 5; ++k)
    {
        now = at(std::chrono::milliseconds{k * 10});
        emit_sample(hub, c1, static_cast<std::uint64_t>(k + 1), std::chrono::milliseconds{k * 10},
                    {control::Value{std::int64_t{k}}});
        if (k == 1)
        {
            wp2 = hub.latest("A");
        }
        else if (k == 2)
        {
            wp3 = hub.latest("A");
        }
    }

    // While in PendingBegin, samples #2 and #3 are already out of Hub::latest and TrafficLatest,
    // so they are held solely by rec_pre_begin_items.
    CHECK(!wp2.expired());
    CHECK(!wp3.expired());

    // Startup fails before begin(): EndScenario -> recorder_.end() -> recording_ends() runs BEFORE untap().
    samples.recording_ends();
    CHECK(wp2.expired());
    CHECK(wp3.expired());
    CHECK(samples.take_recorded_items().empty());

    // Late arrivals BEFORE untap(): samples, disconnect, reconnect, and a new-generation connect.
    std::weak_ptr<const control::Snapshot> wp6;
    for (int k = 5; k < 9; ++k)
    {
        now = at(std::chrono::milliseconds{k * 10});
        emit_sample(hub, c1, static_cast<std::uint64_t>(k + 1), std::chrono::milliseconds{k * 10},
                    {control::Value{std::int64_t{k}}});
        if (k == 5)
        {
            wp6 = hub.latest("A");
        }
    }
    // Sample #6 aged out of Hub::latest and TrafficLatest and MUST NOT be re-buffered!
    CHECK(wp6.expired());

    hub.agent_disconnected(c1);
    CHECK(samples.current_connection_first_sample(0, "inc-1") == nullptr);
    const control::ConnectionId c1_re = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    now = at(90ms);
    emit_sample(hub, c1_re, 10, 90ms, {control::Value{std::int64_t{9}}});
    CHECK(samples.current_connection_first_sample(0, "inc-1") != nullptr);
    hub.agent_disconnected(c1_re);

    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
    now = at(100ms);
    emit_sample(hub, c2, 1, 100ms, {control::Value{std::int64_t{10}}});
    CHECK(samples.current_connection_first_sample(0, "inc-2") != nullptr);
    CHECK_EQ(samples.observed_samples(0).count, std::uint64_t{11});

    // Ended phase never re-accumulates and never resurrects on a late recording_generations_begins().
    CHECK(samples.take_recorded_items().empty());
    samples.recording_generations_begins();
    CHECK(samples.take_recorded_items().empty());

    static_cast<void>(samples.finish(110));
    CHECK(!samples.tapped());
    hub.agent_disconnected(c2);
}

// Normal end (PendingBegin -> Active -> take_recorded_items_and_end() -> Ended):
// 1. recording_generations_begins() drains and releases rec_pre_begin_items immediately.
// 2. After take_recorded_items_and_end() (while tap is still attached until samples.finish()/untap()),
//    late samples, disconnects, reconnects, and new-generation connects NEVER re-accumulate into
//    rec_pre_begin_items or recorder_items_, while observed_samples / TrafficLatest / disconnect
//    handling remain 100% intact.
TEST_CASE(run_samples_post_normal_end_blocks_late_reaccumulation_and_releases_snapshots)
{
    control::Hub hub;
    hub.retain_incarnation_history("A");

    SimTime now = at(0ms);
    RunSamples samples({"A"}, TrafficPlan{}, /*keep_history=*/false);
    samples.tap(hub, 10ms, [&now] { return now; }, /*tap_events=*/false, /*tap_generations=*/true);

    const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    std::weak_ptr<const control::Snapshot> wp2;
    for (int k = 0; k < 5; ++k)
    {
        now = at(std::chrono::milliseconds{k * 10});
        emit_sample(hub, c1, static_cast<std::uint64_t>(k + 1), std::chrono::milliseconds{k * 10},
                    {control::Value{std::int64_t{k}}});
        if (k == 1)
        {
            wp2 = hub.latest("A");
        }
    }
    CHECK(!wp2.expired()); // held in rec_pre_begin_items before begin()

    // PendingBegin -> Active: drains rec_pre_begin_items into recorder_items_ and releases buffer.
    samples.recording_generations_begins();
    {
        auto drained = samples.take_recorded_items();
        CHECK_EQ(drained.size(), std::size_t{6}); // Connected + 5 pre-begin samples
        CHECK(drained[0].kind == RunSamples::RecorderItemKind::Connected);
        CHECK(drained[1].kind == RunSamples::RecorderItemKind::Sample);
    }
    CHECK(wp2.expired()); // released immediately after drain!

    // Active sample, then normal end via take_recorded_items_and_end() (while still tapped!).
    now = at(50ms);
    emit_sample(hub, c1, 6, 50ms, {control::Value{std::int64_t{5}}});
    {
        auto tail = samples.take_recorded_items_and_end();
        CHECK_EQ(tail.size(), std::size_t{1});
        CHECK(tail[0].kind == RunSamples::RecorderItemKind::Sample && tail[0].sample->sequence == 6);
    }
    CHECK(samples.tapped());

    // Late arrivals between RunRecorder::finish() and RunSamples::finish()/untap():
    std::weak_ptr<const control::Snapshot> wp7;
    for (int k = 6; k < 10; ++k)
    {
        now = at(std::chrono::milliseconds{k * 10});
        emit_sample(hub, c1, static_cast<std::uint64_t>(k + 1), std::chrono::milliseconds{k * 10},
                    {control::Value{std::int64_t{k}}});
        if (k == 6)
        {
            wp7 = hub.latest("A");
        }
    }
    // Sample #7 aged out of Hub::latest and TrafficLatest and MUST NOT be re-buffered!
    CHECK(wp7.expired());

    hub.agent_disconnected(c1);
    CHECK(samples.current_connection_first_sample(0, "inc-1") == nullptr);
    const control::ConnectionId c1_re = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
    now = at(100ms);
    emit_sample(hub, c1_re, 11, 100ms, {control::Value{std::int64_t{10}}});
    CHECK(samples.current_connection_first_sample(0, "inc-1") != nullptr);
    hub.agent_disconnected(c1_re);

    const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
    now = at(110ms);
    emit_sample(hub, c2, 1, 110ms, {control::Value{std::int64_t{11}}});
    CHECK(samples.current_connection_first_sample(0, "inc-2") != nullptr);
    CHECK_EQ(samples.observed_samples(0).count, std::uint64_t{12});

    // Zero re-accumulation after take_recorded_items_and_end().
    CHECK(samples.take_recorded_items().empty());

    static_cast<void>(samples.finish(120));
    CHECK(!samples.tapped());
    hub.agent_disconnected(c2);
}

// Adjacent path: RunRecorder::active() == true with --record-events or --record-can alone (no
// --record variables) still opts into tap_generations and records peer_generations across restarts.
TEST_CASE(run_recorder_events_or_can_only_taps_generations_via_active)
{
    for (const bool record_events : {true, false})
    {
        const bool record_can = !record_events;
        RecorderFixture fix("A", {}, record_events, record_can);
        CHECK(fix.recorder.active());
        control::Hub& hub = fix.control.hub();

        const control::ConnectionId c1 = hub.agent_connected(make_hello("A", "inc-1"), std::make_shared<DummyLink>());
        emit_sample(hub, c1, 1, 0ms, {control::Value{std::int64_t{1}}});
        fix.recorder.begin(*fix.transport);
        hub.agent_disconnected(c1);

        const control::ConnectionId c2 = hub.agent_connected(make_hello("A", "inc-2"), std::make_shared<DummyLink>());
        emit_sample(hub, c2, 1, 20ms, {control::Value{std::int64_t{2}}});
        if (record_events)
        {
            hub.agent_events(c2, {control::Event{at(30ms), control::EventLevel::Info, "restarted"}});
        }
        fix.recorder.drain();

        hub.mark_run_ending();
        hub.agent_disconnected(c2);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{2});
        CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
        CHECK_EQ(rec->peer_generations()[1].generation, std::uint64_t{2});
        if (record_events)
        {
            CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(0ms)});
            CHECK(rec->peer_generations()[1].first_step == std::optional<SimTime>{at(20ms)});
            CHECK_EQ(rec->events().size(), std::size_t{1});
        }
    }
}

TEST_CASE(run_recorder_confirmations_share_log_order_and_extend_manual_recording)
{
    RecorderFixture fix("A", {make_recorded_int("A", "x")}, true);
    auto& hub = fix.control.hub();
    const auto c = hub.agent_connected(make_hello("A", "inc"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    hub.agent_events(c, {control::Event{at(0ms), control::EventLevel::Info, "first step"}});
    fix.samples.record_initial_starts({"A"});
    emit_sample(hub, c, 1, 0ms, {control::Value{std::int64_t{1}}});
    fix.recorder.drain();
    hub.agent_disconnected(c);
    const auto again = hub.agent_connected(make_hello("A", "inc"), std::make_shared<DummyLink>());
    fix.samples.record_ecu_event("A", {at(20ms), control::EventLevel::Info, "stop"});
    fix.samples.record_ecu_event("A", {at(20ms), control::EventLevel::Info, "start"});
    hub.mark_run_ending();
    hub.agent_disconnected(again);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK(rec->recorded_to() == at(20ms));
    CHECK(rec->series().front().last_sample == at(0ms));
    CHECK_EQ(rec->events().size(), std::size_t{4});
    CHECK(rec->events()[0].text == "Runner: ECU start confirmed");
    CHECK(rec->events()[1].text == "first step");
    CHECK(rec->events()[2].text == "stop");
    CHECK(rec->events()[3].text == "start");
    fix.samples.record_ecu_event("A", {at(30ms), control::EventLevel::Info, "late"});
    CHECK(fix.samples.take_events().empty());
}

TEST_CASE(run_recorder_optional_start_uses_first_running_once_through_the_last_drain)
{
    for (const bool last_drain : {false, true})
    {
        RecorderFixture fix("B", {}, true);
        fix.recorder.begin(*fix.transport);
        std::optional<SimTime> observed;
        fix.samples.watch_optional_starts({"B", "Never"}, [&](const std::string& name) {
            return name == "B" ? observed : std::nullopt;
        });
        fix.recorder.drain();
        observed = at(50ms);
        fix.samples.record_ecu_event("B", {at(50ms), control::EventLevel::Info, "stop"});
        if (!last_drain)
        {
            fix.recorder.drain();
            observed = at(80ms);
        }
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);
        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK(rec->recorded_to() == at(50ms));
        CHECK_EQ(rec->events().size(), std::size_t{2});
        CHECK(rec->events()[0].participant == "B");
        CHECK(rec->events()[0].at == at(50ms));
        CHECK(rec->events()[0].text == "Runner: ECU start confirmed");
        CHECK(rec->events()[1].text == "stop");
        CHECK(fix.samples.take_events().empty());
    }
}

TEST_CASE(run_recorder_generations_only_for_names_with_retained_history)
{
    struct Case
    {
        ParticipantRole role;
        bool enabled;
        bool outside;
        bool retained;
    };
    for (const auto& c : {Case{ParticipantRole::Ecu, false, false, true},
                          Case{ParticipantRole::Bridge, true, false, true},
                          Case{ParticipantRole::Bridge, false, false, false},
                          Case{ParticipantRole::Bridge, true, true, false}})
    {
        RecorderFixture fix("A", {}, true, false, [&](RunPlan& plan) {
            auto& p = plan.check.config->participants.front();
            p.enabled = c.enabled;
            p.role = c.role;
            if (c.outside)
            {
                plan.members.front().outside.emplace();
            }
        });
        auto& hub = fix.control.hub();
        const auto id = hub.agent_connected(make_hello("A", "inc"), std::make_shared<DummyLink>());
        fix.recorder.begin(*fix.transport);
        emit_sample(hub, id, 1, 0ms, {control::Value{std::int64_t{1}}});
        hub.agent_events(id, {control::Event{at(0ms), control::EventLevel::Info, "log"}});
        hub.mark_run_ending();
        hub.agent_disconnected(id);
        fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);
        const auto& rec = fix.outcome.scenario.timeline_record;
        CHECK(rec != nullptr);
        CHECK_EQ(rec->peer_generations().size(), std::size_t{c.retained ? 1u : 0u});
        CHECK_EQ(rec->events().size(), std::size_t{1});
    }
}

TEST_CASE(run_recorder_added_participant_records_generations_outside_fixed_config)
{
    RecorderFixture fix("A", {}, /*record_events=*/true, /*record_can=*/false, [](RunPlan& plan) {
        auto& p = plan.check.config->participants.front();
        p.enabled = false;
        p.role = ParticipantRole::Bridge;
    });
    auto& hub = fix.control.hub();
    const auto fixed_id = hub.agent_connected(make_hello("A", "a-1"), std::make_shared<DummyLink>());
    fix.recorder.begin(*fix.transport);
    emit_sample(hub, fixed_id, 1, 10ms, {control::Value{std::int64_t{1}}});
    fix.recorder.drain();

    fix.recorder.add_participant("Diag");
    hub.retain_incarnation_history("Diag");
    CHECK(hub.expect_late_join("Diag"));

    const auto diag_1 = hub.agent_connected(make_hello("Diag", "diag-1"), std::make_shared<DummyLink>());
    emit_sample(hub, diag_1, 1, 20ms, {control::Value{std::int64_t{10}}});
    fix.recorder.drain();
    hub.agent_disconnected(diag_1);

    CHECK(hub.expect_late_join("Diag"));
    const auto diag_2 = hub.agent_connected(make_hello("Diag", "diag-2"), std::make_shared<DummyLink>());
    emit_sample(hub, diag_2, 1, 50ms, {control::Value{std::int64_t{20}}});
    hub.agent_events(diag_2, {control::Event{at(60ms), control::EventLevel::Info, "reattached"}});
    fix.recorder.drain();
    hub.agent_disconnected(diag_2);

    hub.mark_run_ending();
    hub.agent_disconnected(fixed_id);
    fix.recorder.finish(*fix.controller, WatchResult{}, fix.outcome);

    const auto& rec = fix.outcome.scenario.timeline_record;
    CHECK(rec != nullptr);
    CHECK_EQ(rec->peer_generations().size(), std::size_t{2});
    CHECK(rec->peer_generations()[0].participant == "Diag");
    CHECK_EQ(rec->peer_generations()[0].generation, std::uint64_t{1});
    CHECK(rec->peer_generations()[0].first_step == std::optional<SimTime>{at(20ms)});
    CHECK(rec->peer_generations()[0].first_step_origin == "unknown");
    CHECK_EQ(rec->peer_generations()[0].reconnects, std::uint64_t{0});
    CHECK(rec->peer_generations()[1].participant == "Diag");
    CHECK_EQ(rec->peer_generations()[1].generation, std::uint64_t{2});
    CHECK(rec->peer_generations()[1].first_step == std::optional<SimTime>{at(50ms)});
    CHECK(rec->peer_generations()[1].first_step_origin == "unknown");
    CHECK_EQ(rec->peer_generations()[1].reconnects, std::uint64_t{0});
    CHECK_EQ(rec->events().size(), std::size_t{1});
}

TEST_CASE(timeline_record_initial_starts_at_zero_obey_event_limits_and_close)
{
    const std::vector<std::string> names{"B", "A"};
    for (const bool decided_in_begin : {false, true})
    {
        for (const std::size_t limit : {0u, 1u, 2u})
        {
            scenario::TimelineLimits limits;
            limits.events_total = limit;
            scenario::TimelineRecord rec(std::span<const scenario::RecordedVariable>{}, limits);
            rec.enable_events();
            if (decided_in_begin)
            {
                rec.close(at(0ms));
            }
            rec.record_initial_starts(names);
            rec.close(at(0ms));
            rec.record_initial_starts(names);
            rec.event("C", at(0ms), control::EventLevel::Info, "late");
            CHECK(rec.recorded_to() == at(0ms));
            CHECK_EQ(rec.events().size(), limit);
            CHECK_EQ(rec.dropped_events(), names.size() - limit);
            if (limit == names.size())
            {
                CHECK(rec.events()[0].participant == "A");
                CHECK(rec.events()[1].participant == "B");
            }
        }
    }
    for (const auto to : {std::optional<SimTime>{}, std::optional<SimTime>{at(10ms)}})
    {
        scenario::TimelineRecord rec(std::span<const scenario::RecordedVariable>{});
        rec.enable_events();
        rec.close(to);
        rec.record_initial_starts(names);
        CHECK(rec.events().empty());
    }
}
