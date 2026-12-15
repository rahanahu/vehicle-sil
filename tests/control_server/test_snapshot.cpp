// SPDX-License-Identifier: MIT
//
// GetSnapshot: the time state and the latest values of several peers in one call. With a time
// control and a hub the test feeds (the shape of the reply, the mark `consistent`, the order of the
// two reads, the bounds), and with a coordinated simulation whose agents reach the hub over SIL
// Kit (the values are never older than the time, while it runs and when it stands still).
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/server.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/peer/peer.hpp"

#include <grpcpp/grpcpp.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
namespace v1 = vehicle_sil::control::v1;
using vehicle_sil::unit::InProcessRegistry;

std::int64_t ns(std::chrono::nanoseconds d)
{
    return d.count();
}

SimTime at(SimDuration d)
{
    return SimTime{} + d;
}

/// A time control whose state the test sets; `on_state` runs in every state() before it answers.
class SetTime final : public control_grpc::TimeControl
{
public:
    mutable std::mutex mutex;
    control_grpc::TimeView view;
    std::function<void()> on_state;
    std::function<void()> after_state;
    bool fails = false;

    void set(SimTime now, bool paused, bool ended = false, bool running = true, SimDuration time_step = 10ms)
    {
        const std::lock_guard lock(mutex);
        view.available = true;
        view.now = now;
        view.paused = paused;
        view.running = running && !ended;
        view.ended = ended;
        view.time_step = time_step;
    }

    [[nodiscard]] control_grpc::TimeView state() const override
    {
        if (on_state)
        {
            on_state();
        }
        control_grpc::TimeView out;
        {
            const std::lock_guard lock(mutex);
            if (fails)
            {
                throw std::runtime_error("the time cannot be read now");
            }
            out = view;
        }
        if (after_state)
        {
            after_state();
        }
        return out;
    }
    void pause(std::optional<SimTime>) override {}
    void resume() override {}
    void run_until(SimTime) override {}
    void step(SimDuration) override {}
    void set_speed(std::optional<double>) override {}
    std::optional<SimTime> wait_paused(std::chrono::milliseconds) override { return std::nullopt; }
    void stop(const std::string&) override {}
    [[nodiscard]] std::vector<std::pair<std::string, std::string>> participants() const override { return {}; }
    [[nodiscard]] std::optional<LeftParticipant> left_participant() const override { return std::nullopt; }
};

/// A link to an agent that takes every command and never answers.
struct SilentLink final : control::AgentLink
{
    bool send(const control::Command&) override { return true; }
};

/// A peer of the hub with one output, whose samples the test hands in.
struct FedPeer
{
    control::Hub& hub;
    control::ConnectionId connection = 0;
    std::uint64_t sequence = 0;
    std::size_t outputs = 1;

    /// `virtual_time` false: an agent in real time (its hello says so); `extra`: more outputs
    /// after "value".
    FedPeer(control::Hub& h, const std::string& name, const std::string& incarnation, bool virtual_time = true,
            const std::vector<std::string>& extra = {}, SimDuration step = SimDuration::zero(),
            SimDuration sample_period = SimDuration::zero()) :
      hub(h)
    {
        double value = 0.0;
        control::Agent agent;
        agent.output("value", &value);
        for (const auto& output : extra)
        {
            agent.output(output, &value);
        }
        agent.complete_schema();
        outputs = 1 + extra.size();
        control::PeerHello hello{name, incarnation, agent.schema(), 4};
        hello.virtual_time = virtual_time;
        hello.step = step;
        hello.sample_period = sample_period;
        connection = hub.agent_connected(hello, std::make_shared<SilentLink>());
    }

    void sample(SimTime time, double value)
    {
        control::Snapshot s;
        s.time = time;
        s.sequence = ++sequence;
        s.values.assign(outputs, control::Value{value}); // every output has the value
        hub.agent_values(connection, std::move(s));
    }
};

struct Client
{
    std::unique_ptr<v1::ControlService::Stub> stub;

    explicit Client(const control_grpc::ControlServer& server) :
      stub(v1::ControlService::NewStub(
          grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials())))
    {
    }

    grpc::Status snapshot(const std::vector<std::string>& peers, v1::GetSnapshotReply& reply,
                          std::uint32_t settle_timeout_ms = 0) const
    {
        grpc::ClientContext context;
        context.set_deadline(std::chrono::system_clock::now() + 20s);
        v1::GetSnapshotRequest request;
        for (const auto& peer : peers)
        {
            request.add_peers(peer);
        }
        request.set_settle_timeout_ms(settle_timeout_ms);
        reply.Clear();
        return stub->GetSnapshot(&context, request, &reply);
    }
    grpc::Status peers(v1::ListPeersReply& reply) const
    {
        grpc::ClientContext context;
        context.set_deadline(std::chrono::system_clock::now() + 20s);
        reply.Clear();
        return stub->ListPeers(&context, v1::ListPeersRequest{}, &reply);
    }
};

PeerOptions coordinated(std::string name, const std::string& uri, SimDuration step)
{
    PeerOptions o;
    o.participant = std::move(name);
    o.registry_uri = uri;
    o.lifecycle = LifecycleMode::Coordinated;
    o.virtual_time = VirtualTimeOptions{step, std::nullopt, std::nullopt};
    return o;
}

} // namespace

TEST_CASE(control_server_snapshot_has_the_time_and_the_values_of_the_peers_asked_for)
{
    SetTime time;
    time.set(at(100ms), true);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time});
    FedPeer engine(server.hub(), "Engine", "e1");
    FedPeer body(server.hub(), "Body", "b1");
    FedPeer quiet(server.hub(), "Quiet", "q1");
    engine.sample(at(99ms), 1.5);
    body.sample(at(100ms), 2.5); // the step at the time itself
    const Client client(server);
    v1::GetSnapshotReply reply;

    // Without names: every peer of the hub, by name, with the time; all of one moment.
    CHECK(client.snapshot({}, reply).ok());
    CHECK(reply.time().available() && reply.time().paused() && reply.time().now_ns() == ns(100ms));
    CHECK(reply.consistent());
    CHECK_EQ(reply.values_size(), 3);
    CHECK(reply.values(0).peer() == "Body" && reply.values(0).incarnation() == "b1" && reply.values(0).has_snapshot());
    CHECK(reply.values(0).snapshot().time_ns() == ns(100ms) && reply.values(0).snapshot().values(0).d() == 2.5);
    CHECK(reply.values(1).peer() == "Engine" && reply.values(1).incarnation() == "e1");
    CHECK(reply.values(1).snapshot().time_ns() == ns(99ms) && reply.values(1).snapshot().sequence() == 1
          && reply.values(1).snapshot().values(0).d() == 1.5);
    // A peer without a sample yet: its incarnation, no snapshot.
    CHECK(reply.values(2).peer() == "Quiet" && reply.values(2).incarnation() == "q1" && !reply.values(2).has_snapshot());

    // With names: in the order given, each once; a name the hub does not know has neither.
    CHECK(client.snapshot({"Engine", "Nobody", "Engine", "Body"}, reply).ok());
    CHECK_EQ(reply.values_size(), 3);
    CHECK(reply.values(0).peer() == "Engine" && reply.values(0).has_snapshot());
    CHECK(reply.values(1).peer() == "Nobody" && reply.values(1).incarnation().empty() && !reply.values(1).has_snapshot());
    CHECK(reply.values(2).peer() == "Body" && reply.values(2).has_snapshot());
    CHECK(reply.consistent());

    // Not of one moment: a sample of a step after the time (the simulation went on meanwhile, or
    // the peer has another clock). The values are there all the same.
    engine.sample(at(101ms), 3.5);
    CHECK(client.snapshot({}, reply).ok());
    CHECK(!reply.consistent());
    CHECK(reply.time().paused() && reply.values(1).snapshot().time_ns() == ns(101ms));
    // The others alone are.
    CHECK(client.snapshot({"Body", "Quiet"}, reply).ok());
    CHECK(reply.consistent());
    // Nor while the time goes on, nor once the simulation is over.
    time.set(at(200ms), false);
    CHECK(client.snapshot({}, reply).ok());
    CHECK(!reply.consistent() && !reply.time().paused() && reply.time().now_ns() == ns(200ms));
    time.set(at(200ms), true, true);
    CHECK(client.snapshot({}, reply).ok());
    CHECK(!reply.consistent() && reply.time().ended());
    time.set(at(200ms), true);
    CHECK(client.snapshot({}, reply).ok());
    CHECK(reply.consistent());

    // The time cannot be read: the call fails (no values without their time).
    {
        const std::lock_guard lock(time.mutex);
        time.fails = true;
    }
    const auto failed = client.snapshot({}, reply);
    CHECK(failed.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
    CHECK(failed.error_message() == "the time cannot be read now");
}

TEST_CASE(control_server_snapshot_does_not_look_at_peers_in_real_time_and_lists_which_they_are)
{
    SetTime time;
    time.set(at(100ms), true);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time});
    FedPeer engine(server.hub(), "Engine", "e1", true, {"ecu.connected", "peer.steps", "j1939.can0.frames_sent", "ecu_mode"});
    FedPeer device(server.hub(), "Device", "d1", false);
    engine.sample(at(99ms), 1.0);
    device.sample(at(5000ms), 2.0); // its own clock: later than the simulation's time
    const Client client(server);
    v1::GetSnapshotReply reply;
    CHECK(client.snapshot({}, reply).ok());
    CHECK(reply.consistent());
    CHECK_EQ(reply.values_size(), 2);
    CHECK(reply.values(0).peer() == "Device" && reply.values(0).snapshot().time_ns() == ns(5000ms));
    CHECK(client.snapshot({"Device", "Engine"}, reply).ok()); // the same with the names given
    CHECK(reply.consistent());
    // A peer on the simulation's time with a later sample still makes it not consistent.
    engine.sample(at(101ms), 3.0);
    CHECK(client.snapshot({}, reply).ok());
    CHECK(!reply.consistent());

    // ListPeers says which peer runs on the simulation's time, and which variables vehicle-sil
    // gives (by their names).
    v1::ListPeersReply peers;
    CHECK(client.peers(peers).ok());
    CHECK_EQ(peers.peers_size(), 2);
    for (const auto& p : peers.peers())
    {
        CHECK(p.virtual_time() == (p.participant() == "Engine"));
    }
    const auto& engineInfo = peers.peers(0).participant() == "Engine" ? peers.peers(0) : peers.peers(1);
    CHECK_EQ(engineInfo.schema_size(), 5);
    std::string builtin;
    for (const auto& v : engineInfo.schema())
    {
        builtin += v.name() + "=" + (v.builtin() ? "1" : "0") + " ";
    }
    CHECK(builtin == "value=0 ecu.connected=1 peer.steps=1 j1939.can0.frames_sent=1 ecu_mode=0 ");
}

TEST_CASE(control_server_snapshot_reads_the_time_before_the_values)
{
    // Between the two reads the simulation may go on. Here it always does: reading the time lets
    // "a step" happen first (a new sample, and the time after it). Read in the right order, the
    // values hold every step before the time of the reply. Read the other way round, they would
    // be the old ones under the new time.
    SetTime time;
    // No monitor thread: only the calls read the time.
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time, .monitor_period = 0ms});
    FedPeer engine(server.hub(), "Engine", "e1");
    std::mutex step_mutex;
    std::int64_t step = 0;
    time.on_state = [&] {
        const std::lock_guard lock(step_mutex);
        ++step;
        engine.sample(at(1ms * step - 1ms), static_cast<double>(step)); // the step before the time
        time.set(at(1ms * step), true);
    };
    const Client client(server);
    for (int i = 0; i < 20; ++i)
    {
        v1::GetSnapshotReply reply;
        CHECK(client.snapshot({"Engine"}, reply).ok());
        CHECK(reply.time().now_ns() > 0);
        CHECK(reply.values(0).has_snapshot());
        CHECK_EQ(reply.values(0).snapshot().time_ns(), reply.time().now_ns() - ns(1ms));
        CHECK(reply.consistent());
    }
}

TEST_CASE(control_server_snapshot_without_a_time_control_and_its_bounds)
{
    // A server that does not control the time: the values, the time not available, never the mark.
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .max_peers_per_request = 3, .max_snapshot_bytes = 96});
    FedPeer engine(server.hub(), "Engine", "e1");
    FedPeer body(server.hub(), "Body", "b1");
    engine.sample(at(10ms), 1.0);
    const Client client(server);
    v1::GetSnapshotReply reply;
    CHECK(client.snapshot({}, reply).ok());
    CHECK(!reply.time().available() && !reply.consistent());
    CHECK_EQ(reply.values_size(), 2);
    CHECK(reply.values(1).peer() == "Engine" && reply.values(1).snapshot().values(0).d() == 1.0);

    // More names than a request may have.
    CHECK(client.snapshot({"Engine", "Body", "x"}, reply).ok());
    const auto many = client.snapshot({"Engine", "Body", "x", "y"}, reply);
    CHECK(many.error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    CHECK(many.error_message() == "at most 3 peers in one request");

    // A reply larger than a message may be: refused, with what to do. Fewer peers fit.
    const std::string long_name(80, 'n');
    const auto large = client.snapshot({"Engine", long_name}, reply);
    CHECK(large.error_code() == grpc::StatusCode::RESOURCE_EXHAUSTED);
    CHECK(large.error_message().find("the snapshot of 2 peers has ") == 0);
    CHECK(large.error_message().find(" bytes, more than the 96 a reply may have: name fewer peers in one request "
                                     "(GetSnapshotRequest.peers)")
          != std::string::npos);
    CHECK_EQ(reply.values_size(), 0);
    CHECK(client.snapshot({"Engine"}, reply).ok());

    CHECK(vehicle_sil::unit::throws<std::invalid_argument>(
        [] { control_grpc::ControlServer s({.listen = "127.0.0.1:0", .max_peers_per_request = 0}); }));
}

// The promise with a real simulation: clients ask again and again while the simulation runs free,
// is stopped and steps. Every reply's values hold every step before the reply's time; a reply with
// the mark has no value of a step after its time; and right after a stop, with nobody letting the
// simulation go on, the reply has the mark and the time of the stop.
TEST_CASE(control_server_snapshots_are_never_older_than_their_time_while_the_simulation_runs_and_stops)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Engine", "Body"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    control_silkit::HubTransport hub_link(server.hub(), controller.runtime());

    // Samples in every step: the last step before a time is known exactly.
    const SimDuration steps[] = {3ms, 1ms}; // Body, Engine: the order of a reply without names
    double speed = 0.0;
    double lamp = 0.0;
    PeerOptions engine_options = coordinated("Engine", registry.uri, steps[1]);
    engine_options.monitor = false;
    Peer engine(engine_options);
    engine.set_agent_options(control::AgentOptions{.sample_period = SimDuration::zero()});
    engine.output("engine.speed", &speed);
    engine.on_step([&](SimTime) { speed += 1.0; });
    PeerOptions body_options = coordinated("Body", registry.uri, steps[0]);
    body_options.monitor = false;
    Peer body(body_options);
    body.set_agent_options(control::AgentOptions{.sample_period = SimDuration::zero()});
    body.output("cabin.lamp", &lamp);
    auto engine_link = std::make_unique<control_silkit::AgentTransport>(engine.agent(), engine.runtime());
    auto body_link = std::make_unique<control_silkit::AgentTransport>(body.agent(), body.runtime());
    start_together(controller, {&engine, &body});
    CHECK(time->wait_paused(20s) == SimTime{});

    // What is wrong with a reply ("" if nothing).
    const auto wrong = [&](const v1::GetSnapshotReply& reply) -> std::string {
        if (!reply.time().available() || reply.values_size() != 2 || reply.values(0).peer() != "Body"
            || reply.values(1).peer() != "Engine")
        {
            return "not the time and the two peers";
        }
        const std::int64_t now = reply.time().now_ns();
        for (int i = 0; i < 2; ++i)
        {
            const auto& values = reply.values(i);
            const std::int64_t step = ns(steps[i]);
            const std::int64_t last_before = (now + step - 1) / step * step - step;
            if (now > 0 && (!values.has_snapshot() || values.snapshot().time_ns() < last_before))
            {
                return values.peer() + " at " + std::to_string(values.has_snapshot() ? values.snapshot().time_ns() : -1)
                       + " ns is older than the last step before " + std::to_string(now) + " ns";
            }
            if (reply.consistent() && values.has_snapshot() && values.snapshot().time_ns() > now)
            {
                return values.peer() + " at " + std::to_string(values.snapshot().time_ns()) + " ns is after " + std::to_string(now)
                       + " ns in a reply that says consistent";
            }
        }
        if (reply.consistent() && !reply.time().paused())
        {
            return "consistent while the time goes on";
        }
        return {};
    };

    std::atomic<bool> stop{false};
    std::atomic<std::uint64_t> moving{0};
    std::atomic<std::uint64_t> consistent{0};
    std::mutex failure_mutex;
    std::string failure;
    std::vector<std::thread> readers;
    for (int r = 0; r < 2; ++r)
    {
        readers.emplace_back([&] {
            const Client client(server);
            v1::GetSnapshotReply reply;
            while (!stop.load())
            {
                const auto status = client.snapshot({}, reply);
                const std::string what = status.ok() ? wrong(reply) : "GetSnapshot failed: " + status.error_message();
                if (!what.empty())
                {
                    const std::lock_guard lock(failure_mutex);
                    failure = what;
                    return;
                }
                moving.fetch_add(reply.time().paused() ? 0 : 1);
                consistent.fetch_add(reply.consistent() ? 1 : 0);
            }
        });
    }

    const Client client(server);
    const auto give_up = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(120s);
    constexpr std::uint64_t kMoving = 3000;
    int rounds = 0;
    for (; (rounds < 20 || moving.load() < kMoving) && std::chrono::steady_clock::now() < give_up; ++rounds)
    {
        if (rounds % 4 != 3)
        {
            time->resume();
            std::this_thread::sleep_for(std::chrono::milliseconds(2 + rounds % 5));
            time->pause(std::nullopt);
        }
        else
        {
            time->step(13ms);
        }
        const auto paused = time->wait_paused(30s);
        CHECK(paused.has_value());
        v1::GetSnapshotReply reply;
        CHECK(client.snapshot({}, reply).ok());
        CHECK(wrong(reply).empty());
        CHECK(reply.consistent());
        CHECK(reply.time().paused() && reply.time().now_ns() == paused->time_since_epoch().count());
    }
    stop.store(true);
    for (auto& reader : readers)
    {
        reader.join();
    }
    {
        const std::lock_guard lock(failure_mutex);
        if (!failure.empty())
        {
            throw vehicle_sil::unit::Failure(failure);
        }
    }
    CHECK(moving.load() >= kMoving);
    CHECK(consistent.load() > 0);
    CHECK_EQ(hub_link.stats().late_messages, std::uint64_t{0});
    // Their hellos said that they run on the simulation's time.
    v1::ListPeersReply peers;
    CHECK(client.peers(peers).ok());
    CHECK_EQ(peers.peers_size(), 2);
    for (const auto& p : peers.peers())
    {
        CHECK(p.virtual_time());
    }

    controller.stop("done");
    engine.stop();
    body.stop();
    engine_link.reset();
    body_link.reset();
}

TEST_CASE(control_server_snapshot_and_values_omit_stale_values_of_disconnected_peers)
{
    SetTime time;
    time.set(at(100ms), true);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time});
    FedPeer engine(server.hub(), "Engine", "e1");
    FedPeer body(server.hub(), "Body", "b1");
    engine.sample(at(90ms), 11.5);
    body.sample(at(90ms), 22.5);
    const Client client(server);

    const auto get_values = [&](const std::string& peer, v1::GetValuesReply& out) {
        grpc::ClientContext ctx;
        ctx.set_deadline(std::chrono::system_clock::now() + 20s);
        v1::GetValuesRequest req;
        req.set_peer(peer);
        out.Clear();
        return client.stub->GetValues(&ctx, req, &out);
    };

    // Before disconnect: both GetSnapshot and GetValues return live values.
    v1::GetSnapshotReply snap;
    CHECK(client.snapshot({}, snap).ok());
    CHECK(snap.consistent());
    CHECK_EQ(snap.values_size(), 2);
    CHECK(snap.values(0).peer() == "Body" && snap.values(0).has_snapshot());
    CHECK(snap.values(1).peer() == "Engine" && snap.values(1).has_snapshot());
    v1::GetValuesReply vals;
    CHECK(get_values("Engine", vals).ok() && vals.has_values());

    // After disconnect: GetSnapshot (all and named) and GetValues must NOT serve Engine's stale value.
    server.hub().agent_disconnected(engine.connection);
    CHECK(client.snapshot({}, snap).ok());
    CHECK(snap.consistent());
    CHECK_EQ(snap.values_size(), 2);
    CHECK(snap.values(0).peer() == "Body" && snap.values(0).has_snapshot() &&
          snap.values(0).snapshot().values(0).d() == 22.5);
    CHECK(snap.values(1).peer() == "Engine" && snap.values(1).incarnation() == "e1" && !snap.values(1).has_snapshot());

    CHECK(client.snapshot({"Engine"}, snap).ok());
    CHECK_EQ(snap.values_size(), 1);
    CHECK(snap.values(0).peer() == "Engine" && snap.values(0).incarnation() == "e1" && !snap.values(0).has_snapshot());

    CHECK(get_values("Engine", vals).ok() && !vals.has_values());

    // Reconnecting the same incarnation still omits stale pre-disconnect values until a fresh sample arrives.
    double v = 0.0;
    control::Agent agent;
    agent.output("value", &v);
    agent.complete_schema();
    engine.connection = server.hub().agent_connected(control::PeerHello{"Engine", "e1", agent.schema(), 4},
                                                     std::make_shared<SilentLink>());
    CHECK(client.snapshot({"Engine"}, snap).ok());
    CHECK(!snap.values(0).has_snapshot());
    CHECK(get_values("Engine", vals).ok() && !vals.has_values());

    // Once a new sample arrives on the reconnected session, live values resume.
    engine.sample(at(100ms), 33.5);
    CHECK(client.snapshot({"Engine"}, snap).ok());
    CHECK(snap.consistent());
    CHECK(snap.values(0).has_snapshot() && snap.values(0).snapshot().values(0).d() == 33.5);
    CHECK(get_values("Engine", vals).ok() && vals.has_values() && vals.snapshot().values(0).d() == 33.5);

    // Same-incarnation connection replacement WITHOUT a prior agent_disconnected() also hides stale
    // pre-replacement values from GetSnapshot and GetValues until a fresh sample arrives on the new link.
    const auto replaced_conn = engine.connection;
    engine.connection = server.hub().agent_connected(control::PeerHello{"Engine", "e1", agent.schema(), 4},
                                                     std::make_shared<SilentLink>());
    server.hub().agent_disconnected(replaced_conn);
    CHECK(client.snapshot({"Engine"}, snap).ok());
    CHECK(!snap.values(0).has_snapshot());
    CHECK(get_values("Engine", vals).ok() && !vals.has_values());
    engine.sample(at(100ms), 44.5);
    CHECK(client.snapshot({"Engine"}, snap).ok());
    CHECK(snap.values(0).has_snapshot() && snap.values(0).snapshot().values(0).d() == 44.5);
    CHECK(get_values("Engine", vals).ok() && vals.has_values() && vals.snapshot().values(0).d() == 44.5);
}

TEST_CASE(control_server_snapshot_liveness_step_and_settle)
{
    SetTime time;
    time.set(at(10ms), true, false, true, 5ms);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time, .max_waiting_calls = 1});
    FedPeer engine(server.hub(), "Engine", "e1", true, {}, 10ms, 10ms);
    FedPeer dash(server.hub(), "Dash", "d1", true, {}, 5ms, 10ms);
    FedPeer rt(server.hub(), "Device", "r1", false, {}, 5ms, 10ms);
    FedPeer gridless(server.hub(), "Gridless", "g1", true, {}, 0ms, 0ms);
    engine.sample(at(0ms), 1.0);
    dash.sample(at(0ms), 2.0);
    rt.sample(at(0ms), 3.0);
    const Client client(server);
    v1::GetSnapshotReply reply;

    // PeerInfo forwards step_ns & sample_period_ns; TimeState forwards time_step_ns.
    v1::ListPeersReply peers_reply;
    CHECK(client.peers(peers_reply).ok());
    CHECK_EQ(peers_reply.peers_size(), 4);
    for (const auto& p : peers_reply.peers())
    {
        if (p.participant() == "Dash")
        {
            CHECK_EQ(p.step_ns(), ns(5ms));
            CHECK_EQ(p.sample_period_ns(), ns(10ms));
        }
        else if (p.participant() == "Engine")
        {
            CHECK_EQ(p.step_ns(), ns(10ms));
            CHECK_EQ(p.sample_period_ns(), ns(10ms));
        }
    }

    // Non-blocking read at 10ms: consistent == true, settled == false (Engine & Dash both schedule at 10ms).
    CHECK(client.snapshot({"Engine", "Dash", "Device", "Gridless", "Nobody"}, reply, 0).ok());
    CHECK(reply.consistent());
    CHECK(!reply.settled());
    CHECK_EQ(reply.time().time_step_ns(), ns(5ms));
    CHECK(reply.values(0).connected() && reply.values(0).virtual_time());   // Engine
    CHECK(reply.values(2).connected() && !reply.values(2).virtual_time());  // Device (RT)
    CHECK(!reply.values(4).connected() && !reply.values(4).virtual_time()); // Nobody (unknown)

    // Pre-start hold (--start-paused: paused=true, running=false) settles immediately with 0 wait.
    time.set(at(0ms), true, false, false, 5ms);
    CHECK(client.snapshot({"Engine", "Dash"}, reply, 2000).ok());
    CHECK(reply.consistent() && reply.settled());

    // Unsampled step (5ms: Dash has step=5ms/sample_period=10ms -> skips 5ms; Engine off-grid) settles immediately.
    time.set(at(5ms), true, false, true, 5ms);
    CHECK(client.snapshot({"Engine", "Dash", "Device", "Gridless", "Nobody"}, reply, 2000).ok());
    CHECK(reply.consistent() && reply.settled());

    // Scheduled step (10ms): settle_timeout_ms > 0 waits event-driven until both Engine & Dash arrive.
    time.set(at(10ms), true, false, true, 5ms);
    std::thread feed([&] {
        std::this_thread::sleep_for(15ms);
        engine.sample(at(10ms), 10.0);
        std::this_thread::sleep_for(15ms);
        dash.sample(at(10ms), 20.0);
    });
    CHECK(client.snapshot({"Engine", "Dash", "Device", "Gridless", "Nobody"}, reply, 5000).ok());
    feed.join();
    CHECK(reply.consistent() && reply.settled());
    CHECK_EQ(reply.values(0).snapshot().time_ns(), ns(10ms));
    CHECK_EQ(reply.values(1).snapshot().time_ns(), ns(10ms));

    // Timeout returns DEADLINE_EXCEEDED when scheduled peer never delivers.
    time.set(at(20ms), true, false, true, 5ms);
    const auto timed_out = client.snapshot({"Engine"}, reply, 50);
    CHECK(timed_out.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED);

    // Mid-wait disconnect wakes GetSnapshot immediately and reports connected == false, settled == true.
    std::thread drop_dash([&] {
        std::this_thread::sleep_for(15ms);
        server.hub().agent_disconnected(dash.connection);
    });
    CHECK(client.snapshot({"Dash"}, reply, 5000).ok());
    drop_dash.join();
    CHECK(reply.consistent() && reply.settled());
    CHECK(!reply.values(0).connected() && !reply.values(0).has_snapshot());

    // Mid-wait unpause exits promptly with fresh state (paused == false, consistent == false, settled == false).
    std::thread unpauser([&] {
        std::this_thread::sleep_for(15ms);
        time.set(at(20ms), false, false, true, 5ms);
    });
    CHECK(client.snapshot({"Engine"}, reply, 5000).ok());
    unpauser.join();
    CHECK(!reply.time().paused() && !reply.consistent() && !reply.settled());

    // WaitingCall slot limit (max_waiting_calls == 1): hold the sole slot with a Watch.
    time.set(at(20ms), true, false, true, 5ms);
    grpc::ClientContext watch_ctx;
    v1::WatchRequest wreq;
    wreq.set_values(true);
    auto watch_reader = client.stub->Watch(&watch_ctx, wreq);
    v1::Update first;
    CHECK(watch_reader->Read(&first));

    // Fast paths consume 0 WaitingCall slots: non-blocking (0ms) and already-settled/off-grid reads succeed.
    CHECK(client.snapshot({"Engine"}, reply, 0).ok());
    CHECK(client.snapshot({"Device", "Gridless", "Nobody"}, reply, 500).ok());
    CHECK(reply.consistent() && reply.settled());
    // Slow path (unsettled Engine at 20ms with settle_timeout_ms > 0) hits max_waiting_calls -> RESOURCE_EXHAUSTED.
    const auto full = client.snapshot({"Engine"}, reply, 500);
    CHECK(full.error_code() == grpc::StatusCode::RESOURCE_EXHAUSTED);

    watch_ctx.TryCancel();
    static_cast<void>(watch_reader->Finish());
}

TEST_CASE(control_server_snapshot_settle_real_silkit)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Engine", "Dash"};
    controlOptions.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    control_silkit::HubTransport hub_link(server.hub(), controller.runtime());

    double engine_v = 0.0;
    double dash_v = 0.0;
    PeerOptions engine_opts = coordinated("Engine", registry.uri, 10ms);
    engine_opts.monitor = false;
    Peer engine(engine_opts);
    engine.set_agent_options(control::AgentOptions{.sample_period = 10ms});
    engine.output("v", &engine_v);
    engine.on_step([&](SimTime t) { engine_v = static_cast<double>(to_ns(t) / 1'000'000); });

    PeerOptions dash_opts = coordinated("Dash", registry.uri, 5ms);
    dash_opts.monitor = false;
    Peer dash(dash_opts);
    dash.set_agent_options(control::AgentOptions{.sample_period = 10ms});
    dash.output("v", &dash_v);
    dash.on_step([&](SimTime t) { dash_v = static_cast<double>(to_ns(t) / 1'000'000); });

    // Default AgentTransportOptions{} (step == 0) must auto-fill hello.step from ParticipantRuntime::virtual_time_step().
    auto engine_link = std::make_unique<control_silkit::AgentTransport>(engine.agent(), engine.runtime());
    auto dash_link = std::make_unique<control_silkit::AgentTransport>(dash.agent(), dash.runtime());
    start_together(controller, {&engine, &dash});
    CHECK(time->wait_paused(20s) == SimTime{});

    const Client client(server);
    v1::ListPeersReply peers;
    CHECK(client.peers(peers).ok());
    CHECK_EQ(peers.peers_size(), 2);
    for (const auto& p : peers.peers())
    {
        CHECK(p.virtual_time());
        CHECK_EQ(p.sample_period_ns(), ns(10ms));
        CHECK_EQ(p.step_ns(), p.participant() == "Engine" ? ns(10ms) : ns(5ms));
    }

    // Step 5ms at a time up to 40ms: at 5,15,25,35 neither schedules a sample (0 wait, previous 10ms sample);
    // at 0,10,20,30,40 both schedule a sample and settle deterministically to exact t == now.
    v1::GetSnapshotReply reply;
    CHECK(client.snapshot({}, reply, 5000).ok());
    CHECK(reply.consistent() && reply.settled());
    CHECK_EQ(reply.time().time_step_ns(), ns(5ms));
    CHECK_EQ(reply.values(0).snapshot().time_ns(), ns(0ms));
    CHECK_EQ(reply.values(1).snapshot().time_ns(), ns(0ms));

    for (int step_i = 1; step_i <= 8; ++step_i)
    {
        time->step(5ms);
        const auto paused = time->wait_paused(20s);
        CHECK(paused == at(5ms * step_i));
        CHECK(client.snapshot({}, reply, 5000).ok());
        CHECK(reply.consistent() && reply.settled());
        const SimTime expected_sample = at(10ms * (step_i / 2));
        for (const auto& pv : reply.values())
        {
            CHECK(pv.connected() && pv.virtual_time() && pv.has_snapshot());
            CHECK_EQ(pv.snapshot().time_ns(), to_ns(expected_sample));
            // Index 0 is built-in `ecu.connected` (bool); index 1 is application output `v` (double).
            CHECK_EQ(pv.snapshot().values_size(), 2);
            CHECK(pv.snapshot().values(0).b());
            CHECK_EQ(pv.snapshot().values(1).d(), static_cast<double>(to_ns(expected_sample) / 1'000'000));
        }
    }

    controller.stop("done");
    engine.stop();
    dash.stop();
    engine_link.reset();
    dash_link.reset();
}

TEST_CASE(control_server_snapshot_includes_final_values_after_simulation_end_and_wakes_drain)
{
    SetTime time;
    time.set(at(50ms), false, /*ended=*/false, /*running=*/true, 10ms);
    control_grpc::ServerOptions opts;
    opts.listen = "127.0.0.1:0";
    opts.time = &time;
    opts.security.credentials.push_back(
        control_grpc::Credential{"gui", "secret-token-for-drain-test", control_grpc::Role::Operator});
    control_grpc::ControlServer server(opts);

    FedPeer engine(server.hub(), "Engine", "e1");
    FedPeer body(server.hub(), "Body", "b1");
    FedPeer mid_drop(server.hub(), "MidDrop", "m1");
    engine.sample(at(50ms), 99.5);
    body.sample(at(50ms), 42.25);
    mid_drop.sample(at(10ms), 7.5);

    const auto authed_snapshot = [&](const std::vector<std::string>& peers, v1::GetSnapshotReply& out) {
        auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
        auto stub = v1::ControlService::NewStub(channel);
        grpc::ClientContext ctx;
        ctx.set_deadline(std::chrono::system_clock::now() + 20s);
        ctx.AddMetadata("authorization", "Bearer secret-token-for-drain-test");
        v1::GetSnapshotRequest req;
        for (const auto& p : peers)
        {
            req.add_peers(p);
        }
        out.Clear();
        return stub->GetSnapshot(&ctx, req, &out);
    };

    // MidDrop disconnects mid-run BEFORE mark_run_ending(); Engine and Body disconnect as the simulation stops.
    server.hub().agent_disconnected(mid_drop.connection);
    server.hub().mark_run_ending();
    server.hub().agent_disconnected(engine.connection);
    server.hub().agent_disconnected(body.connection);
    v1::GetSnapshotReply snap;
    CHECK(authed_snapshot({}, snap).ok());
    CHECK_EQ(snap.values_size(), 3);
    CHECK(!snap.values(0).connected() && !snap.values(0).has_snapshot());
    CHECK(!snap.values(1).connected() && !snap.values(1).has_snapshot());
    CHECK(!snap.values(2).connected() && !snap.values(2).has_snapshot());

    // Once the simulation is marked ended, GetSnapshot serves the final committed values of peers
    // connected at run end (connected=true) while keeping mid-run disconnected peers connected=false
    // with no snapshot, and wakes wait_for_final_snapshot() immediately.
    time.set(at(50ms), false, /*ended=*/true, /*running=*/false, 10ms);
    std::atomic<bool> drain_finished{false};
    const auto drain_start = std::chrono::steady_clock::now();
    std::thread drainer([&] {
        server.wait_for_final_snapshot(vehicle_sil::test::scaled_timeout(5000ms));
        drain_finished.store(true);
    });

    std::this_thread::sleep_for(20ms);
    CHECK(!drain_finished.load());
    CHECK(authed_snapshot({}, snap).ok());
    drainer.join();
    const auto drain_elapsed = std::chrono::steady_clock::now() - drain_start;
    CHECK(drain_elapsed < vehicle_sil::test::scaled_timeout(2000ms));
    CHECK(snap.time().ended());
    CHECK(!snap.consistent() && !snap.settled());
    CHECK_EQ(snap.values_size(), 3);
    CHECK(snap.values(0).peer() == "Body" && snap.values(0).connected() && snap.values(0).has_snapshot());
    CHECK_EQ(snap.values(0).snapshot().values(0).d(), 42.25);
    CHECK(snap.values(1).peer() == "Engine" && snap.values(1).connected() && snap.values(1).has_snapshot());
    CHECK_EQ(snap.values(1).snapshot().values(0).d(), 99.5);
    CHECK(snap.values(2).peer() == "MidDrop" && !snap.values(2).connected() && !snap.values(2).has_snapshot());

    CHECK(authed_snapshot({"Engine", "MidDrop"}, snap).ok());
    CHECK_EQ(snap.values_size(), 2);
    CHECK(snap.values(0).peer() == "Engine" && snap.values(0).connected() && snap.values(0).has_snapshot());
    CHECK_EQ(snap.values(0).snapshot().values(0).d(), 99.5);
    CHECK(snap.values(1).peer() == "MidDrop" && !snap.values(1).connected() && !snap.values(1).has_snapshot());
}

TEST_CASE(control_server_wait_for_final_snapshot_waits_for_all_peers_on_split_reads)
{
    SetTime time;
    time.set(at(50ms), false, /*ended=*/false, /*running=*/true, 10ms);
    control_grpc::ServerOptions opts;
    opts.listen = "127.0.0.1:0";
    opts.time = &time;
    opts.security.credentials.push_back(
        control_grpc::Credential{"gui", "secret-token-for-split-drain", control_grpc::Role::Operator});

    // Determine single-peer reply size first using an unrestricted probe, then cap max_snapshot_bytes
    // so 1 peer fits in a GetSnapshot reply while 2+ peers trigger RESOURCE_EXHAUSTED.
    std::size_t one_peer_bytes = 0;
    {
        control_grpc::ControlServer probe(opts);
        FedPeer p1(probe.hub(), "P1", "i1");
        p1.sample(at(50ms), 11.0);
        auto ch = grpc::CreateChannel("127.0.0.1:" + std::to_string(probe.port()), grpc::InsecureChannelCredentials());
        auto stub = v1::ControlService::NewStub(ch);
        grpc::ClientContext ctx;
        ctx.AddMetadata("authorization", "Bearer secret-token-for-split-drain");
        v1::GetSnapshotRequest req;
        req.add_peers("P1");
        v1::GetSnapshotReply rep;
        CHECK(stub->GetSnapshot(&ctx, req, &rep).ok());
        one_peer_bytes = rep.ByteSizeLong();
    }
    opts.max_snapshot_bytes = one_peer_bytes + 8;

    control_grpc::ControlServer server(opts);
    FedPeer p1(server.hub(), "P1", "i1");
    FedPeer p2(server.hub(), "P2", "i2");
    FedPeer p3(server.hub(), "P3", "i3");
    p1.sample(at(50ms), 11.0);
    p2.sample(at(50ms), 22.0);
    p3.sample(at(50ms), 33.0);
    server.hub().mark_run_ending();
    server.hub().agent_disconnected(p1.connection);
    server.hub().agent_disconnected(p2.connection);
    server.hub().agent_disconnected(p3.connection);

    time.set(at(50ms), false, /*ended=*/true, /*running=*/false, 10ms);
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);
    const auto authed_snapshot = [&](const std::vector<std::string>& peers, v1::GetSnapshotReply& out) {
        grpc::ClientContext ctx;
        ctx.set_deadline(std::chrono::system_clock::now() + 20s);
        ctx.AddMetadata("authorization", "Bearer secret-token-for-split-drain");
        v1::GetSnapshotRequest req;
        for (const auto& p : peers)
        {
            req.add_peers(p);
        }
        out.Clear();
        return stub->GetSnapshot(&ctx, req, &out);
    };

    std::atomic<bool> drain_finished{false};
    const auto drain_start = std::chrono::steady_clock::now();
    std::thread drainer([&] {
        server.wait_for_final_snapshot(vehicle_sil::test::scaled_timeout(5000ms));
        drain_finished.store(true);
    });

    v1::GetSnapshotReply snap;
    // Multi-peer read hits RESOURCE_EXHAUSTED and must NOT wake wait_for_final_snapshot().
    CHECK_EQ(authed_snapshot({"P1", "P2", "P3"}, snap).error_code(), grpc::StatusCode::RESOURCE_EXHAUSTED);
    std::this_thread::sleep_for(25ms);
    CHECK(!drain_finished.load());

    // First partial batch ["P1"] succeeds, but P2 and P3 are not served yet: drainer keeps waiting.
    CHECK(authed_snapshot({"P1"}, snap).ok());
    CHECK_EQ(snap.values_size(), 1);
    CHECK_EQ(snap.values(0).snapshot().values(0).d(), 11.0);
    std::this_thread::sleep_for(25ms);
    CHECK(!drain_finished.load());

    // Second split ["P2", "P3"] also hits RESOURCE_EXHAUSTED, then ["P2"] succeeds: drainer still waits for P3.
    CHECK_EQ(authed_snapshot({"P2", "P3"}, snap).error_code(), grpc::StatusCode::RESOURCE_EXHAUSTED);
    CHECK(authed_snapshot({"P2"}, snap).ok());
    CHECK_EQ(snap.values_size(), 1);
    CHECK_EQ(snap.values(0).snapshot().values(0).d(), 22.0);
    std::this_thread::sleep_for(25ms);
    CHECK(!drain_finished.load());

    // Final remaining peer ["P3"] completes coverage of all known peers and wakes drainer immediately.
    CHECK(authed_snapshot({"P3"}, snap).ok());
    CHECK_EQ(snap.values_size(), 1);
    CHECK_EQ(snap.values(0).snapshot().values(0).d(), 33.0);
    drainer.join();
    CHECK((std::chrono::steady_clock::now() - drain_start) < vehicle_sil::test::scaled_timeout(2000ms));
}

TEST_CASE(control_server_snapshot_reports_per_peer_settled_availability_and_time_holding_epoch)
{
    SetTime time;
    time.set(at(5ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
    {
        const std::lock_guard lock(time.mutex);
        time.view.holding = false;
        time.view.time_epoch = 7;
    }
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time});

    // Fast (5ms step, every step) + Slow (10ms step, 10ms sample_period) + Avail (5ms step, reports availability).
    FedPeer fast(server.hub(), "Fast", "f1", true, {}, 5ms, 5ms);
    FedPeer slow(server.hub(), "Slow", "s1", true, {}, 10ms, 10ms);

    double av_val = 0.0;
    control::Agent av_agent;
    av_agent.output("plain", &av_val);
    av_agent.output("tracked_a", &av_val, control::VariableOptions{.availability = control::Availability::Unknown});
    av_agent.output("tracked_b", &av_val, control::VariableOptions{.availability = control::Availability::Inactive});
    av_agent.complete_schema();
    control::PeerHello av_hello{"Avail", "a1", av_agent.schema(), 4};
    av_hello.virtual_time = true;
    av_hello.step = 5ms;
    av_hello.sample_period = 5ms;
    const auto av_conn = server.hub().agent_connected(av_hello, std::make_shared<SilentLink>());
    server.hub().agent_availability(
        av_conn, at(5ms), 1,
        {control::Availability::Active, control::Availability::Active, control::Availability::Inactive});

    // At t=5ms: Slow does NOT schedule a sample at 5ms (step=10ms) -> settled=true immediately.
    // Fast has sample at 0ms -> settled=false; Avail has sample at 5ms -> settled=true.
    fast.sample(at(0ms), 1.0);
    slow.sample(at(0ms), 2.0);
    {
        control::Snapshot s;
        s.time = at(5ms);
        s.sequence = 1;
        s.values = {control::Value{1.0}, control::Value{2.0}, control::Value{3.0}};
        server.hub().agent_values(av_conn, std::move(s));
    }

    const Client client(server);
    v1::GetSnapshotReply reply;
    CHECK(client.snapshot({"Avail", "Fast", "Slow"}, reply, 0).ok());
    CHECK(reply.consistent());
    CHECK(!reply.settled());
    CHECK(!reply.time().holding());
    CHECK_EQ(reply.time().time_epoch(), std::uint64_t{7});
    CHECK_EQ(reply.values_size(), 3);

    // Avail: settled=true, availability in schema order.
    CHECK(reply.values(0).peer() == "Avail");
    CHECK(reply.values(0).settled());
    CHECK_EQ(reply.values(0).availability_size(), 3);
    CHECK(reply.values(0).availability(0) == v1::AVAILABILITY_ACTIVE);
    CHECK(reply.values(0).availability(1) == v1::AVAILABILITY_ACTIVE);
    CHECK(reply.values(0).availability(2) == v1::AVAILABILITY_INACTIVE);

    // Fast: settled=false, non-reporting peer has empty availability.
    CHECK(reply.values(1).peer() == "Fast");
    CHECK(!reply.values(1).settled());
    CHECK_EQ(reply.values(1).availability_size(), 0);

    // Slow: not scheduled at 5ms -> settled=true, empty availability.
    CHECK(reply.values(2).peer() == "Slow");
    CHECK(reply.values(2).settled());
    CHECK_EQ(reply.values(2).availability_size(), 0);

    // Unsettled peer with settle_timeout_ms > 0 preserves DEADLINE_EXCEEDED contract.
    CHECK_EQ(client.snapshot({"Avail", "Fast", "Slow"}, reply, 30).error_code(), grpc::StatusCode::DEADLINE_EXCEEDED);

    // Once Fast publishes sample at 5ms: all peers settled, reply.settled == true.
    fast.sample(at(5ms), 1.5);
    CHECK(client.snapshot({"Avail", "Fast", "Slow"}, reply, 500).ok());
    CHECK(reply.consistent());
    CHECK(reply.settled());
    for (const auto& pv : reply.values())
    {
        CHECK(pv.settled());
    }

    // Pre-start hold (holding=true, paused=true, running=false): all peers settled immediately,
    // and TimeState.holding / time_epoch propagate cleanly.
    time.set(at(0ms), /*paused=*/true, /*ended=*/false, /*running=*/false, 5ms);
    {
        const std::lock_guard lock(time.mutex);
        time.view.holding = true;
        time.view.time_epoch = 9;
    }
    FedPeer fresh(server.hub(), "Fresh", "fr1", true, {}, 5ms, 5ms); // no sample yet
    CHECK(client.snapshot({"Fresh"}, reply, 0).ok());
    CHECK(reply.time().holding());
    CHECK_EQ(reply.time().time_epoch(), std::uint64_t{9});
    CHECK(reply.consistent());
    CHECK(reply.settled());
    CHECK(reply.values(0).settled());
}

TEST_CASE(control_server_snapshot_marks_future_unsampled_availability_on_concurrent_resume_inconsistent)
{
    SetTime time;
    time.set(at(10ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time, .monitor_period = 0ms});

    double val = 0.0;
    control::Agent dash_agent(control::AgentOptions{.sample_period = 10ms});
    dash_agent.output("mode", &val, control::VariableOptions{.availability = control::Availability::Unknown});
    dash_agent.complete_schema();

    control::PeerHello dash_hello{"Dash", "d1", dash_agent.schema(), 4};
    dash_hello.virtual_time = true;
    dash_hello.step = 5ms;
    dash_hello.sample_period = 10ms;
    const auto dash_conn = server.hub().agent_connected(dash_hello, std::make_shared<SilentLink>());

    control::PeerHello rt_hello{"Realtime", "r1", dash_agent.schema(), 4};
    rt_hello.virtual_time = false;
    const auto rt_conn = server.hub().agent_connected(rt_hello, std::make_shared<SilentLink>());

    server.hub().agent_availability(dash_conn, at(10ms), 1, {control::Availability::Active});
    server.hub().agent_values(dash_conn, control::Snapshot{at(10ms), 1, {control::Value{10.0}}});

    const Client client(server);
    v1::GetSnapshotReply reply;

    // Baseline paused at 10 ms: consistent and settled with Active availability.
    CHECK(client.snapshot({"Dash", "Realtime"}, reply, 0).ok());
    CHECK(reply.consistent());
    CHECK(reply.settled());
    CHECK(reply.values(0).settled());
    CHECK_EQ(reply.values(0).availability_size(), 1);
    CHECK(reply.values(0).availability(0) == v1::AVAILABILITY_ACTIVE);

    // Deterministic seam: GetSnapshot reads time = {paused: true, now: 10 ms}, then before
    // Hub::latest_of() runs, another client resumes and Dash updates availability at unsampled
    // step 15 ms (Snapshot stays at 10 ms). Future availability must force consistent == false.
    bool injected = false;
    time.after_state = [&] {
        if (!injected)
        {
            injected = true;
            time.set(at(15ms), /*paused=*/false, /*ended=*/false, /*running=*/true, 5ms);
            server.hub().agent_availability(dash_conn, at(15ms), 2, {control::Availability::Inactive});
        }
    };
    CHECK(client.snapshot({"Dash"}, reply, 0).ok());
    time.after_state = {};
    CHECK(injected);
    CHECK_EQ(reply.time().now_ns(), ns(10ms));
    CHECK(reply.time().paused());
    CHECK_EQ(reply.values_size(), 1);
    CHECK_EQ(reply.values(0).snapshot().time_ns(), ns(10ms));
    CHECK_EQ(reply.values(0).availability(0), v1::AVAILABILITY_INACTIVE);
    CHECK(!reply.consistent());
    CHECK(!reply.settled());
    CHECK(!reply.values(0).settled());

    // Once paused at 15 ms, the 15 ms availability and 10 ms unsampled snapshot are consistent & settled;
    // a real-time peer updating availability on its own clock (5000 ms) does not break consistency.
    time.set(at(15ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
    server.hub().agent_availability(rt_conn, at(5000ms), 1, {control::Availability::Inactive});
    CHECK(client.snapshot({"Dash", "Realtime"}, reply, 0).ok());
    CHECK(reply.consistent());
    CHECK(reply.settled());
    CHECK(reply.values(0).settled());
    CHECK(reply.values(1).settled());

    // Settling wait path (settle_timeout_ms > 0): if Slow is unsettled at 20 ms and Dash publishes
    // future unsampled availability at 25 ms between state() and latest_of(), GetSnapshot exits
    // immediately with consistent == false, settled == false instead of timing out or returning consistent.
    FedPeer slow(server.hub(), "Slow", "s1", true, {}, 10ms, 10ms);
    slow.sample(at(10ms), 1.0);
    server.hub().agent_values(dash_conn, control::Snapshot{at(20ms), 2, {control::Value{20.0}}});
    time.set(at(20ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
    int state_reads = 0;
    time.after_state = [&] {
        if (++state_reads == 2)
        {
            server.hub().agent_availability(dash_conn, at(25ms), 3, {control::Availability::Active});
        }
    };
    CHECK(client.snapshot({"Dash", "Slow"}, reply, 5000).ok());
    time.after_state = {};
    CHECK(!reply.consistent());
    CHECK(!reply.settled());
    CHECK(!reply.values(0).settled());
    CHECK(!reply.values(1).settled());
}

TEST_CASE(control_server_snapshot_settled_never_returns_stale_availability_on_split_step)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Boundary2k", "Boundary64k"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    control_silkit::HubTransport hub_link(server.hub(), controller.runtime());

    std::mutex order_mutex;
    control::Availability latest_avail_2k = control::Availability::Unknown;
    control::Availability latest_avail_64k = control::Availability::Unknown;
    std::vector<std::pair<SimTime, control::Availability>> avail_seen_2k;
    std::vector<std::pair<SimTime, control::Availability>> avail_seen_64k;
    // Peer prepends built-in `ecu.connected` at index 0; application `v0` is at index 1.
    server.hub().set_availability_tap([&](const std::string& participant, const std::string&,
                                          const std::shared_ptr<const control::AvailabilitySnapshot>& snap) {
        if (snap->states.size() <= 1)
        {
            return;
        }
        const std::lock_guard lock(order_mutex);
        if (participant == "Boundary2k")
        {
            latest_avail_2k = snap->states[1];
        }
        else if (participant == "Boundary64k")
        {
            latest_avail_64k = snap->states[1];
        }
    });
    server.hub().set_values_tap([&](const std::string& participant, const std::string&,
                                    const std::shared_ptr<const control::Snapshot>& sample) {
        const std::lock_guard lock(order_mutex);
        if (participant == "Boundary2k")
        {
            avail_seen_2k.emplace_back(sample->time, latest_avail_2k);
        }
        else if (participant == "Boundary64k")
        {
            avail_seen_64k.emplace_back(sample->time, latest_avail_64k);
        }
    });

    const auto configure_boundary_peer = [&](Peer& peer, std::vector<double>& vars) {
        peer.set_agent_options(control::AgentOptions{.sample_period = 10ms});
        for (std::size_t i = 0; i < vars.size(); ++i)
        {
            control::VariableOptions vopts;
            if (i == 0)
            {
                vopts.availability = control::Availability::Unknown;
            }
            peer.output("v" + std::to_string(i), &vars[i], vopts);
        }
        peer.on_step([&peer, &vars](SimTime t) {
            const double ms_val = static_cast<double>(to_ns(t) / 1'000'000);
            for (double& x : vars)
            {
                x = ms_val;
            }
            if (t == at(10ms))
            {
                peer.agent().set_availability("v0", control::Availability::Active);
            }
            else if (t == at(30ms))
            {
                peer.agent().set_availability("v0", control::Availability::Inactive);
            }
        });
    };

    // Boundary2k: 220 double outputs (+ `ecu.connected` bool) at 2048 B -> values occupy 2039 B
    // (remainder 9 B < 21 B availability header).
    // Boundary64k: 7274 double outputs (+ `ecu.connected` bool) at 65536 B -> values occupy 65525 B
    // (remainder 11 B < 21 B availability header).
    std::vector<double> vars_2k(220, 0.0);
    std::vector<double> vars_64k(7274, 0.0);
    PeerOptions opts_2k = coordinated("Boundary2k", registry.uri, 10ms);
    opts_2k.monitor = false;
    Peer boundary_2k(opts_2k);
    configure_boundary_peer(boundary_2k, vars_2k);

    PeerOptions opts_64k = coordinated("Boundary64k", registry.uri, 10ms);
    opts_64k.monitor = false;
    Peer boundary_64k(opts_64k);
    configure_boundary_peer(boundary_64k, vars_64k);

    auto link_2k = std::make_unique<control_silkit::AgentTransport>(
        boundary_2k.agent(), boundary_2k.runtime(),
        control_silkit::AgentTransportOptions{.max_message_bytes = control::wire::kMinMessageBytes});
    auto link_64k = std::make_unique<control_silkit::AgentTransport>(
        boundary_64k.agent(), boundary_64k.runtime(),
        control_silkit::AgentTransportOptions{.max_message_bytes = control::wire::kMaxMessageBytes});
    start_together(controller, {&boundary_2k, &boundary_64k});
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == SimTime{});

    const Client client(server);
    v1::GetSnapshotReply reply;
    const auto settle_ms =
        static_cast<std::uint32_t>(vehicle_sil::test::scaled_timeout(20000ms).count());

    CHECK(client.snapshot({"Boundary2k", "Boundary64k"}, reply, settle_ms).ok());
    CHECK(reply.consistent() && reply.settled());
    CHECK_EQ(reply.values_size(), 2);
    for (int idx = 0; idx < 2; ++idx)
    {
        const int expected_vars = idx == 0 ? static_cast<int>(vars_2k.size() + 1) : static_cast<int>(vars_64k.size() + 1);
        CHECK_EQ(reply.values(idx).snapshot().time_ns(), ns(0ms));
        CHECK_EQ(reply.values(idx).availability_size(), expected_vars);
        CHECK_EQ(reply.values(idx).availability(0), v1::AVAILABILITY_ACTIVE);
        CHECK_EQ(reply.values(idx).availability(1), v1::AVAILABILITY_UNKNOWN);
    }

    for (const auto& [expected_time, expected_avail] : std::vector<std::pair<SimTime, v1::Availability>>{
             {at(10ms), v1::AVAILABILITY_ACTIVE},
             {at(20ms), v1::AVAILABILITY_ACTIVE},
             {at(30ms), v1::AVAILABILITY_INACTIVE}})
    {
        time->step(10ms);
        CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == expected_time);
        CHECK(client.snapshot({"Boundary2k", "Boundary64k"}, reply, settle_ms).ok());
        CHECK(reply.consistent() && reply.settled());
        CHECK_EQ(reply.values_size(), 2);
        for (int idx = 0; idx < 2; ++idx)
        {
            const int expected_vars =
                idx == 0 ? static_cast<int>(vars_2k.size() + 1) : static_cast<int>(vars_64k.size() + 1);
            CHECK(reply.values(idx).settled());
            CHECK_EQ(reply.values(idx).snapshot().time_ns(), to_ns(expected_time));
            CHECK(reply.values(idx).snapshot().values(0).b());
            CHECK_EQ(reply.values(idx).snapshot().values(1).d(), static_cast<double>(to_ns(expected_time) / 1'000'000));
            CHECK_EQ(reply.values(idx).availability_size(), expected_vars);
            CHECK_EQ(reply.values(idx).availability(0), v1::AVAILABILITY_ACTIVE);
            CHECK_EQ(reply.values(idx).availability(1), expected_avail);
        }
    }

    controller.stop("done");
    boundary_2k.stop();
    boundary_64k.stop();
    link_2k.reset();
    link_64k.reset();
    server.hub().set_values_tap({});
    server.hub().set_availability_tap({});

    const std::lock_guard lock(order_mutex);
    for (const auto* seen : {&avail_seen_2k, &avail_seen_64k})
    {
        CHECK_EQ(seen->size(), std::size_t{4});
        CHECK((*seen)[0] == std::pair(at(0ms), control::Availability::Unknown));
        CHECK((*seen)[1] == std::pair(at(10ms), control::Availability::Active));
        CHECK((*seen)[2] == std::pair(at(20ms), control::Availability::Active));
        CHECK((*seen)[3] == std::pair(at(30ms), control::Availability::Inactive));
    }
}

TEST_CASE(control_server_snapshot_distinguishes_mid_run_disconnect_from_normal_end_real_silkit)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Body", "SlowEcu"};
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    control_silkit::HubTransport hub_link(server.hub(), controller.runtime());
    struct ClearBeforeStop
    {
        SimulationController& c;
        ~ClearBeforeStop() { c.set_before_stop({}); }
    } const clear_before_stop{controller};
    controller.set_before_stop([&] { server.hub().mark_run_ending(); });

    double body_rpm = 0.0;
    PeerOptions body_opts = coordinated("Body", registry.uri, 10ms);
    body_opts.monitor = false;
    Peer body(body_opts);
    body.set_agent_options(control::AgentOptions{.sample_period = 10ms});
    body.output("rpm", &body_rpm);
    body.on_step([&](SimTime t) { body_rpm = 1000.0 + static_cast<double>(to_ns(t) / 1'000'000) * 50.0; });

    double slow_rpm = 500.0;
    PeerOptions slow_opts = coordinated("SlowEcu", registry.uri, 10ms);
    slow_opts.monitor = false;
    Peer slow(slow_opts);
    slow.set_agent_options(control::AgentOptions{.sample_period = 10000ms});
    slow.output("rpm", &slow_rpm);
    slow.on_step([&](SimTime) {});

    double mid_rpm = 1000.0;
    PeerOptions mid_opts;
    mid_opts.participant = "MidDrop";
    mid_opts.registry_uri = registry.uri;
    mid_opts.lifecycle = LifecycleMode::Autonomous;
    mid_opts.virtual_time = std::nullopt;
    mid_opts.monitor = false;
    Peer mid(mid_opts);
    mid.set_agent_options(control::AgentOptions{.sample_period = 10ms});
    mid.output("rpm", &mid_rpm);
    mid.on_step([&](SimTime) { mid_rpm = 1000.0; });

    auto body_link = std::make_unique<control_silkit::AgentTransport>(body.agent(), body.runtime());
    auto slow_link = std::make_unique<control_silkit::AgentTransport>(slow.agent(), slow.runtime());
    auto mid_link = std::make_unique<control_silkit::AgentTransport>(mid.agent(), mid.runtime());

    mid.start(vehicle_sil::test::scaled_timeout(20s));
    start_together(controller, {&body, &slow});
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == SimTime{});

    // Wait for all three peers to connect and publish their initial sample at t=0ms.
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"Body", "MidDrop", "SlowEcu"});
            return vals.size() == 3 && vals[0].connected && vals[0].snapshot != nullptr
                   && vals[1].connected && vals[1].snapshot != nullptr
                   && vals[2].connected && vals[2].snapshot != nullptr;
        },
        vehicle_sil::test::scaled_timeout(10s)));

    // Step to 10ms, then MidDrop disconnects mid-run while Body and SlowEcu keep running.
    time->step(10ms);
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == at(10ms));
    mid.stop("mid-run exit");
    mid_link.reset();
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"MidDrop"});
            return vals.size() == 1 && !vals[0].connected;
        },
        vehicle_sil::test::scaled_timeout(10s)));

    // Advance to 20ms, then stop normally and let Body and SlowEcu disconnect cleanly.
    time->step(10ms);
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == at(20ms));
    const Client client(server);
    v1::GetSnapshotReply pre_end;
    CHECK(client.snapshot({"Body", "MidDrop", "SlowEcu"}, pre_end, 5000).ok());
    CHECK(pre_end.consistent() && pre_end.settled());

    controller.stop("done");
    body.stop("done");
    slow.stop("done");
    body_link.reset();
    slow_link.reset();
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"Body", "SlowEcu"});
            return time->state().ended && vals.size() == 2 && !vals[0].connected && !vals[1].connected;
        },
        vehicle_sil::test::scaled_timeout(10s)));

    v1::GetSnapshotReply reply;
    CHECK(client.snapshot({"Body", "MidDrop", "SlowEcu"}, reply).ok());
    CHECK(reply.time().ended());
    CHECK_EQ(reply.values_size(), 3);
    // Body: connected at run end -> connected=true with final 20ms sample (2000 rpm).
    CHECK(reply.values(0).peer() == "Body" && reply.values(0).connected() && reply.values(0).has_snapshot());
    CHECK_EQ(reply.values(0).snapshot().time_ns(), ns(20ms));
    CHECK_EQ(reply.values(0).snapshot().values(1).d(), 2000.0);
    // MidDrop: disconnected mid-run -> connected=false, no stale sample.
    CHECK(reply.values(1).peer() == "MidDrop" && !reply.values(1).connected() && !reply.values(1).has_snapshot());
    // SlowEcu: connected at run end with old 0ms sample -> connected=true with 0ms sample (500 rpm).
    CHECK(reply.values(2).peer() == "SlowEcu" && reply.values(2).connected() && reply.values(2).has_snapshot());
    CHECK_EQ(reply.values(2).snapshot().time_ns(), ns(0ms));
    CHECK_EQ(reply.values(2).snapshot().values(1).d(), 500.0);
}

TEST_CASE(control_server_snapshot_stop_at_fires_before_stop_hook_before_ecu_disconnect)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Body"};
    controlOptions.stop_at = 30ms;
    controlOptions.time_control = TimeControlOptions{.step = 10ms, .start_paused = false};
    SimulationController controller(controlOptions);
    const auto time = control_grpc::time_control_of(controller);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = time.get()});
    control_silkit::HubTransport hub_link(server.hub(), controller.runtime());
    struct ClearBeforeStop
    {
        SimulationController& c;
        ~ClearBeforeStop() { c.set_before_stop({}); }
    } const clear_before_stop{controller};
    controller.set_before_stop([&] { server.hub().mark_run_ending(); });

    double body_rpm = 0.0;
    PeerOptions body_opts = coordinated("Body", registry.uri, 10ms);
    body_opts.monitor = false;
    Peer body(body_opts);
    body.set_agent_options(control::AgentOptions{.sample_period = 10ms});
    body.output("rpm", &body_rpm);
    body.on_step([&](SimTime t) { body_rpm = 1000.0 + static_cast<double>(to_ns(t) / 1'000'000) * 10.0; });

    auto body_link = std::make_unique<control_silkit::AgentTransport>(body.agent(), body.runtime());
    start_together(controller, {&body});

    CHECK(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)).has_value());
    body.stop("done");
    body_link.reset();
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"Body"});
            return time->state().ended && vals.size() == 1 && !vals[0].connected;
        },
        vehicle_sil::test::scaled_timeout(10s)));

    const Client client(server);
    v1::GetSnapshotReply reply;
    CHECK(client.snapshot({"Body"}, reply).ok());
    CHECK(reply.time().ended());
    CHECK_EQ(reply.values_size(), 1);
    CHECK(reply.values(0).peer() == "Body" && reply.values(0).connected() && reply.values(0).has_snapshot());
    CHECK(reply.values(0).snapshot().time_ns() >= ns(20ms));
}
