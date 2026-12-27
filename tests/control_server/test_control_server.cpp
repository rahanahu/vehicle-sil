// SPDX-License-Identifier: MIT
//
// The Control API end to end in one process: a coordinated simulation of two J1939 peers whose
// agents reach the hub over SIL Kit, the control server with the controller's time gate, and a
// gRPC client.
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/server.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/peer/peer.hpp"

#include <grpcpp/grpcpp.h>

#include <algorithm>
#include <atomic>
#include <memory>
#include <chrono>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
namespace v1 = vehicle_sil::control::v1;
namespace orch = SilKit::Services::Orchestration;
using vehicle_sil::unit::InProcessRegistry;

constexpr j1939::Pgn kPgnEngine{0xFF10};

std::int64_t ns(std::chrono::nanoseconds d)
{
    return d.count();
}

std::int64_t ms_of(SimTime t)
{
    return std::chrono::duration_cast<std::chrono::milliseconds>(t.time_since_epoch()).count();
}

PeerOptions coordinated(std::string name, const std::string& uri, SimDuration step)
{
    PeerOptions o;
    o.participant = std::move(name);
    o.registry_uri = uri;
    o.lifecycle = LifecycleMode::Coordinated;
    o.virtual_time = VirtualTimeOptions{step, std::nullopt, std::nullopt};
    return o;
}

/// Waits until `pred` holds or 10 s (scaled) passed.
template <typename Pred>
bool eventually(Pred pred)
{
    return vehicle_sil::unit::eventually(pred, 10s, 10ms);
}

/// A link to an agent that takes every command and never answers.
struct SilentLink final : control::AgentLink
{
    bool send(const control::Command&) override { return true; }
};

} // namespace

TEST_CASE(control_server_drives_a_simulation_end_to_end)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Engine", "Body"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    const std::string address = "127.0.0.1:" + std::to_string(server.port());
    // The hub's end of the agents' connections on the controller's participant, before it starts.
    // The window before the start waits until the agents receive commands.
    control_silkit::HubTransport hub_link(server.hub(), controller.runtime());
    std::vector<std::string> announced;
    controller.set_start_window([&](const StartWindow& window) {
        const auto report = hub_link.wait_for_hellos({"Engine", "Body"}, window.deadline(), [&] { return window.cancelled(); });
        announced = report.connected;
    });

    // Models before the peers.
    std::uint8_t level = 1;
    std::uint8_t mode = 0; // an enum variable: its items reach the client, and a write by value
    std::mutex received_mutex;
    std::vector<std::pair<std::int64_t, std::uint8_t>> received;

    Peer engine(coordinated("Engine", registry.uri, 10ms));
    auto& ecu = engine.j1939("J1939_CAN").add_node({0x00, j1939::Name{}.set_identity_number(0x2345).set_manufacturer_code(0x7F0)});
    engine.every(20ms, [&](SimTime) {
        const std::uint8_t data[1]{level};
        static_cast<void>(ecu.send(kPgnEngine, data));
    });
    Peer body(coordinated("Body", registry.uri, 5ms));
    auto& listener = body.j1939("J1939_CAN").add_node({0x21});
    listener.on_message(kPgnEngine, [&](const j1939::Message& m) {
        const std::lock_guard lock(received_mutex);
        received.emplace_back(ms_of(body.runtime().now()), m.data[0]);
    });
    engine.set_agent_options(control::AgentOptions{.sample_period = 10ms});
    engine.input("engine.level", &level, {.unit = "%", .min = 0.0, .max = 200.0});
    engine.input_enum("engine.mode", &mode, {{"off", 0}, {"eco", 1}, {"sport", 2}});
    // An input whose setter refuses true: the writes before it in a command stay applied.
    engine.input(
        "engine.fault", [] { return false; },
        [](bool on) {
            if (on)
            {
                throw std::runtime_error("no fault now");
            }
        });
    // Body declares nothing: its agent has ecu.connected and the peer's monitoring outputs. The links: after
    // the ECUs, before the start; destroyed before the peers, after their stop().
    auto engine_link = std::make_unique<control_silkit::AgentTransport>(engine.agent(), engine.runtime());
    auto body_link = std::make_unique<control_silkit::AgentTransport>(body.agent(), body.runtime());

    const auto stub = v1::ControlService::NewStub(grpc::CreateChannel(address, grpc::InsecureChannelCredentials()));
    const auto call = [&](auto method, const auto& request, auto& reply) {
        grpc::ClientContext context;
        context.set_deadline(std::chrono::system_clock::now() + 20s);
        return (stub.get()->*method)(&context, request, &reply);
    };

    // A watcher that collects what it is told.
    std::mutex updates_mutex;
    std::vector<v1::Update> updates;
    grpc::ClientContext watch_context;
    std::thread watcher([&] {
        v1::WatchRequest request;
        request.set_values(true);
        request.set_events(true);
        request.set_operations(true);
        request.set_time(true);
        auto reader = stub->Watch(&watch_context, request);
        v1::Update update;
        while (reader->Read(&update))
        {
            const std::lock_guard lock(updates_mutex);
            updates.push_back(update);
        }
        static_cast<void>(reader->Finish());
    });

    // Both agents show up.
    CHECK(eventually([&] {
        v1::ListPeersReply peers;
        return call(&v1::ControlService::Stub::ListPeers, v1::ListPeersRequest{}, peers).ok() && peers.peers_size() == 2
               && peers.peers(0).connected() && peers.peers(1).connected();
    }));
    std::string engine_incarnation;
    std::uint64_t engine_connection = 0;
    {
        v1::ListPeersReply peers;
        CHECK(call(&v1::ControlService::Stub::ListPeers, v1::ListPeersRequest{}, peers).ok());
        for (const auto& p : peers.peers())
        {
            CHECK(p.has_agent());
            if (p.participant() == "Engine")
            {
                engine_incarnation = p.incarnation();
                engine_connection = p.connection_id();
                CHECK(!engine_incarnation.empty() && engine_connection != 0);
                CHECK(p.schema(0).name() == "ecu.connected"); // every ECU has it, first
                CHECK(p.schema(1).name() == "engine.level");
                CHECK(p.schema(1).unit() == "%");
                CHECK(p.schema(1).has_max() && p.schema(1).max() == 200.0);
                const auto& m = p.schema(2);
                CHECK(m.name() == "engine.mode" && m.type() == v1::VALUE_TYPE_ENUM && m.causality() == v1::CAUSALITY_INPUT);
                CHECK(m.items_size() == 3 && m.items(2).name() == "sport" && m.items(2).value() == 2);
            }
        }
    }
    const auto bind_engine = [&](v1::WriteRequest& req) {
        auto* t = req.add_targets();
        t->set_peer("Engine");
        t->set_incarnation(engine_incarnation);
        t->set_connection_id(engine_connection);
    };

    start_together(controller, {&engine, &body});
    CHECK((announced == std::vector<std::string>{"Engine", "Body"}));
    v1::TimeState state;
    v1::WaitPausedRequest wait_paused;
    wait_paused.set_timeout_ms(10000);
    CHECK(call(&v1::ControlService::Stub::WaitPaused, wait_paused, state).ok());
    CHECK(state.available() && state.paused() && state.now_ns() == 0);

    // While paused: schedule a write at 105 ms and make sure the engine queued it before resuming.
    v1::WriteRequest write;
    auto* w = write.add_writes();
    w->set_peer("Engine");
    w->set_name("engine.level");
    w->mutable_value()->set_i(7);
    auto* wm = write.add_writes();
    wm->set_peer("Engine");
    wm->set_name("engine.mode");
    wm->mutable_value()->set_i(2);
    write.set_at_ns(ns(105ms));
    bind_engine(write);
    v1::WriteReply written;
    CHECK(call(&v1::ControlService::Stub::Write, write, written).ok());
    CHECK(written.has_accepted_at_ns() && written.accepted_at_ns() == 0);
    CHECK(written.has_operation() && written.operation().seq() == written.seq());
    CHECK(written.operation().targets(0).status() == v1::TARGET_STATUS_SENT
          || written.operation().targets(0).status() == v1::TARGET_STATUS_QUEUED);
    v1::WaitOperationRequest wait_queued;
    wait_queued.set_seq(written.seq());
    wait_queued.set_until(v1::WAIT_FOR_QUEUED);
    wait_queued.set_timeout_ms(10000);
    v1::Operation op;
    CHECK(call(&v1::ControlService::Stub::WaitOperation, wait_queued, op).ok());
    CHECK(op.targets(0).status() == v1::TARGET_STATUS_QUEUED);
    CHECK(!op.targets(0).has_applied_writes() && !op.targets(0).has_failed_write()); // not known yet

    // Run to 300 ms and stand still there.
    v1::RunUntilRequest run;
    run.set_at_ns(ns(300ms));
    CHECK(call(&v1::ControlService::Stub::RunUntil, run, state).ok());
    CHECK(call(&v1::ControlService::Stub::WaitPaused, wait_paused, state).ok());
    CHECK_EQ(state.now_ns(), ns(300ms));

    v1::WaitOperationRequest wait_done;
    wait_done.set_seq(written.seq());
    wait_done.set_timeout_ms(10000);
    CHECK(call(&v1::ControlService::Stub::WaitOperation, wait_done, op).ok());
    CHECK(op.done());
    CHECK(op.targets(0).status() == v1::TARGET_STATUS_APPLIED);
    CHECK_EQ(op.targets(0).applied_at_ns(), ns(110ms));
    CHECK(op.targets(0).has_applied_writes() && op.targets(0).applied_writes() == 2);
    CHECK(!op.targets(0).has_failed_write());
    {
        // Engine broadcasts every 20 ms: the one at 120 ms is the first to carry 7.
        const std::lock_guard lock(received_mutex);
        CHECK(!received.empty());
        for (const auto& [t, v] : received)
        {
            CHECK_EQ(static_cast<int>(v), t <= 120 ? 1 : 7);
        }
    }

    // The engine's values (with the monitoring outputs) reach the server.
    CHECK(eventually([&] {
        v1::GetValuesRequest request;
        request.set_peer("Engine");
        v1::GetValuesReply values;
        return call(&v1::ControlService::Stub::GetValues, request, values).ok() && values.has_values()
               && values.connection_id() == engine_connection
               && values.snapshot().values(1).i() == 7 && values.snapshot().values(2).i() == 2
               && values.snapshot().time_ns() >= ns(290ms);
    }));

    // A step and a speed change.
    v1::SetSpeedRequest speed;
    speed.set_speed(1.0);
    CHECK(call(&v1::ControlService::Stub::SetSpeed, speed, state).ok());
    CHECK(state.has_speed() && state.speed() == 1.0);
    v1::StepRequest step;
    step.set_duration_ns(ns(50ms));
    const auto before = std::chrono::steady_clock::now();
    CHECK(call(&v1::ControlService::Stub::Step, step, state).ok());
    CHECK(call(&v1::ControlService::Stub::WaitPaused, wait_paused, state).ok());
    CHECK_EQ(state.now_ns(), ns(350ms));
    CHECK(std::chrono::steady_clock::now() - before >= 40ms); // real time: about 50 ms

    // Enum item write by name: resolved in Hub, applied to the ECU, and echoed in Operation.request.
    {
        v1::WriteRequest by_item;
        auto* pw = by_item.add_writes();
        pw->set_peer("Engine");
        pw->set_name("engine.mode");
        pw->set_item("eco");
        bind_engine(by_item);
        v1::WriteReply item_reply;
        CHECK(call(&v1::ControlService::Stub::Write, by_item, item_reply).ok());
        CHECK(call(&v1::ControlService::Stub::Step, step, state).ok());
        CHECK(call(&v1::ControlService::Stub::WaitPaused, wait_paused, state).ok());
        v1::WaitOperationRequest wait_item;
        wait_item.set_seq(item_reply.seq());
        wait_item.set_timeout_ms(10000);
        v1::Operation item_op;
        CHECK(call(&v1::ControlService::Stub::WaitOperation, wait_item, item_op).ok());
        CHECK(item_op.done() && item_op.targets(0).status() == v1::TARGET_STATUS_APPLIED);
        CHECK(item_op.request().writes(0).has_item() && item_op.request().writes(0).item() == "eco");
        CHECK(!item_op.request().writes(0).has_value());
        CHECK(eventually([&] {
            v1::GetValuesRequest request;
            request.set_peer("Engine");
            v1::GetValuesReply values;
            return call(&v1::ControlService::Stub::GetValues, request, values).ok() && values.has_values()
                   && values.snapshot().values(2).i() == 1;
        }));
    }

    // Unknown enum item name: Hub refuses it as INVALID with allowed items.
    {
        v1::WriteRequest bad_item;
        auto* b = bad_item.add_writes();
        b->set_peer("Engine");
        b->set_name("engine.mode");
        b->set_item("ec");
        bind_engine(bad_item);
        v1::WriteReply refused;
        CHECK(call(&v1::ControlService::Stub::Write, bad_item, refused).ok());
        v1::WaitOperationRequest wait_refused;
        wait_refused.set_seq(refused.seq());
        wait_refused.set_timeout_ms(10000);
        v1::Operation refused_op;
        CHECK(call(&v1::ControlService::Stub::WaitOperation, wait_refused, refused_op).ok());
        CHECK(refused_op.done() && refused_op.targets(0).status() == v1::TARGET_STATUS_INVALID);
        CHECK(refused_op.targets(0).reason().find("did you mean 'eco'") != std::string::npos);
        CHECK(refused_op.targets(0).applied_writes() == 0 && refused_op.targets(0).failed_write() == 0);
    }

    // A value that is no item of the enum: the agent refuses it (a result, not a gRPC error).
    {
        v1::WriteRequest bad_mode;
        auto* b = bad_mode.add_writes();
        b->set_peer("Engine");
        b->set_name("engine.mode");
        b->mutable_value()->set_i(5);
        bind_engine(bad_mode);
        v1::WriteReply refused;
        CHECK(call(&v1::ControlService::Stub::Write, bad_mode, refused).ok());
        v1::WaitOperationRequest wait_refused;
        wait_refused.set_seq(refused.seq());
        wait_refused.set_timeout_ms(10000);
        v1::Operation refused_op;
        CHECK(call(&v1::ControlService::Stub::WaitOperation, wait_refused, refused_op).ok());
        CHECK(refused_op.done() && refused_op.targets(0).status() == v1::TARGET_STATUS_INVALID);
        CHECK(!refused_op.targets(0).reason().empty());
        CHECK(refused_op.targets(0).applied_writes() == 0 && refused_op.targets(0).failed_write() == 0);
    }

    // A command whose second setter throws: the first write took effect, the client is told which.
    {
        v1::WriteRequest two;
        auto* first = two.add_writes();
        first->set_peer("Engine");
        first->set_name("engine.level");
        first->mutable_value()->set_i(9);
        auto* second = two.add_writes();
        second->set_peer("Engine");
        second->set_name("engine.fault");
        second->mutable_value()->set_b(true);
        bind_engine(two);
        v1::WriteReply taken;
        CHECK(call(&v1::ControlService::Stub::Write, two, taken).ok());
        CHECK(call(&v1::ControlService::Stub::Step, step, state).ok());
        CHECK(call(&v1::ControlService::Stub::WaitPaused, wait_paused, state).ok());
        v1::WaitOperationRequest wait_rejected;
        wait_rejected.set_seq(taken.seq());
        wait_rejected.set_timeout_ms(10000);
        v1::Operation rejected;
        CHECK(call(&v1::ControlService::Stub::WaitOperation, wait_rejected, rejected).ok());
        CHECK(rejected.done() && rejected.targets(0).status() == v1::TARGET_STATUS_REJECTED);
        CHECK(rejected.targets(0).has_applied_writes() && rejected.targets(0).applied_writes() == 1);
        CHECK(rejected.targets(0).has_failed_write() && rejected.targets(0).failed_write() == 1);
        CHECK(rejected.targets(0).reason().find("no fault now") != std::string::npos);
        CHECK(eventually([&] {
            v1::GetValuesRequest request;
            request.set_peer("Engine");
            v1::GetValuesReply values;
            return call(&v1::ControlService::Stub::GetValues, request, values).ok() && values.has_values()
                   && values.snapshot().values(1).i() == 9;
        }));
    }

    // Errors are reported as gRPC statuses (empty request, both value & item, neither value nor item).
    v1::WriteRequest bad;
    v1::WriteReply bad_reply;
    CHECK(call(&v1::ControlService::Stub::Write, bad, bad_reply).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    {
        v1::WriteRequest both;
        auto* pw = both.add_writes();
        pw->set_peer("Engine");
        pw->set_name("engine.mode");
        pw->mutable_value()->set_i(1);
        pw->set_item("eco");
        CHECK(call(&v1::ControlService::Stub::Write, both, bad_reply).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        v1::WriteRequest neither;
        auto* pw = neither.add_writes();
        pw->set_peer("Engine");
        pw->set_name("engine.mode");
        CHECK(call(&v1::ControlService::Stub::Write, neither, bad_reply).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    v1::GetOperationRequest missing;
    missing.set_seq(1);
    CHECK(call(&v1::ControlService::Stub::GetOperation, missing, op).error_code() == grpc::StatusCode::NOT_FOUND);

    // Stop the simulation from two clients at once (the stop is only requested: thread safe).
    v1::StopRequest stop;
    stop.set_reason("test done");
    std::atomic<int> stops_ok{0};
    std::thread second([&] {
        v1::TimeState s2;
        if (call(&v1::ControlService::Stub::Stop, stop, s2).ok())
        {
            ++stops_ok;
        }
    });
    if (call(&v1::ControlService::Stub::Stop, stop, state).ok())
    {
        ++stops_ok;
    }
    second.join();
    CHECK_EQ(stops_ok.load(), 2);
    for (Peer* p : {&engine, &body})
    {
        const auto finished = p->wait(30s);
        CHECK(finished.has_value() && *finished == orch::ParticipantState::Shutdown);
        CHECK(!p->failed());
    }

    // The watcher saw both peers, the operation's progress and the engine's values and events.
    watch_context.TryCancel();
    watcher.join();
    bool saw_engine = false;
    bool saw_applied = false;
    bool saw_values = false;
    bool saw_claim = false;
    bool saw_initial = false;
    bool saw_paused_time = false;
    for (const auto& u : updates)
    {
        saw_initial = saw_initial || (u.has_initial_done() && u.initial_done());
        saw_paused_time = saw_paused_time || (u.has_time() && u.time().paused() && u.time().now_ns() == ns(300ms));
        saw_engine = saw_engine || (u.has_peer() && u.peer().participant() == "Engine");
        saw_applied = saw_applied
                      || (u.has_operation() && u.operation().seq() == written.seq()
                          && u.operation().targets(0).status() == v1::TARGET_STATUS_APPLIED);
        saw_values = saw_values || (u.has_values() && u.values().peer() == "Engine");
        saw_claim = saw_claim || (u.has_event() && u.event().event().text() == "j1939.J1939_CAN.node0: claimed at address 0");
    }
    CHECK(saw_engine);
    CHECK(saw_applied);
    CHECK(saw_values);
    CHECK(saw_claim);
    CHECK(saw_initial);
    CHECK(saw_paused_time);

    engine.stop(); // cancels what is still waiting on the agents ...
    body.stop();
    engine_link.reset(); // ... and the links send those results as their last word
    body_link.reset();
}

TEST_CASE(control_server_applies_each_write_of_the_same_value)
{
    // An input that always reads false, whose setter counts its writes: the same value written
    // through the API four times (two times, then twice for one time) is four operations, each
    // applied, and four setter calls. Nothing on the way drops a write of an unchanged value.
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Spy"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    control_silkit::HubTransport hub_link(server.hub(), controller.runtime());
    controller.set_start_window([&](const StartWindow& window) {
        static_cast<void>(hub_link.wait_for_hellos({"Spy"}, window.deadline(), [&] { return window.cancelled(); }));
    });

    std::mutex calls_mutex;
    std::vector<std::int64_t> calls; // the time of each setter call, in ms
    Peer spy(coordinated("Spy", registry.uri, 10ms));
    spy.input("spy.request", [] { return false; }, [&](bool) {
        const std::lock_guard lock(calls_mutex);
        calls.push_back(ms_of(spy.runtime().now()));
    });
    auto spy_link = std::make_unique<control_silkit::AgentTransport>(spy.agent(), spy.runtime());

    const auto stub = v1::ControlService::NewStub(
        grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));
    const auto call = [&](auto method, const auto& request, auto& reply) {
        grpc::ClientContext context;
        context.set_deadline(std::chrono::system_clock::now() + 20s);
        return (stub.get()->*method)(&context, request, &reply);
    };
    start_together(controller, {&spy});
    v1::TimeState state;
    v1::WaitPausedRequest wait_paused;
    wait_paused.set_timeout_ms(10000);
    CHECK(call(&v1::ControlService::Stub::WaitPaused, wait_paused, state).ok());
    CHECK(state.paused() && state.now_ns() == 0);

    std::string spy_incarnation;
    std::uint64_t spy_connection = 0;
    {
        v1::ListPeersReply peers;
        CHECK(call(&v1::ControlService::Stub::ListPeers, v1::ListPeersRequest{}, peers).ok());
        for (const auto& p : peers.peers())
        {
            if (p.participant() == "Spy")
            {
                spy_incarnation = p.incarnation();
                spy_connection = p.connection_id();
            }
        }
        CHECK(!spy_incarnation.empty() && spy_connection != 0);
    }

    const auto write = [&](std::chrono::milliseconds at) {
        v1::WriteRequest request;
        auto* w = request.add_writes();
        w->set_peer("Spy");
        w->set_name("spy.request");
        w->mutable_value()->set_b(true);
        request.set_at_ns(ns(at));
        auto* t = request.add_targets();
        t->set_peer("Spy");
        t->set_incarnation(spy_incarnation);
        t->set_connection_id(spy_connection);
        v1::WriteReply reply;
        CHECK(call(&v1::ControlService::Stub::Write, request, reply).ok());
        return reply.seq();
    };
    const std::vector<std::pair<std::uint64_t, std::chrono::milliseconds>> written{
        {write(20ms), 20ms}, {write(40ms), 40ms}, {write(60ms), 60ms}, {write(60ms), 60ms}};
    v1::RunUntilRequest run;
    run.set_at_ns(ns(100ms));
    CHECK(call(&v1::ControlService::Stub::RunUntil, run, state).ok());
    CHECK(call(&v1::ControlService::Stub::WaitPaused, wait_paused, state).ok());
    CHECK_EQ(state.now_ns(), ns(100ms));

    for (const auto& [seq, at] : written)
    {
        v1::WaitOperationRequest wait_done;
        wait_done.set_seq(seq);
        wait_done.set_timeout_ms(10000);
        v1::Operation op;
        CHECK(call(&v1::ControlService::Stub::WaitOperation, wait_done, op).ok());
        CHECK(op.done() && op.targets_size() == 1);
        CHECK(op.targets(0).status() == v1::TARGET_STATUS_APPLIED);
        CHECK_EQ(op.targets(0).applied_at_ns(), ns(at));
    }
    {
        const std::lock_guard lock(calls_mutex);
        CHECK((calls == std::vector<std::int64_t>{20, 40, 60, 60}));
    }
    // The input still reads false.
    v1::GetValuesRequest get;
    get.set_peer("Spy");
    v1::GetValuesReply values;
    CHECK(call(&v1::ControlService::Stub::GetValues, get, values).ok() && values.has_values());
    CHECK(values.snapshot().values(1).has_b() && !values.snapshot().values(1).b()); // after ecu.connected

    v1::StopRequest stop;
    stop.set_reason("test done");
    CHECK(call(&v1::ControlService::Stub::Stop, stop, state).ok());
    const auto finished = spy.wait(30s);
    CHECK(finished.has_value() && *finished == orch::ParticipantState::Shutdown);
    spy.stop();
    spy_link.reset();
}

TEST_CASE(control_server_shutdown_ends_waiting_calls)
{
    // A client waits for an operation that will not finish (the agent never answers); shutting
    // the server down ends the wait at once instead of after the client's timeout.
    auto server = std::make_unique<control_grpc::ControlServer>(control_grpc::ServerOptions{.listen = "127.0.0.1:0"});
    const std::string address = "127.0.0.1:" + std::to_string(server->port());
    control::PeerHello hello;
    hello.participant = "Idle";
    hello.incarnation = "1";
    control::VariableInfo x;
    x.name = "x";
    hello.schema = {x};
    server->hub().agent_connected(hello, std::make_shared<SilentLink>());
    const auto seq = server->hub().write(control::OperationRequest{{{"Idle", "x", 1.0}}});
    const auto stub = v1::ControlService::NewStub(grpc::CreateChannel(address, grpc::InsecureChannelCredentials()));
    std::atomic<bool> returned{false};
    std::thread waiter([&] {
        grpc::ClientContext context;
        v1::WaitOperationRequest request;
        request.set_seq(seq);
        request.set_timeout_ms(vehicle_sil::test::scaled_timeout(50s).count());
        v1::Operation op;
        static_cast<void>(stub->WaitOperation(&context, request, &op));
        returned = true;
    });
    std::this_thread::sleep_for(300ms);
    CHECK(!returned.load());
    const auto begin = std::chrono::steady_clock::now();
    server->shutdown();
    CHECK(std::chrono::steady_clock::now() - begin < vehicle_sil::test::scaled_timeout(5s));
    CHECK(eventually([&] { return returned.load(); }));
    waiter.join();
}

TEST_CASE(control_server_lists_simulation_participants_without_an_agent)
{
    // The server, as the controller, sees every participant of the simulation through the SIL Kit
    // registry, on whatever PC it runs: one without an agent is listed with its SIL Kit state.
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Plain"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    ParticipantRuntime plain(vehicle_sil::unit::coordinated_options("Plain", registry.uri, VirtualTimeOptions{10ms}));
    const auto stub = v1::ControlService::NewStub(
        grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));
    const auto listed = [&](const std::string& state) {
        grpc::ClientContext context;
        v1::ListPeersReply peers;
        return stub->ListPeers(&context, v1::ListPeersRequest{}, &peers).ok() && peers.peers_size() == 1
               && peers.peers(0).participant() == "Plain" && !peers.peers(0).has_agent()
               && peers.peers(0).simulation_state() == state;
    };
    // Before its lifecycle starts, SIL Kit has no state for it yet; once it runs, it is Running.
    CHECK(listed(""));
    plain.set_step_handler([](SimTime, SimDuration) {});
    vehicle_sil::unit::start_together(controller, {&plain}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(eventually([&] { return listed("Running"); }));
    controller.stop("done");
    plain.stop("done");
}

TEST_CASE(control_server_time_control_of_matches_simulation_lifecycle)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Plain"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);

    // Before start(): started() is false and state is not Running.
    const auto before = time->state();
    CHECK(before.available);
    CHECK(!before.running);
    CHECK(!before.ended);
    const auto holding_before = time_view_of(controller, /*holding=*/true);
    CHECK(holding_before.available);
    CHECK(holding_before.paused);
    CHECK(!holding_before.running);
    CHECK(!holding_before.ended);
    CHECK(!holding_before.pause_target.has_value());

    // Inside the start window: runtime().started() is already true, before ParticipantState::Running.
    bool saw_start_window = false;
    bool started_in_window = false;
    control_grpc::TimeView in_window;
    controller.set_start_window([&](const StartWindow&) {
        started_in_window = controller.runtime().started();
        in_window = time->state();
        saw_start_window = true;
    });

    ParticipantRuntime plain(vehicle_sil::unit::coordinated_options("Plain", registry.uri, VirtualTimeOptions{10ms}));
    plain.set_step_handler([](SimTime, SimDuration) {});
    vehicle_sil::unit::start_together(controller, {&plain}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(saw_start_window);
    CHECK(started_in_window);
    CHECK(in_window.available);
    CHECK(!in_window.running);
    CHECK(!in_window.ended);

    // Once Running and paused at 0 ms: running is true, paused is true, ended is false.
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(10s)).has_value());
    CHECK(eventually([&] {
        const auto s = time->state();
        return s.available && s.running && s.paused && !s.ended && s.now == SimTime{};
    }));

    // Advance while paused, then stop while a run_until() pause_target is active: ended clears
    // pause_target, excludes paused, clamps now >= runtime().now(), and overrides holding=true.
    time->run_until(SimTime{} + 30ms);
    const auto reached = time->wait_paused(vehicle_sil::test::scaled_timeout(10s));
    CHECK(reached.has_value() && *reached == SimTime{} + 30ms);
    time->set_speed(0.001);
    time->run_until(SimTime{} + 200ms);
    CHECK(time->state().pause_target == SimTime{} + 200ms);
    time->stop("done");
    const auto finished = plain.wait_until_finished(vehicle_sil::test::scaled_timeout(30s));
    CHECK(finished.has_value() && *finished == orch::ParticipantState::Shutdown);
    CHECK(eventually([&] { return time->state().ended; }));
    const auto after = time->state();
    CHECK(after.available);
    CHECK(after.ended);
    CHECK(!after.running);
    CHECK(!(after.paused && after.ended));
    CHECK(!after.pause_target.has_value());
    CHECK(after.now >= controller.runtime().now());
    const auto holding_after = time_view_of(controller, /*holding=*/true);
    CHECK(holding_after.available);
    CHECK(holding_after.ended);
    CHECK(!holding_after.paused);
    CHECK(!holding_after.running);
    CHECK(!holding_after.pause_target.has_value());
    CHECK(holding_after.now == std::max(SimTime{}, controller.runtime().now()));
    controller.stop("done");
    plain.stop("done");
}

TEST_CASE(control_server_time_view_of_holding_after_abort_reports_ended)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Plain"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);

    std::atomic<bool> in_window{false};
    controller.set_start_window([&](const StartWindow& window) {
        in_window = true;
        while (!window.cancelled())
        {
            std::this_thread::sleep_for(5ms);
        }
    });

    ParticipantRuntime plain(vehicle_sil::unit::coordinated_options("Plain", registry.uri, VirtualTimeOptions{10ms}));
    plain.set_step_handler([](SimTime, SimDuration) {});
    std::thread starter([&] {
        try
        {
            plain.start(30s);
        }
        catch (const std::exception&)
        {
        }
    });
    bool saw_window = false;
    std::thread aborter([&] {
        saw_window = eventually([&] { return in_window.load(); });
        if (saw_window)
        {
            controller.abort();
        }
    });

    bool start_threw = false;
    try
    {
        controller.start(30s);
    }
    catch (const std::exception&)
    {
        start_threw = true;
    }
    aborter.join();
    starter.join();

    CHECK(saw_window);
    CHECK(start_threw);
    const auto ctrl_finished = controller.wait_until_finished(vehicle_sil::test::scaled_timeout(30s));
    CHECK(ctrl_finished.has_value() && *ctrl_finished == orch::ParticipantState::Shutdown);
    const auto plain_finished = plain.wait_until_finished(vehicle_sil::test::scaled_timeout(30s));
    CHECK(plain_finished.has_value() && *plain_finished == orch::ParticipantState::Shutdown);

    const auto holding_after = time_view_of(controller, /*holding=*/true);
    CHECK(holding_after.available);
    CHECK(holding_after.ended);
    CHECK(!holding_after.paused);
    CHECK(!holding_after.running);
    CHECK(!holding_after.pause_target.has_value());
    CHECK(holding_after.now == std::max(SimTime{}, controller.runtime().now()));
}

TEST_CASE(control_server_can_query_rpcs)
{
    // 1. When no CAN query source is attached, all 3 RPCs succeed with retention.available = false.
    {
        control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
        const auto stub = v1::ControlService::NewStub(
            grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));
        {
            grpc::ClientContext ctx;
            v1::GetCanSummaryReply rep;
            CHECK(stub->GetCanSummary(&ctx, v1::GetCanSummaryRequest{}, &rep).ok());
            CHECK(!rep.retention().available());
        }
        {
            grpc::ClientContext ctx;
            v1::QueryCanFramesReply rep;
            CHECK(stub->QueryCanFrames(&ctx, v1::QueryCanFramesRequest{}, &rep).ok());
            CHECK(!rep.retention().available());
        }
        {
            grpc::ClientContext ctx;
            v1::GetCanBucketsReply rep;
            CHECK(stub->GetCanBuckets(&ctx, v1::GetCanBucketsRequest{}, &rep).ok());
            CHECK(!rep.retention().available());
        }
        {
            grpc::ClientContext ctx;
            v1::GetCanLatestReply rep;
            CHECK(stub->GetCanLatest(&ctx, v1::GetCanLatestRequest{}, &rep).ok());
            CHECK(!rep.retention().available());
        }
        {
            grpc::ClientContext ctx;
            v1::QueryCanJ1939MessagesReply rep;
            CHECK(stub->QueryCanJ1939Messages(&ctx, v1::QueryCanJ1939MessagesRequest{}, &rep).ok());
            CHECK(!rep.retention().available());
        }
        {
            grpc::ClientContext ctx;
            v1::GetCanJ1939MessageDetailRequest req;
            req.set_first_seq(1);
            v1::GetCanJ1939MessageDetailReply rep;
            CHECK(stub->GetCanJ1939MessageDetail(&ctx, req, &rep).ok());
            CHECK(!rep.retention().available());
            CHECK(!rep.found());
        }
    }

    // 2. With a CanQuerySource attached: full filter/cursor/buckets/latest round-trip + invalid arg validation.
    struct FakeCanQuery final : control_grpc::CanQuerySource
    {
        mutable std::mutex mu;
        mutable control_grpc::CanQueryRequest last_query{};
        mutable control_grpc::CanBucketsRequest last_buckets{};
        mutable std::uint32_t last_latest_max_keys = 0;
        mutable control_grpc::CanJ1939MessagesRequest last_j1939_query{};
        mutable std::uint64_t last_j1939_detail_seq = 0;

        [[nodiscard]] control_grpc::CanSummaryResult summary() const override
        {
            control_grpc::CanSummaryResult r;
            r.retention.available = true;
            r.retention.recording = true;
            r.retention.closed = false;
            r.retention.clean_close = true;
            r.retention.max_bytes = 64u * 1024u * 1024u;
            r.retention.retained_bytes = 12345;
            r.retention.chunk_count = 2;
            r.retention.chunk_target_bytes = 65536;
            r.retention.total_frames = 500;
            r.retention.retained_frames = 420;
            r.retention.dropped_frames = 3;
            r.retention.untimed_dropped = 1;
            r.retention.oldest_seq = 81;
            r.retention.latest_seq = 500;
            r.retention.oldest_at_ns = 10'000'000;
            r.retention.latest_at_ns = 900'000'000;
            r.can_networks = {{"J1939_CAN", 400, 2, 1, 10'000'000, 20'000'000}, {"BODY_CAN", 100, 0, 0, std::nullopt, std::nullopt}};
            return r;
        }

        [[nodiscard]] control_grpc::CanQueryResult query(const control_grpc::CanQueryRequest& req) const override
        {
            {
                const std::lock_guard lock(mu);
                last_query = req;
            }
            control_grpc::CanQueryResult r;
            r.retention = summary().retention;
            r.can_networks = {"J1939_CAN", "BODY_CAN"};
            control_grpc::CanFrameRecord rec;
            rec.seq = 123;
            rec.at_ns = 250'000'000;
            rec.net_idx = 0;
            rec.id = 0x18FEF100u;
            rec.flags = 5u; // extended + fd
            rec.dlc = 15;
            rec.data_len = 64;
            rec.data.fill(std::uint8_t{0xA5});
            r.items.push_back(rec);
            r.has_more = true;
            r.scan_limited = true;
            r.cursor_seq = 123;
            r.scanned_chunks = 2;
            r.skipped_chunks = 1;
            r.total_chunks_in_range = 3;
            r.requested_evicted = true;
            return r;
        }

        [[nodiscard]] control_grpc::CanBucketsResult buckets(const control_grpc::CanBucketsRequest& req) const override
        {
            {
                const std::lock_guard lock(mu);
                last_buckets = req;
            }
            control_grpc::CanBucketsResult r;
            r.retention = summary().retention;
            r.buckets = {{0, 500'000'000, 30, 81, 200}, {500'000'000, 1'000'000'000, 12, 201, 500}};
            r.approximate = true;
            r.complete = true;
            r.scanned_chunks = 2;
            r.skipped_chunks = 0;
            return r;
        }

        [[nodiscard]] control_grpc::CanLatestResult latest(std::uint32_t max_keys) const override
        {
            {
                const std::lock_guard lock(mu);
                last_latest_max_keys = max_keys;
            }
            control_grpc::CanLatestResult r;
            r.retention = summary().retention;
            r.can_networks = {"J1939_CAN", "BODY_CAN"};

            // Entry 0: first-seen key (prev_data and prev_dlc absent)
            control_grpc::CanLatestEntry e0;
            e0.latest.seq = 81;
            e0.latest.at_ns = 10'000'000;
            e0.latest.net_idx = 0;
            e0.latest.id = 0x123u;
            e0.latest.flags = 0u;
            e0.latest.dlc = 2;
            e0.latest.data_len = 2;
            e0.latest.data[0] = 0xCA;
            e0.latest.data[1] = 0xFE;
            e0.count = 1;
            e0.last_at_ns = 10'000'000;
            r.entries.push_back(e0);

            // Entry 1: RTR DLC-only change (0-byte prev_data present -> empty bytes, prev_dlc = 4 -> dlc = 8)
            control_grpc::CanLatestEntry e1;
            e1.latest.seq = 500;
            e1.latest.at_ns = 900'000'000;
            e1.latest.net_idx = 1;
            e1.latest.id = 0x456u;
            e1.latest.flags = 2u; // RTR
            e1.latest.dlc = 8;
            e1.latest.data_len = 0;
            e1.prev_data = std::vector<std::uint8_t>{};
            e1.prev_dlc = 4;
            e1.count = 4999;
            e1.last_interval_ns = 0;
            e1.last_at_ns = 900'000'000;
            r.entries.push_back(e1);

            r.overflow = 7;
            return r;
        }

        [[nodiscard]] control_grpc::CanJ1939MessagesResult
        j1939_messages(const control_grpc::CanJ1939MessagesRequest& req) const override
        {
            {
                const std::lock_guard lock(mu);
                last_j1939_query = req;
            }
            control_grpc::CanJ1939MessagesResult r;
            r.retention = summary().retention;
            r.can_networks = {"J1939_CAN", "BODY_CAN"};
            control_grpc::CanJ1939Message m;
            m.first_seq = 200;
            m.last_seq = 206;
            m.at_ns = 300'000'000;
            m.ack_at_ns = 315'000'000;
            m.started_at_ns = 250'000'000;
            m.net_idx = 0;
            m.transport = control_grpc::CanJ1939Transport::RtsCts;
            m.status = control_grpc::CanJ1939MessageStatus::Complete;
            m.abort_reason = 0;
            m.priority = 6;
            m.pgn = 0xEF00u;
            m.has_pgn = true;
            m.pdu1 = true;
            m.sa = 0x21;
            m.da = 0x33;
            m.da_kind = control_grpc::CanDaKind::Specific;
            m.length = 20;
            m.expected_length = 20;
            m.packets_expected = 3;
            m.packets_received = 3;
            m.frame_count = 6;
            m.conflicting_packets = 1;
            m.retransmit_count = 1;
            m.data.assign(20, std::uint8_t{0x42});
            r.items.push_back(std::move(m));
            r.has_more = true;
            r.scan_limited = false;
            r.cursor_at_ns = 300'000'000;
            r.cursor_seq = 200;
            r.scanned_chunks = 2;
            r.skipped_chunks = 5;
            r.total_chunks_in_range = 7;
            r.skipped_non_j1939_frames = 3;
            return r;
        }

        [[nodiscard]] control_grpc::CanJ1939MessageDetailResult
        j1939_message_detail(std::uint64_t first_seq) const override
        {
            {
                const std::lock_guard lock(mu);
                last_j1939_detail_seq = first_seq;
            }
            control_grpc::CanJ1939MessageDetailResult r;
            r.retention = summary().retention;
            r.can_networks = {"J1939_CAN", "BODY_CAN"};
            r.found = true;
            r.message = j1939_messages(control_grpc::CanJ1939MessagesRequest{}).items[0];
            control_grpc::CanJ1939ConstituentFrame cf;
            cf.frame.seq = first_seq;
            cf.frame.at_ns = 250'000'000;
            cf.frame.net_idx = 0;
            cf.frame.id = 0x1CEC3321u;
            cf.frame.flags = 1u;
            cf.frame.dlc = 8;
            cf.frame.data_len = 8;
            cf.role = control_grpc::CanJ1939FrameRole::Rts;
            cf.retransmit = false;
            cf.from_responder = false;
            r.frames.push_back(cf);
            control_grpc::CanJ1939ConstituentFrame ack_cf;
            ack_cf.frame.seq = first_seq + 6;
            ack_cf.frame.at_ns = 315'000'000;
            ack_cf.frame.net_idx = 0;
            ack_cf.frame.id = 0x1CEC2133u;
            ack_cf.frame.flags = 1u;
            ack_cf.frame.dlc = 8;
            ack_cf.frame.data_len = 8;
            ack_cf.role = control_grpc::CanJ1939FrameRole::EndOfMsgAck;
            ack_cf.from_responder = true;
            r.frames.push_back(ack_cf);
            return r;
        }
    };

    auto fake = std::make_shared<FakeCanQuery>();
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .can_query = fake});
    const auto stub = v1::ControlService::NewStub(
        grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));

    {
        grpc::ClientContext ctx;
        v1::GetCanSummaryReply rep;
        CHECK(stub->GetCanSummary(&ctx, v1::GetCanSummaryRequest{}, &rep).ok());
        CHECK(rep.retention().available() && rep.retention().recording());
        CHECK_EQ(rep.retention().max_bytes(), std::uint64_t{64u * 1024u * 1024u});
        CHECK_EQ(rep.retention().total_frames(), std::uint64_t{500});
        CHECK_EQ(rep.retention().retained_frames(), std::uint64_t{420});
        CHECK_EQ(rep.retention().dropped_frames(), std::uint64_t{3});
        CHECK_EQ(rep.retention().untimed_dropped(), std::uint64_t{1});
        CHECK_EQ(rep.retention().oldest_seq(), std::uint64_t{81});
        CHECK_EQ(rep.retention().latest_seq(), std::uint64_t{500});
        CHECK(rep.retention().has_oldest_at_ns() && rep.retention().oldest_at_ns() == 10'000'000);
        CHECK(rep.retention().has_latest_at_ns() && rep.retention().latest_at_ns() == 900'000'000);
        CHECK_EQ(rep.networks_size(), 2);
        CHECK(rep.networks(0).name() == "J1939_CAN" && rep.networks(0).total_frames() == 400 &&
              rep.networks(0).dropped_frames() == 2 && rep.networks(0).untimed_dropped() == 1);
    }

    {
        grpc::ClientContext ctx;
        v1::QueryCanFramesRequest req;
        auto* f = req.mutable_filter();
        f->add_networks("J1939_CAN");
        f->add_can_ids(0x18FEF100u);
        f->add_pgns(0xFEF1u);
        f->add_sas(0x00u);
        f->add_das(0xFFu);
        f->set_da_kind("global");
        f->set_extended(true);
        f->set_rtr(false);
        f->set_fd(true);
        f->set_from_ns(100'000'000);
        f->set_to_ns(500'000'000);
        req.set_after_seq(50);
        req.set_direction(v1::CAN_SCAN_DIRECTION_BACKWARD);
        req.set_limit(25);
        req.set_scan_limit_chunks(4);

        v1::QueryCanFramesReply rep;
        CHECK(stub->QueryCanFrames(&ctx, req, &rep).ok());
        CHECK(rep.retention().available());
        CHECK_EQ(rep.networks_size(), 2);
        CHECK_EQ(rep.items_size(), 1);
        CHECK_EQ(rep.items(0).seq(), std::uint64_t{123});
        CHECK_EQ(rep.items(0).id(), std::uint32_t{0x18FEF100u});
        CHECK_EQ(rep.items(0).flags(), std::uint32_t{5u});
        CHECK_EQ(rep.items(0).data().size(), std::size_t{64});
        CHECK(rep.has_cursor_seq() && rep.cursor_seq() == 123);
        CHECK(rep.has_more() && rep.scan_limited() && rep.requested_evicted());

        const std::lock_guard lock(fake->mu);
        CHECK(fake->last_query.filter.da_kind == control_grpc::CanDaKind::Global);
        CHECK((fake->last_query.filter.sas == std::vector<std::uint8_t>{0}));
        CHECK((fake->last_query.filter.das == std::vector<std::uint8_t>{0xFF}));
        CHECK(fake->last_query.direction == control_grpc::CanScanDirection::Backward);
        CHECK_EQ(fake->last_query.limit, std::uint32_t{25});
        CHECK_EQ(fake->last_query.scan_limit_chunks, std::uint32_t{4});
    }

    {
        grpc::ClientContext ctx;
        v1::GetCanBucketsRequest req;
        req.set_bucket_count(2);
        req.set_from_ns(0);
        req.set_to_ns(1'000'000'000);
        req.set_exact(false);
        v1::GetCanBucketsReply rep;
        CHECK(stub->GetCanBuckets(&ctx, req, &rep).ok());
        CHECK(rep.retention().available());
        CHECK(rep.approximate() && rep.complete());
        CHECK_EQ(rep.buckets_size(), 2);
        CHECK_EQ(rep.buckets(0).count(), std::uint64_t{30});
        CHECK_EQ(rep.buckets(1).count(), std::uint64_t{12});
    }

    {
        // Unset max_keys uses server default (4096); explicit max_keys passes through.
        grpc::ClientContext ctx;
        v1::GetCanLatestReply rep;
        CHECK(stub->GetCanLatest(&ctx, v1::GetCanLatestRequest{}, &rep).ok());
        CHECK(rep.retention().available());
        CHECK_EQ(rep.networks_size(), 2);
        CHECK_EQ(rep.entries_size(), 2);
        CHECK_EQ(rep.overflow(), std::uint64_t{7});
        CHECK_EQ(rep.entries(0).latest().id(), std::uint32_t{0x123u});
        CHECK_EQ(rep.entries(0).count(), std::uint64_t{1});
        CHECK(!rep.entries(0).has_prev_data());
        CHECK(!rep.entries(0).has_prev_dlc());
        CHECK(!rep.entries(0).has_last_interval_ns());
        CHECK(rep.entries(0).has_last_at_ns() && rep.entries(0).last_at_ns() == 10'000'000);

        CHECK_EQ(rep.entries(1).latest().id(), std::uint32_t{0x456u});
        CHECK_EQ(rep.entries(1).count(), std::uint64_t{4999});
        CHECK(rep.entries(1).has_prev_data() && rep.entries(1).prev_data().empty());
        CHECK(rep.entries(1).has_prev_dlc() && rep.entries(1).prev_dlc() == 4u);
        CHECK(rep.entries(1).has_last_interval_ns() && rep.entries(1).last_interval_ns() == 0);
        CHECK(rep.entries(1).has_last_at_ns() && rep.entries(1).last_at_ns() == 900'000'000);
        {
            const std::lock_guard lock(fake->mu);
            CHECK_EQ(fake->last_latest_max_keys, control_grpc::kDefaultCanLatestMaxKeys);
        }

        grpc::ClientContext ctx2;
        v1::GetCanLatestRequest req2;
        req2.set_max_keys(128);
        v1::GetCanLatestReply rep2;
        CHECK(stub->GetCanLatest(&ctx2, req2, &rep2).ok());
        {
            const std::lock_guard lock(fake->mu);
            CHECK_EQ(fake->last_latest_max_keys, std::uint32_t{128});
        }
    }

    // Invalid filter / max_keys arguments return INVALID_ARGUMENT.
    {
        grpc::ClientContext ctx;
        v1::GetCanLatestRequest req;
        req.set_max_keys(0);
        v1::GetCanLatestReply rep;
        CHECK(stub->GetCanLatest(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        grpc::ClientContext ctx;
        v1::GetCanLatestRequest req;
        req.set_max_keys(control_grpc::kMaxCanLatestMaxKeys + 1);
        v1::GetCanLatestReply rep;
        CHECK(stub->GetCanLatest(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        grpc::ClientContext ctx;
        v1::QueryCanFramesRequest req;
        req.mutable_filter()->add_sas(256);
        v1::QueryCanFramesReply rep;
        CHECK(stub->QueryCanFrames(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        grpc::ClientContext ctx;
        v1::QueryCanFramesRequest req;
        req.mutable_filter()->add_das(300);
        v1::QueryCanFramesReply rep;
        CHECK(stub->QueryCanFrames(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        grpc::ClientContext ctx;
        v1::GetCanBucketsRequest req;
        req.mutable_filter()->set_da_kind("bogus");
        v1::GetCanBucketsReply rep;
        CHECK(stub->GetCanBuckets(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }

    // 3. J1939 reconstructed message query + detail round-trip and INVALID_ARGUMENT validation.
    {
        grpc::ClientContext ctx;
        v1::QueryCanJ1939MessagesRequest req;
        auto* f = req.mutable_filter();
        f->add_networks("J1939_CAN");
        f->add_pgns(0xEF00u);
        f->set_pgn_prefix("EF");
        f->add_sas(0x21u);
        f->add_das(0x33u);
        f->set_da_kind("specific");
        f->add_transports(v1::CAN_J1939_TRANSPORT_RTS_CTS);
        f->add_statuses(v1::CAN_J1939_MESSAGE_STATUS_COMPLETE);
        f->set_from_ns(200'000'000);
        f->set_to_ns(400'000'000);
        req.set_after_at_ns(210'000'000);
        req.set_after_seq(150);
        req.set_direction(v1::CAN_SCAN_DIRECTION_FORWARD);
        req.set_limit(100);
        req.set_scan_limit_chunks(16);

        v1::QueryCanJ1939MessagesReply rep;
        CHECK(stub->QueryCanJ1939Messages(&ctx, req, &rep).ok());
        CHECK(rep.retention().available());
        CHECK_EQ(rep.networks_size(), 2);
        CHECK_EQ(rep.items_size(), 1);
        const auto& m = rep.items(0);
        CHECK_EQ(m.first_seq(), std::uint64_t{200});
        CHECK_EQ(m.last_seq(), std::uint64_t{206});
        CHECK_EQ(m.at_ns(), std::int64_t{300'000'000});
        CHECK(m.has_ack_at_ns() && m.ack_at_ns() == 315'000'000);
        CHECK_EQ(m.started_at_ns(), std::int64_t{250'000'000});
        CHECK(m.transport() == v1::CAN_J1939_TRANSPORT_RTS_CTS);
        CHECK(m.status() == v1::CAN_J1939_MESSAGE_STATUS_COMPLETE);
        CHECK(m.has_pgn() && m.pgn() == 0xEF00u && m.pdu1());
        CHECK(m.sa() == 0x21u && m.has_da() && m.da() == 0x33u && m.da_kind() == "specific");
        CHECK_EQ(m.length(), std::uint32_t{20});
        CHECK_EQ(m.expected_length(), std::uint32_t{20});
        CHECK_EQ(m.packets_expected(), std::uint32_t{3});
        CHECK_EQ(m.packets_received(), std::uint32_t{3});
        CHECK_EQ(m.frame_count(), std::uint32_t{6});
        CHECK_EQ(m.conflicting_packets(), std::uint32_t{1});
        CHECK_EQ(m.retransmit_count(), std::uint32_t{1});
        CHECK_EQ(m.data().size(), std::size_t{20});
        CHECK(rep.has_more());
        CHECK(rep.has_cursor_at_ns() && rep.cursor_at_ns() == 300'000'000);
        CHECK(rep.has_cursor_seq() && rep.cursor_seq() == 200);
        CHECK_EQ(rep.skipped_non_j1939_frames(), std::uint64_t{3});

        const std::lock_guard lock(fake->mu);
        CHECK(fake->last_j1939_query.filter.pgn_prefix == "EF");
        CHECK(fake->last_j1939_query.filter.da_kind == control_grpc::CanDaKind::Specific);
        CHECK(fake->last_j1939_query.filter.transports ==
              std::vector<control_grpc::CanJ1939Transport>{control_grpc::CanJ1939Transport::RtsCts});
        CHECK(fake->last_j1939_query.filter.statuses ==
              std::vector<control_grpc::CanJ1939MessageStatus>{control_grpc::CanJ1939MessageStatus::Complete});
        CHECK(fake->last_j1939_query.after_at_ns == std::optional<std::int64_t>{210'000'000});
        CHECK(fake->last_j1939_query.after_seq == std::optional<std::uint64_t>{150});
    }

    {
        grpc::ClientContext ctx;
        v1::GetCanJ1939MessageDetailRequest req;
        req.set_first_seq(200);
        v1::GetCanJ1939MessageDetailReply rep;
        CHECK(stub->GetCanJ1939MessageDetail(&ctx, req, &rep).ok());
        CHECK(rep.found() && !rep.evicted() && !rep.partial_frames_evicted());
        CHECK_EQ(rep.message().first_seq(), std::uint64_t{200});
        CHECK_EQ(rep.frames_size(), 2);
        CHECK(rep.frames(0).role() == v1::CAN_J1939_FRAME_ROLE_RTS && !rep.frames(0).from_responder());
        CHECK(rep.frames(1).role() == v1::CAN_J1939_FRAME_ROLE_END_OF_MSG_ACK && rep.frames(1).from_responder());
    }

    // Invalid J1939 filter & detail args -> INVALID_ARGUMENT
    {
        grpc::ClientContext ctx;
        v1::QueryCanJ1939MessagesRequest req;
        req.mutable_filter()->add_transports(v1::CAN_J1939_TRANSPORT_UNSPECIFIED);
        v1::QueryCanJ1939MessagesReply rep;
        CHECK(stub->QueryCanJ1939Messages(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        grpc::ClientContext ctx;
        v1::QueryCanJ1939MessagesRequest req;
        req.mutable_filter()->add_statuses(v1::CAN_J1939_MESSAGE_STATUS_UNSPECIFIED);
        v1::QueryCanJ1939MessagesReply rep;
        CHECK(stub->QueryCanJ1939Messages(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        grpc::ClientContext ctx;
        v1::QueryCanJ1939MessagesRequest req;
        req.mutable_filter()->add_pgns(0x40000u);
        v1::QueryCanJ1939MessagesReply rep;
        CHECK(stub->QueryCanJ1939Messages(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        grpc::ClientContext ctx;
        v1::GetCanJ1939MessageDetailRequest req;
        req.set_first_seq(0);
        v1::GetCanJ1939MessageDetailReply rep;
        CHECK(stub->GetCanJ1939MessageDetail(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
}

TEST_CASE(control_server_standalone_step_requires_settled_pause_without_future_reservation)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Plain"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    ParticipantRuntime plain(vehicle_sil::unit::coordinated_options("Plain", registry.uri, VirtualTimeOptions{10ms}));
    plain.set_step_handler([](SimTime, SimDuration) {});
    const auto stub = v1::ControlService::NewStub(
        grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));

    vehicle_sil::unit::start_together(controller, {&plain}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{}));

    // Advance to 100 ms and pause.
    {
        grpc::ClientContext ctx;
        v1::RunUntilRequest req;
        req.set_at_ns(100'000'000);
        v1::TimeState rep;
        CHECK(stub->RunUntil(&ctx, req, &rep).ok());
    }
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{} + 100ms));

    // Reserve pause at 1000 ms while paused at 100 ms -> Step(+10 ms) fails with FAILED_PRECONDITION
    // and leaves paused=true, now=100 ms, pause_target=1000 ms untouched.
    {
        grpc::ClientContext ctx;
        v1::PauseRequest req;
        req.set_at_ns(1'000'000'000);
        v1::TimeState rep;
        CHECK(stub->Pause(&ctx, req, &rep).ok());
        CHECK(rep.paused() && rep.now_ns() == 100'000'000 && rep.has_pause_target_ns()
              && rep.pause_target_ns() == 1'000'000'000);
    }
    {
        grpc::ClientContext ctx;
        v1::StepRequest req;
        req.set_duration_ns(10'000'000);
        v1::TimeState rep;
        const grpc::Status st = stub->Step(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
    }
    {
        grpc::ClientContext ctx;
        v1::TimeState rep;
        CHECK(stub->GetTime(&ctx, v1::GetTimeRequest{}, &rep).ok());
        CHECK(rep.paused() && rep.now_ns() == 100'000'000 && rep.has_pause_target_ns()
              && rep.pause_target_ns() == 1'000'000'000);
    }

    // Clearing the reservation with Pause() allows Step(+10 ms) to advance cleanly to 110 ms.
    {
        grpc::ClientContext ctx;
        v1::TimeState rep;
        CHECK(stub->Pause(&ctx, v1::PauseRequest{}, &rep).ok());
        CHECK(rep.paused() && !rep.has_pause_target_ns());
    }
    {
        grpc::ClientContext ctx;
        v1::StepRequest req;
        req.set_duration_ns(10'000'000);
        v1::TimeState rep;
        CHECK(stub->Step(&ctx, req, &rep).ok());
    }
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{} + 110ms));

    // Running -> Step(+10 ms) fails with FAILED_PRECONDITION without creating a pause target.
    {
        grpc::ClientContext ctx;
        v1::SetSpeedRequest speed_req;
        speed_req.set_speed(1.0);
        v1::TimeState rep;
        CHECK(stub->SetSpeed(&ctx, speed_req, &rep).ok());
    }
    {
        grpc::ClientContext ctx;
        v1::TimeState rep;
        CHECK(stub->Resume(&ctx, v1::ResumeRequest{}, &rep).ok());
    }
    {
        grpc::ClientContext ctx;
        v1::StepRequest req;
        req.set_duration_ns(10'000'000);
        v1::TimeState rep;
        CHECK(stub->Step(&ctx, req, &rep).error_code() == grpc::StatusCode::FAILED_PRECONDITION);
    }
    CHECK(!controller.time_state().pause_target.has_value());

    controller.stop("done");
    plain.stop("done");
}

TEST_CASE(control_server_standalone_stop_while_paused_clears_paused_and_refuses_step)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Plain"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    ParticipantRuntime plain(vehicle_sil::unit::coordinated_options("Plain", registry.uri, VirtualTimeOptions{10ms}));
    plain.set_step_handler([](SimTime, SimDuration) {});
    const auto stub = v1::ControlService::NewStub(
        grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));

    vehicle_sil::unit::start_together(controller, {&plain}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{}));

    // Advance to 100 ms and add a future reservation to verify Stop() clears both paused and pause_target.
    {
        grpc::ClientContext ctx;
        v1::RunUntilRequest req;
        req.set_at_ns(100'000'000);
        v1::TimeState rep;
        CHECK(stub->RunUntil(&ctx, req, &rep).ok());
    }
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{} + 100ms));
    {
        grpc::ClientContext ctx;
        v1::PauseRequest req;
        req.set_at_ns(1'000'000'000);
        v1::TimeState rep;
        CHECK(stub->Pause(&ctx, req, &rep).ok());
        CHECK(rep.paused() && rep.has_pause_target_ns());
    }

    // Stop() while paused must reply paused == false (and no pause_target), and subsequent Step
    // must fail with FAILED_PRECONDITION.
    {
        grpc::ClientContext ctx;
        v1::StopRequest req;
        req.set_reason("stop while paused");
        v1::TimeState rep;
        CHECK(stub->Stop(&ctx, req, &rep).ok());
        CHECK(!rep.paused());
        CHECK(!rep.has_pause_target_ns());
    }
    {
        grpc::ClientContext ctx;
        v1::StepRequest req;
        req.set_duration_ns(10'000'000);
        v1::TimeState rep;
        CHECK(stub->Step(&ctx, req, &rep).error_code() == grpc::StatusCode::FAILED_PRECONDITION);
    }
    {
        grpc::ClientContext ctx;
        v1::GetTimeRequest req;
        v1::TimeState rep;
        CHECK(stub->GetTime(&ctx, req, &rep).ok());
        CHECK(!rep.paused());
        CHECK(!rep.has_pause_target_ns());
    }

    controller.stop("done");
    plain.stop("done");
}

// gRPC round-trip of TARGET_STATUS_CANCELLED with applied_writes = 0, positive k, and unset (both
// simulated CommandResult and real Agent pre-step cancellation via ControlServer).
TEST_CASE(control_server_cancelled_applied_writes_round_trips_zero_positive_and_absent)
{
    struct RecordingLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
    auto& hub = server.hub();

    // Real Agent for Engine (with pre-step gate + regular input) and mock peer Body.
    control::Agent engine_agent;
    bool gate_rx = true;
    double level = 0.0;
    engine_agent.pre_step_input("ecu.bus.CAN0.rx", &gate_rx);
    engine_agent.input("engine.level", &level);
    engine_agent.complete_schema();
    struct AgentLinkAdapter final : control::AgentLink
    {
        control::Agent* agent = nullptr;
        std::vector<control::Command> sent;
        bool send(const control::Command& cmd) override
        {
            sent.push_back(cmd);
            return true;
        }
    };
    auto engine_link = std::make_shared<AgentLinkAdapter>();
    engine_link->agent = &engine_agent;
    const auto engine_conn =
        hub.agent_connected(control::PeerHello{"Engine", "e1", engine_agent.schema(), 64}, engine_link);

    control::VariableInfo body_a;
    body_a.name = "body.a";
    body_a.type = control::ValueType::Integer;
    body_a.causality = control::Causality::Input;
    control::VariableInfo body_b;
    body_b.name = "body.b";
    body_b.type = control::ValueType::Integer;
    body_b.causality = control::Causality::Input;
    auto body_link = std::make_shared<RecordingLink>();
    const auto body_conn =
        hub.agent_connected(control::PeerHello{"Body", "b1", {body_a, body_b}, 64}, body_link);

    const auto stub = v1::ControlService::NewStub(
        grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));

    const auto send_write = [&](std::initializer_list<std::tuple<const char*, const char*, std::variant<bool, std::int64_t, double>>> items) {
        grpc::ClientContext ctx;
        v1::WriteRequest req;
        req.set_at_ns(0);
        for (const auto& [peer, name, val] : items)
        {
            auto* w = req.add_writes();
            w->set_peer(peer);
            w->set_name(name);
            if (const auto* b = std::get_if<bool>(&val))
            {
                w->mutable_value()->set_b(*b);
            }
            else if (const auto* i = std::get_if<std::int64_t>(&val))
            {
                w->mutable_value()->set_i(*i);
            }
            else
            {
                w->mutable_value()->set_d(std::get<double>(val));
            }
        }
        auto* te = req.add_targets();
        te->set_peer("Engine");
        te->set_incarnation("e1");
        te->set_connection_id(engine_conn);
        auto* tb = req.add_targets();
        tb->set_peer("Body");
        tb->set_incarnation("b1");
        tb->set_connection_id(body_conn);
        v1::WriteReply rep;
        CHECK(stub->Write(&ctx, req, &rep).ok());
        return rep.seq();
    };
    const auto get_op = [&](std::uint64_t seq) {
        grpc::ClientContext ctx;
        v1::GetOperationRequest req;
        req.set_seq(seq);
        v1::Operation op;
        CHECK(stub->GetOperation(&ctx, req, &op).ok());
        return op;
    };

    // 1. Real Agent pre-step cancellation -> unset applied_writes; mock Body Cancelled with k=1 -> 1.
    const auto seq1 = send_write({
        {"Engine", "ecu.bus.CAN0.rx", false},
        {"Engine", "engine.level", 12.0},
        {"Body", "body.a", std::int64_t{1}},
        {"Body", "body.b", std::int64_t{2}},
    });
    CHECK_EQ(engine_link->sent.size(), std::size_t{1});
    hub.agent_submitted(engine_conn, seq1, engine_agent.submit(engine_link->sent.back()));
    hub.agent_submitted(body_conn, seq1, control::SubmitResult{control::SubmitStatus::Queued, {}});
    engine_agent.on_pre_step(SimTime{});
    engine_agent.finish();
    std::vector<control::CommandResult> drained;
    engine_agent.drain_results(drained);
    CHECK_EQ(drained.size(), std::size_t{1});
    hub.agent_result(engine_conn, drained[0]);
    hub.agent_result(body_conn,
                     control::CommandResult{seq1, control::CommandStatus::Cancelled, std::nullopt, false,
                                            "the simulation ended", std::uint32_t{1}});

    const v1::Operation op1 = get_op(seq1);
    CHECK(op1.done());
    CHECK_EQ(op1.targets_size(), 2);
    CHECK(op1.targets(0).peer() == "Engine" && op1.targets(0).status() == v1::TARGET_STATUS_CANCELLED);
    CHECK(!op1.targets(0).has_applied_writes() && !op1.targets(0).has_failed_write());
    CHECK(op1.targets(1).peer() == "Body" && op1.targets(1).status() == v1::TARGET_STATUS_CANCELLED);
    CHECK(op1.targets(1).has_applied_writes() && op1.targets(1).applied_writes() == 1);
    CHECK(!op1.targets(1).has_failed_write());

    // 2. Mock Body Cancelled with explicit 0 -> has_applied_writes() == true && applied_writes() == 0.
    const auto seq2 = send_write({{"Body", "body.a", std::int64_t{3}}, {"Body", "body.b", std::int64_t{4}}});
    hub.agent_submitted(body_conn, seq2, control::SubmitResult{control::SubmitStatus::Queued, {}});
    hub.agent_result(body_conn,
                     control::CommandResult{seq2, control::CommandStatus::Cancelled, std::nullopt, false,
                                            "the simulation ended", std::uint32_t{0}});
    const v1::Operation op2 = get_op(seq2);
    CHECK(op2.done());
    CHECK(op2.targets(0).status() == v1::TARGET_STATUS_CANCELLED);
    CHECK(op2.targets(0).has_applied_writes() && op2.targets(0).applied_writes() == 0);
    CHECK(!op2.targets(0).has_failed_write());
}
