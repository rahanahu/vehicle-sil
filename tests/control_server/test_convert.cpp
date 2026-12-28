// SPDX-License-Identifier: MIT
//
// The conversions of the Control API messages: what a client may send is read safely.
#include "test_harness.hpp"

#include "convert.hpp"

namespace {
namespace v1 = vehicle_sil::control::v1;
using namespace vehicle_sil;
using namespace vehicle_sil::control;
using namespace vehicle_sil::control_grpc::detail;
} // namespace

TEST_CASE(control_server_an_unknown_late_policy_rejects)
{
    // An unset or unknown policy from a client is the safe one.
    CHECK(late_of(v1::LATE_POLICY_UNSPECIFIED) == LatePolicy::Reject);
    CHECK(late_of(static_cast<v1::LatePolicy>(42)) == LatePolicy::Reject);
    CHECK(late_of(v1::LATE_POLICY_APPLY_NEXT) == LatePolicy::ApplyNext);
}

TEST_CASE(control_server_time_state_tells_not_started_from_ended)
{
    control_grpc::TimeView before;
    before.available = true;
    v1::TimeState wire;
    time_to_proto(before, wire);
    CHECK(wire.available() && !wire.running() && !wire.ended());
    control_grpc::TimeView over = before;
    over.now = SimTime{} + std::chrono::milliseconds(30);
    over.pause_target = SimTime{} + std::chrono::milliseconds(40);
    over.speed = 2.0;
    over.ended = true;
    over.time_step = std::chrono::milliseconds(10);
    time_to_proto(over, wire);
    CHECK(!wire.running() && wire.ended());
    CHECK(wire.now_ns() == 30'000'000 && wire.pause_target_ns() == 40'000'000 && wire.speed() == 2.0);
    CHECK_EQ(wire.time_step_ns(), std::int64_t{10'000'000});
}

TEST_CASE(control_server_peer_info_tells_whether_it_has_an_agent)
{
    PeerInfo engine;
    engine.participant = "Engine";
    engine.incarnation = "1";
    engine.connected = true;
    engine.step = std::chrono::milliseconds(5);
    engine.sample_period = std::chrono::milliseconds(10);
    control_grpc::SimulationSnapshot snapshot;
    snapshot.participants = {{"Engine", "Running"}, {"Body", "ReadyToRun"}};
    v1::PeerInfo wire;
    to_proto(engine, wire); // a peer of the hub has an agent
    CHECK(wire.has_agent() && wire.simulation_state().empty());
    CHECK_EQ(wire.step_ns(), std::int64_t{5'000'000});
    CHECK_EQ(wire.sample_period_ns(), std::int64_t{10'000'000});
    wire.Clear();
    peer_to_proto("Engine", &engine, &snapshot, wire);
    CHECK(wire.has_agent() && wire.connected() && wire.simulation_state() == "Running");
    CHECK_EQ(wire.step_ns(), std::int64_t{5'000'000});
    CHECK_EQ(wire.sample_period_ns(), std::int64_t{10'000'000});
    wire.Clear();
    peer_to_proto("Body", nullptr, &snapshot, wire);
    CHECK(!wire.has_agent() && !wire.connected() && wire.participant() == "Body" && wire.simulation_state() == "ReadyToRun");
    CHECK_EQ(wire.step_ns(), std::int64_t{0});
    CHECK_EQ(wire.sample_period_ns(), std::int64_t{0});
    wire.Clear();
    peer_to_proto("Engine", &engine, nullptr, wire); // no simulation coordinated
    CHECK(wire.has_agent() && wire.simulation_state().empty());
}

TEST_CASE(control_server_peer_info_names_the_source_of_a_mapped_variable)
{
    // The hub's seen schema, and for a mapped variable the executable's own name of it.
    PeerInfo engine;
    engine.participant = "Engine";
    VariableInfo speed;
    speed.name = "engine.speed";
    speed.unit = "rpm";
    speed.max = 8000.0;
    VariableInfo lamp;
    lamp.name = "lamp";
    engine.schema = {speed, lamp};
    engine.sources = {"rpm_x10", ""};
    v1::PeerInfo wire;
    to_proto(engine, wire);
    CHECK_EQ(wire.schema_size(), 2);
    CHECK(wire.schema(0).name() == "engine.speed" && wire.schema(0).source() == "rpm_x10" && wire.schema(0).max() == 8000.0);
    CHECK(wire.schema(1).name() == "lamp" && wire.schema(1).source().empty());
    // Without a map the hub gives no sources: none is named.
    engine.sources.clear();
    wire.Clear();
    to_proto(engine, wire);
    CHECK(wire.schema(0).source().empty() && wire.schema(1).source().empty());
}

TEST_CASE(control_server_write_request_round_trips)
{
    OperationRequest request;
    request.writes = {{"Engine", "engine.level", std::int64_t{7}},
                      {"Body", "cabin.lamp", true},
                      {"Vcu", "vcu.gear", std::nullopt, std::string("D")},
                      {"Vcu", "vcu.empty", std::nullopt, std::string("")}};
    request.at = SimTime{} + std::chrono::milliseconds(105);
    request.late = LatePolicy::ApplyNext;
    request.targets = {WriteTarget{"Engine", "e1", 11}, WriteTarget{"Body", "b2", 22}, WriteTarget{"Vcu", "v3", 33}};
    v1::WriteRequest wire;
    to_proto(request, wire);
    CHECK(wire.writes(0).has_value() && !wire.writes(0).has_item());
    CHECK(!wire.writes(2).has_value() && wire.writes(2).has_item() && wire.writes(2).item() == "D");
    CHECK(!wire.writes(3).has_value() && wire.writes(3).has_item() && wire.writes(3).item().empty());
    CHECK_EQ(wire.targets_size(), 3);
    CHECK(wire.targets(0).peer() == "Engine" && wire.targets(0).incarnation() == "e1" && wire.targets(0).connection_id() == 11);
    OperationRequest back;
    CHECK(from_proto(wire, back));
    CHECK(back.writes.size() == 4 && back.writes[1].peer == "Body" && back.writes[1].name == "cabin.lamp");
    CHECK(back.writes[0].value && std::get<std::int64_t>(*back.writes[0].value) == 7 && !back.writes[0].item);
    CHECK(back.writes[1].value && std::get<bool>(*back.writes[1].value) && !back.writes[1].item);
    CHECK(!back.writes[2].value && back.writes[2].item == std::optional<std::string>("D"));
    CHECK(!back.writes[3].value && back.writes[3].item == std::optional<std::string>(""));
    CHECK(back.at == request.at && back.late == LatePolicy::ApplyNext);
    CHECK(back.targets == request.targets);

    // Empty target peer name rejected.
    {
        v1::WriteRequest bad = wire;
        bad.mutable_targets(0)->set_peer("");
        OperationRequest refused;
        std::string err;
        CHECK(!from_proto(bad, refused, &err));
        CHECK(err.find("must not be empty") != std::string::npos);
    }
    // Duplicate target peer name rejected.
    {
        v1::WriteRequest bad = wire;
        auto* dup = bad.add_targets();
        dup->set_peer("Engine");
        dup->set_incarnation("e2");
        dup->set_connection_id(99);
        OperationRequest refused;
        std::string err;
        CHECK(!from_proto(bad, refused, &err));
        CHECK(err.find("duplicate write target") != std::string::npos);
    }

    // Neither value nor item set.
    {
        v1::WriteRequest bad = wire;
        bad.mutable_writes(0)->clear_value();
        OperationRequest refused;
        std::string err;
        CHECK(!from_proto(bad, refused, &err));
        CHECK(err.find("either value or item") != std::string::npos);
    }
    // Both value and item set.
    {
        v1::WriteRequest bad = wire;
        bad.mutable_writes(0)->set_item("D");
        OperationRequest refused;
        std::string err;
        CHECK(!from_proto(bad, refused, &err));
        CHECK(err.find("both value and item") != std::string::npos);
    }
    // Empty Value message (no kind set) and no item.
    {
        v1::WriteRequest bad;
        auto* pw = bad.add_writes();
        pw->set_peer("Engine");
        pw->set_name("engine.level");
        pw->mutable_value();
        OperationRequest refused;
        std::string err;
        CHECK(!from_proto(bad, refused, &err));
        CHECK(err.find("without a value") != std::string::npos);
    }
}

TEST_CASE(control_convert_says_which_writes_took_effect_and_leaves_out_what_is_not_known)
{
    OperationResult in;
    in.seq = 9;
    in.request.writes = {{"Engine", "engine.level", std::int64_t{7}}, {"Engine", "engine.fault", true},
                         {"Body", "cabin.lamp", true},           {"Body", "cabin.speed", std::int64_t{3}},
                         {"Cabin", "cabin.fan", true},           {"Gate", "gate.open", true}};
    in.targets.resize(7);
    TargetResult& engine = in.targets[0];
    engine.peer = "Engine";
    engine.status = TargetStatus::Rejected;
    engine.reason = "engine.fault: a setter threw: no";
    engine.applied_writes = 1;
    engine.failed_write = 1;
    TargetResult& body = in.targets[1];
    body.peer = "Body";
    body.status = TargetStatus::Invalid;
    body.reason = "cabin.speed: an output is not writable";
    body.applied_writes = 0;
    body.failed_write = 1;
    TargetResult& cabin = in.targets[2];
    cabin.peer = "Cabin";
    cabin.status = TargetStatus::Invalid;
    cabin.reason = "the peer is not connected";
    cabin.applied_writes = 0; // 0 is said, the position is not
    in.targets[3].peer = "Gate";
    in.targets[3].status = TargetStatus::Queued;
    TargetResult& cancel_zero = in.targets[4];
    cancel_zero.peer = "CancelZero";
    cancel_zero.status = TargetStatus::Cancelled;
    cancel_zero.reason = "the simulation ended";
    cancel_zero.applied_writes = 0;
    TargetResult& cancel_partial = in.targets[5];
    cancel_partial.peer = "CancelPartial";
    cancel_partial.status = TargetStatus::Cancelled;
    cancel_partial.reason = "the simulation ended";
    cancel_partial.applied_writes = 1;
    TargetResult& cancel_unknown = in.targets[6];
    cancel_unknown.peer = "CancelUnknown";
    cancel_unknown.status = TargetStatus::Cancelled;
    cancel_unknown.reason = "the simulation ended";
    v1::Operation wire;
    to_proto(in, wire);
    // Through the bytes, as a client reads it: 0 stays told apart from absent.
    v1::Operation out;
    CHECK(out.ParseFromString(wire.SerializeAsString()));
    CHECK_EQ(out.targets_size(), 7);
    CHECK(out.targets(0).status() == v1::TARGET_STATUS_REJECTED);
    CHECK(out.targets(0).has_applied_writes() && out.targets(0).applied_writes() == 1);
    CHECK(out.targets(0).has_failed_write() && out.targets(0).failed_write() == 1);
    CHECK(out.targets(1).has_applied_writes() && out.targets(1).applied_writes() == 0);
    CHECK(out.targets(1).has_failed_write() && out.targets(1).failed_write() == 1);
    CHECK(out.targets(2).has_applied_writes() && out.targets(2).applied_writes() == 0);
    CHECK(!out.targets(2).has_failed_write());
    CHECK(!out.targets(3).has_applied_writes() && !out.targets(3).has_failed_write());
    CHECK(out.targets(4).status() == v1::TARGET_STATUS_CANCELLED);
    CHECK(out.targets(4).has_applied_writes() && out.targets(4).applied_writes() == 0);
    CHECK(!out.targets(4).has_failed_write());
    CHECK(out.targets(5).status() == v1::TARGET_STATUS_CANCELLED);
    CHECK(out.targets(5).has_applied_writes() && out.targets(5).applied_writes() == 1);
    CHECK(!out.targets(5).has_failed_write());
    CHECK(out.targets(6).status() == v1::TARGET_STATUS_CANCELLED);
    CHECK(!out.targets(6).has_applied_writes() && !out.targets(6).has_failed_write());
}

TEST_CASE(control_convert_names_both_reasons_when_the_simulation_cannot_be_read)
{
    control_grpc::SimulationSnapshot s;
    s.participants_error = "the registry is gone";
    s.time_error = "the controller stopped";
    v1::SimulationState out;
    to_proto(&s, out);
    CHECK(out.error() == "cannot read the participants' states: the registry is gone; cannot read the time: the controller stopped");
    s.participants_error.clear();
    to_proto(&s, out);
    CHECK(out.error() == "cannot read the time: the controller stopped");
}

TEST_CASE(control_convert_availability_maps_each_state_and_declaration)
{
    CHECK(to_proto(Availability::Unknown) == v1::AVAILABILITY_UNKNOWN);
    CHECK(to_proto(Availability::Active) == v1::AVAILABILITY_ACTIVE);
    CHECK(to_proto(Availability::Inactive) == v1::AVAILABILITY_INACTIVE);

    AvailabilityUpdate update{"Engine", "e1", {Availability::Inactive, Availability::Active, Availability::Unknown}};
    v1::PeerAvailability wire;
    to_proto(update, wire);
    CHECK(wire.peer() == "Engine" && wire.incarnation() == "e1" && wire.states_size() == 3);
    CHECK(wire.states(0) == v1::AVAILABILITY_INACTIVE);
    CHECK(wire.states(1) == v1::AVAILABILITY_ACTIVE);
    CHECK(wire.states(2) == v1::AVAILABILITY_UNKNOWN);

    // A variable that does not report has no declaration on the wire.
    VariableInfo info;
    info.name = "x";
    v1::VariableInfo declared;
    to_proto(info, declared);
    CHECK(declared.availability() == v1::AVAILABILITY_UNSPECIFIED);
    info.availability = Availability::Unknown;
    to_proto(info, declared);
    CHECK(declared.availability() == v1::AVAILABILITY_UNKNOWN);
}

TEST_CASE(control_convert_builtin_variable_matches_ecu_and_monitor_prefixes)
{
    for (const char* name : {"ecu.connected", "peer.steps", "j1939.can0.frames_sent", "can.can0.frames_sent",
                             "lin.lin0.frames_sent", "eth.eth0.frames_sent"})
    {
        CHECK(builtin_variable(name));
        VariableInfo info;
        info.name = name;
        v1::VariableInfo wire;
        to_proto(info, wire);
        CHECK(wire.builtin());
    }
    for (const char* name : {"", "value", "ecu_mode", "ecu", "peer", "peers.x", "j1939", "can", "can_id", "lin",
                             "lin_speed", "eth", "ethernet.rx", "spy.rpm"})
    {
        CHECK(!builtin_variable(name));
        VariableInfo info;
        info.name = name;
        v1::VariableInfo wire;
        to_proto(info, wire);
        CHECK(!wire.builtin());
    }
}

TEST_CASE(control_convert_peer_connection_id_and_start_catalog)
{
    PeerInfo agent;
    agent.participant = "Engine";
    agent.incarnation = "inc-1";
    agent.connected = true;
    agent.connection_id = 42;
    v1::PeerInfo agent_wire;
    peer_to_proto("Engine", &agent, nullptr, agent_wire);
    CHECK(agent_wire.has_agent());
    CHECK(agent_wire.connected());
    CHECK_EQ(agent_wire.connection_id(), std::uint64_t{42});

    // SIL-Kit-only placeholder row (agent == nullptr) carries connection_id == 0.
    v1::PeerInfo placeholder_wire;
    placeholder_wire.set_connection_id(99);
    peer_to_proto("Synthetic", nullptr, nullptr, placeholder_wire);
    CHECK(!placeholder_wire.has_agent());
    CHECK_EQ(placeholder_wire.connection_id(), std::uint64_t{0});

    // StartCatalog populated and empty conversions.
    StartCatalog cat;
    cat.rows = {StartCatalogRow{"Engine", 42, ""}, StartCatalogRow{"Dash", 0, "not-confirmed"}};
    v1::Update update;
    to_proto(cat, *update.mutable_initial());
    CHECK(update.has_initial());
    CHECK_EQ(update.initial().rows_size(), 2);
    CHECK(update.initial().rows(0).peer() == "Engine");
    CHECK_EQ(update.initial().rows(0).connection(), std::uint64_t{42});
    CHECK(update.initial().rows(0).reason().empty());
    CHECK(update.initial().rows(1).peer() == "Dash");
    CHECK_EQ(update.initial().rows(1).connection(), std::uint64_t{0});
    CHECK(update.initial().rows(1).reason() == "not-confirmed");

    // Empty expected set E preserves Update.initial message presence.
    v1::Update empty_update;
    to_proto(StartCatalog{}, *empty_update.mutable_initial());
    CHECK(empty_update.has_initial());
    CHECK_EQ(empty_update.initial().rows_size(), 0);
}

TEST_CASE(control_convert_peer_first_step_and_origin)
{
    // 1. Observed 0 ns keeps explicit presence across wire serialization.
    {
        PeerInfo zero_obs;
        zero_obs.participant = "Engine";
        zero_obs.incarnation = "inc-0";
        zero_obs.connected = true;
        zero_obs.connection_id = 1;
        zero_obs.first_step = SimTime{};
        zero_obs.first_step_origin = FirstStepOrigin::Zero;
        v1::PeerInfo wire;
        to_proto(zero_obs, wire);
        v1::PeerInfo roundtrip;
        CHECK(roundtrip.ParseFromString(wire.SerializeAsString()));
        CHECK(roundtrip.has_agent());
        CHECK(roundtrip.has_first_step_ns());
        CHECK_EQ(roundtrip.first_step_ns(), std::int64_t{0});
        CHECK(roundtrip.first_step_origin() == v1::FIRST_STEP_ORIGIN_ZERO);
    }

    // 2. Observed non-zero 805 ms on a late-join Unknown-origin peer.
    {
        PeerInfo late_obs;
        late_obs.participant = "Late";
        late_obs.incarnation = "inc-late";
        late_obs.connected = true;
        late_obs.connection_id = 2;
        late_obs.first_step = SimTime{} + std::chrono::milliseconds(805);
        late_obs.first_step_origin = FirstStepOrigin::Unknown;
        v1::PeerInfo wire;
        to_proto(late_obs, wire);
        v1::PeerInfo roundtrip;
        CHECK(roundtrip.ParseFromString(wire.SerializeAsString()));
        CHECK(roundtrip.has_first_step_ns());
        CHECK_EQ(roundtrip.first_step_ns(), std::int64_t{805'000'000});
        CHECK(roundtrip.first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
    }

    // 3. Unobserved Zero origin leaves first_step_ns absent while setting FIRST_STEP_ORIGIN_ZERO.
    {
        PeerInfo unobs_zero;
        unobs_zero.participant = "Engine";
        unobs_zero.incarnation = "inc-1";
        unobs_zero.connected = true;
        unobs_zero.connection_id = 3;
        unobs_zero.first_step = std::nullopt;
        unobs_zero.first_step_origin = FirstStepOrigin::Zero;
        v1::PeerInfo wire;
        wire.set_first_step_ns(123);
        to_proto(unobs_zero, wire);
        CHECK(!wire.has_first_step_ns());
        CHECK(wire.first_step_origin() == v1::FIRST_STEP_ORIGIN_ZERO);
    }

    // 4. Unobserved Unknown origin leaves first_step_ns absent while setting FIRST_STEP_ORIGIN_UNKNOWN.
    {
        PeerInfo unobs_unknown;
        unobs_unknown.participant = "Late";
        unobs_unknown.incarnation = "inc-2";
        unobs_unknown.connected = true;
        unobs_unknown.connection_id = 4;
        unobs_unknown.first_step = std::nullopt;
        unobs_unknown.first_step_origin = FirstStepOrigin::Unknown;
        v1::PeerInfo wire;
        to_proto(unobs_unknown, wire);
        CHECK(!wire.has_first_step_ns());
        CHECK(wire.first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
    }

    // 5. SIL-Kit-only placeholder row (agent == nullptr) clears first_step_ns and sets UNSPECIFIED.
    {
        v1::PeerInfo placeholder;
        placeholder.set_first_step_ns(805'000'000);
        placeholder.set_first_step_origin(v1::FIRST_STEP_ORIGIN_UNKNOWN);
        peer_to_proto("Synthetic", nullptr, nullptr, placeholder);
        CHECK(!placeholder.has_agent());
        CHECK(!placeholder.has_first_step_ns());
        CHECK(placeholder.first_step_origin() == v1::FIRST_STEP_ORIGIN_UNSPECIFIED);
    }
}
