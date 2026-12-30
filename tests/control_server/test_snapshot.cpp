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

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <stop_token>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;

std::uint32_t scaled_settle_ms(std::chrono::milliseconds base)
{
    const auto scaled = vehicle_sil::test::scaled_timeout(base).count();
    return static_cast<std::uint32_t>(
        std::clamp<std::chrono::milliseconds::rep>(scaled, 0, std::numeric_limits<std::uint32_t>::max()));
}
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
                          std::uint32_t settle_timeout_ms = 0, bool stable_stop = false,
                          std::string* refusal_reason = nullptr) const
    {
        grpc::ClientContext context;
        context.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(20s));
        v1::GetSnapshotRequest request;
        for (const auto& peer : peers)
        {
            request.add_peers(peer);
        }
        request.set_settle_timeout_ms(settle_timeout_ms);
        request.set_stable_stop(stable_stop);
        reply.Clear();
        const auto status = stub->GetSnapshot(&context, request, &reply);
        if (refusal_reason != nullptr)
        {
            refusal_reason->clear();
            const auto& trailing = context.GetServerTrailingMetadata();
            if (const auto it = trailing.find(control_grpc::kRefusalReasonKey); it != trailing.end())
            {
                refusal_reason->assign(it->second.data(), it->second.size());
            }
        }
        return status;
    }
    grpc::Status peers(v1::ListPeersReply& reply) const
    {
        grpc::ClientContext context;
        context.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(20s));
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
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == SimTime{});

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

    std::atomic<bool> failed{false};
    std::atomic<std::int64_t> final_paused_ns{0};
    std::atomic<std::uint64_t> moving{0};
    std::atomic<std::uint64_t> consistent{0};
    std::atomic<std::size_t> final_consistent{0};
    std::mutex failure_mutex;
    std::string failure;
    const auto record_failure = [&](std::string what) {
        {
            const std::lock_guard lock(failure_mutex);
            if (failure.empty())
            {
                failure = std::move(what);
            }
        }
        failed.store(true);
    };
    // Stopped and joined by its destructor too, so a failed CHECK below never terminates.
    std::vector<std::jthread> readers;
    readers.reserve(2);
    for (int r = 0; r < 2; ++r)
    {
        readers.emplace_back([&](const std::stop_token& stop) {
            try
            {
                const Client client(server);
                v1::GetSnapshotReply reply;
                for (;;)
                {
                    // Read stop before GetSnapshot so that after the main thread holds the final
                    // pause and requests stop, every live reader completes one full GetSnapshot
                    // while the simulation stands still before exiting.
                    const bool final_look = stop.stop_requested();
                    const auto status = client.snapshot({}, reply);
                    const std::string what = status.ok() ? wrong(reply) : "GetSnapshot failed: " + status.error_message();
                    if (!what.empty())
                    {
                        record_failure(what);
                        return;
                    }
                    moving.fetch_add(reply.time().paused() ? 0 : 1);
                    consistent.fetch_add(reply.consistent() ? 1 : 0);
                    if (final_look)
                    {
                        const std::int64_t expected_ns = final_paused_ns.load();
                        if (!reply.time().paused() || !reply.consistent() || reply.time().now_ns() != expected_ns)
                        {
                            record_failure("final GetSnapshot expected paused consistent reply at "
                                           + std::to_string(expected_ns) + " ns, got paused="
                                           + std::string(reply.time().paused() ? "true" : "false")
                                           + " consistent=" + std::string(reply.consistent() ? "true" : "false")
                                           + " now_ns=" + std::to_string(reply.time().now_ns()));
                        }
                        else
                        {
                            final_consistent.fetch_add(1);
                        }
                        break;
                    }
                }
            }
            catch (const std::exception& e)
            {
                record_failure(std::string("reader thread threw: ") + e.what());
            }
            catch (...)
            {
                record_failure("reader thread threw unknown exception");
            }
        });
    }

    const Client client(server);
    const auto give_up = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(120s);
    constexpr std::uint64_t kMoving = 3000;
    int rounds = 0;
    for (; (rounds < 20 || moving.load() < kMoving) && !failed.load() && std::chrono::steady_clock::now() < give_up;
         ++rounds)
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
        const auto paused = time->wait_paused(vehicle_sil::test::scaled_timeout(30s));
        CHECK(paused.has_value());
        final_paused_ns.store(paused->time_since_epoch().count());
        v1::GetSnapshotReply reply;
        CHECK(client.snapshot({}, reply).ok());
        CHECK(wrong(reply).empty());
        CHECK(reply.consistent());
        CHECK(reply.time().paused() && reply.time().now_ns() == paused->time_since_epoch().count());
    }
    // Keep the final pause held while readers complete their final_look and join.
    for (auto& reader : readers)
    {
        reader.request_stop();
    }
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
    CHECK_EQ(final_consistent.load(), readers.size());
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
    const std::uint32_t settle_limit_ms = scaled_settle_ms(5000ms);
    time.set(at(10ms), true, false, true, 5ms);
    std::jthread feed([&] {
        std::this_thread::sleep_for(15ms);
        engine.sample(at(10ms), 10.0);
        std::this_thread::sleep_for(15ms);
        dash.sample(at(10ms), 20.0);
    });
    CHECK(client.snapshot({"Engine", "Dash", "Device", "Gridless", "Nobody"}, reply, settle_limit_ms).ok());
    feed.join();
    CHECK(reply.consistent() && reply.settled());
    CHECK_EQ(reply.values(0).snapshot().time_ns(), ns(10ms));
    CHECK_EQ(reply.values(1).snapshot().time_ns(), ns(10ms));

    // Timeout returns DEADLINE_EXCEEDED when scheduled peer never delivers.
    time.set(at(20ms), true, false, true, 5ms);
    const auto timed_out = client.snapshot({"Engine"}, reply, 50);
    CHECK(timed_out.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED);

    // Mid-wait disconnect wakes GetSnapshot immediately and reports connected == false, settled == true.
    std::jthread drop_dash([&] {
        std::this_thread::sleep_for(15ms);
        server.hub().agent_disconnected(dash.connection);
    });
    CHECK(client.snapshot({"Dash"}, reply, settle_limit_ms).ok());
    drop_dash.join();
    CHECK(reply.consistent() && reply.settled());
    CHECK(!reply.values(0).connected() && !reply.values(0).has_snapshot());

    // Mid-wait unpause exits promptly with fresh state (paused == false, consistent == false, settled == false).
    std::jthread unpauser([&] {
        std::this_thread::sleep_for(15ms);
        time.set(at(20ms), false, false, true, 5ms);
    });
    CHECK(client.snapshot({"Engine"}, reply, settle_limit_ms).ok());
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
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == SimTime{});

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
    const std::uint32_t settle_limit_ms = scaled_settle_ms(5000ms);
    CHECK(client.snapshot({}, reply, settle_limit_ms).ok());
    CHECK(reply.consistent() && reply.settled());
    CHECK_EQ(reply.time().time_step_ns(), ns(5ms));
    CHECK_EQ(reply.values(0).snapshot().time_ns(), ns(0ms));
    CHECK_EQ(reply.values(1).snapshot().time_ns(), ns(0ms));

    for (int step_i = 1; step_i <= 8; ++step_i)
    {
        time->step(5ms);
        const auto paused = time->wait_paused(vehicle_sil::test::scaled_timeout(20s));
        CHECK(paused == at(5ms * step_i));
        CHECK(client.snapshot({}, reply, settle_limit_ms).ok());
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
        ctx.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(20s));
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
    std::jthread drainer([&](const std::stop_token& stop) {
        server.wait_for_final_snapshot(vehicle_sil::test::scaled_timeout(5000ms),
                                       [&stop] { return stop.stop_requested(); });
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
        ctx.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(20s));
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
    std::jthread drainer([&](const std::stop_token& stop) {
        server.wait_for_final_snapshot(vehicle_sil::test::scaled_timeout(5000ms),
                                       [&stop] { return stop.stop_requested(); });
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

TEST_CASE(control_server_snapshot_ended_ignores_post_ending_reconnects_and_late_peers)
{
    SetTime time;
    time.set(at(20ms), false, /*ended=*/false, /*running=*/true, 10ms);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time, .monitor_period = 0ms});

    double val = 0.0;
    control::Agent schema_agent;
    schema_agent.output("rpm", &val, control::VariableOptions{.availability = control::Availability::Unknown});
    schema_agent.complete_schema();
    const auto schema = schema_agent.schema();

    const auto connect_peer = [&](const std::string& name, const std::string& inc) {
        control::PeerHello hello{name, inc, schema, 4};
        hello.virtual_time = true;
        hello.step = 10ms;
        hello.sample_period = 10ms;
        return server.hub().agent_connected(std::move(hello), std::make_shared<SilentLink>());
    };

    const auto body_c1 = connect_peer("Body", "b1");
    const auto mid_c1 = connect_peer("MidDrop", "m1");
    server.hub().agent_availability(body_c1, at(20ms), 1, {control::Availability::Active});
    server.hub().agent_values(body_c1, control::Snapshot{at(20ms), 1, {control::Value{2000.0}}});
    server.hub().agent_availability(mid_c1, at(10ms), 1, {control::Availability::Active});
    server.hub().agent_values(mid_c1, control::Snapshot{at(10ms), 1, {control::Value{1000.0}}});

    // MidDrop disconnects mid-run BEFORE mark_run_ending(); Body disconnects cleanly after.
    server.hub().agent_disconnected(mid_c1);
    server.hub().mark_run_ending();
    server.hub().agent_ended(body_c1, "normal exit");
    time.set(at(20ms), false, /*ended=*/true, /*running=*/false, 10ms);

    const Client client(server);
    const auto check_ended_contract = [&] {
        v1::GetSnapshotReply all;
        CHECK(client.snapshot({}, all).ok());
        CHECK(all.time().ended());
        CHECK_EQ(all.values_size(), 2);
        CHECK(all.values(0).peer() == "Body");
        CHECK(all.values(0).incarnation() == "b1");
        CHECK(all.values(0).connected());
        CHECK(all.values(0).has_snapshot());
        CHECK_EQ(all.values(0).snapshot().time_ns(), ns(20ms));
        CHECK_EQ(all.values(0).snapshot().values(0).d(), 2000.0);
        CHECK_EQ(all.values(0).availability_size(), 1);
        CHECK_EQ(all.values(0).availability(0), v1::AVAILABILITY_ACTIVE);

        CHECK(all.values(1).peer() == "MidDrop");
        CHECK(all.values(1).incarnation() == "m1");
        CHECK(!all.values(1).connected());
        CHECK(!all.values(1).has_snapshot());
        CHECK_EQ(all.values(1).availability_size(), 0);

        v1::GetSnapshotReply named;
        CHECK(client.snapshot({"MidDrop", "Body"}, named).ok());
        CHECK_EQ(named.values_size(), 2);
        CHECK(named.values(0).peer() == "MidDrop" && named.values(0).incarnation() == "m1"
              && !named.values(0).connected() && !named.values(0).has_snapshot()
              && named.values(0).availability_size() == 0);
        CHECK(named.values(1).peer() == "Body" && named.values(1).incarnation() == "b1"
              && named.values(1).connected() && named.values(1).has_snapshot()
              && named.values(1).snapshot().time_ns() == ns(20ms)
              && named.values(1).snapshot().values(0).d() == 2000.0
              && named.values(1).availability_size() == 1
              && named.values(1).availability(0) == v1::AVAILABILITY_ACTIVE);
    };

    check_ended_contract();

    // Post-ending reconnect of MidDrop (same incarnation): while connected (no sample & with sample) and after disconnect.
    const auto mid_c2 = connect_peer("MidDrop", "m1");
    check_ended_contract();
    server.hub().agent_availability(mid_c2, at(30ms), 2, {control::Availability::Active});
    server.hub().agent_values(mid_c2, control::Snapshot{at(30ms), 2, {control::Value{3333.0}}});
    check_ended_contract();
    server.hub().agent_disconnected(mid_c2);
    check_ended_contract();

    // Post-ending reconnect of MidDrop (new incarnation): while connected and after disconnect.
    const auto mid_c3 = connect_peer("MidDrop", "m2");
    check_ended_contract();
    server.hub().agent_availability(mid_c3, at(40ms), 1, {control::Availability::Active});
    server.hub().agent_values(mid_c3, control::Snapshot{at(40ms), 1, {control::Value{4444.0}}});
    check_ended_contract();
    server.hub().agent_disconnected(mid_c3);
    check_ended_contract();

    // Post-ending delayed/restarted Hello for cleanly ended Body (same and new incarnation).
    const auto body_c2 = connect_peer("Body", "b2");
    check_ended_contract();
    server.hub().agent_availability(body_c2, at(50ms), 1, {control::Availability::Inactive});
    server.hub().agent_values(body_c2, control::Snapshot{at(50ms), 1, {control::Value{9999.0}}});
    check_ended_contract();
    server.hub().agent_ended(body_c2, "post-end fault", /*clean=*/false);
    check_ended_contract();

    // Brand-new LatePeer connecting after mark_run_ending(): excluded from GetSnapshot({}) and disconnected when named.
    const auto late_c1 = connect_peer("LatePeer", "l1");
    server.hub().agent_availability(late_c1, at(60ms), 1, {control::Availability::Active});
    server.hub().agent_values(late_c1, control::Snapshot{at(60ms), 1, {control::Value{7777.0}}});
    check_ended_contract();
    {
        v1::GetSnapshotReply late_reply;
        CHECK(client.snapshot({"LatePeer"}, late_reply).ok());
        CHECK_EQ(late_reply.values_size(), 1);
        CHECK(late_reply.values(0).peer() == "LatePeer");
        CHECK(late_reply.values(0).incarnation().empty());
        CHECK(!late_reply.values(0).connected());
        CHECK(!late_reply.values(0).has_snapshot());
        CHECK_EQ(late_reply.values(0).availability_size(), 0);
    }
    server.hub().agent_disconnected(late_c1);
    check_ended_contract();
}

TEST_CASE(control_server_snapshot_real_silkit_blocks_post_ending_reconnect_and_restart)
{
    InProcessRegistry registry;
    SimulationControllerOptions controlOptions;
    controlOptions.registry_uri = registry.uri;
    controlOptions.required_participants = {"Anchor"};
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

    double anchor_rpm = 0.0;
    PeerOptions anchor_opts = coordinated("Anchor", registry.uri, 10ms);
    anchor_opts.monitor = false;
    auto anchor = std::make_unique<Peer>(anchor_opts);
    anchor->set_agent_options(control::AgentOptions{.sample_period = 10ms});
    anchor->output("rpm", &anchor_rpm);
    anchor->on_step([&](SimTime t) { anchor_rpm = static_cast<double>(to_ns(t) / 1'000'000); });

    double body_rpm = 2000.0;
    PeerOptions body_opts;
    body_opts.participant = "Body";
    body_opts.registry_uri = registry.uri;
    body_opts.lifecycle = LifecycleMode::Autonomous;
    body_opts.virtual_time = std::nullopt;
    body_opts.max_idle = 1ms;
    body_opts.name_in_use_wait = 30s;
    body_opts.monitor = false;
    auto body = std::make_unique<Peer>(body_opts);
    body->set_agent_options(control::AgentOptions{.sample_period = 10ms});
    body->output("rpm", &body_rpm, control::VariableOptions{.availability = control::Availability::Unknown});
    body->on_step([&](SimTime) {
        body_rpm = 2000.0;
        body->set_availability("rpm", control::Availability::Active);
    });

    double mid_rpm = 1000.0;
    PeerOptions mid_opts;
    mid_opts.participant = "MidDrop";
    mid_opts.registry_uri = registry.uri;
    mid_opts.lifecycle = LifecycleMode::Autonomous;
    mid_opts.virtual_time = std::nullopt;
    mid_opts.max_idle = 1ms;
    mid_opts.name_in_use_wait = 30s;
    mid_opts.monitor = false;
    auto mid = std::make_unique<Peer>(mid_opts);
    mid->set_agent_options(control::AgentOptions{.sample_period = 10ms});
    mid->output("rpm", &mid_rpm);
    mid->on_step([&](SimTime) { mid_rpm = 1000.0; });

    auto anchor_link = std::make_unique<control_silkit::AgentTransport>(anchor->agent(), anchor->runtime());
    auto body_link = std::make_unique<control_silkit::AgentTransport>(body->agent(), body->runtime());
    auto mid_link = std::make_unique<control_silkit::AgentTransport>(mid->agent(), mid->runtime());

    body->start(vehicle_sil::test::scaled_timeout(20s));
    mid->start(vehicle_sil::test::scaled_timeout(20s));
    start_together(controller, {anchor.get()});
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == SimTime{});

    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"Body", "MidDrop"});
            return vals.size() == 2 && vals[0].connected && vals[0].snapshot != nullptr
                   && vals[0].availability.size() == 2 && vals[0].availability[1] == control::Availability::Active
                   && vals[1].connected && vals[1].snapshot != nullptr;
        },
        vehicle_sil::test::scaled_timeout(10s)));

    // Step to 10ms, then MidDrop disconnects mid-run and leaves the SIL Kit registry.
    time->step(10ms);
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == at(10ms));
    mid->stop("mid-run exit");
    mid_link.reset();
    mid.reset();
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"MidDrop"});
            return vals.size() == 1 && !vals[0].connected;
        },
        vehicle_sil::test::scaled_timeout(10s)));

    // Advance to 20ms, stop normally, and let Anchor & Body disconnect cleanly while HubTransport stays alive.
    time->step(10ms);
    CHECK(time->wait_paused(vehicle_sil::test::scaled_timeout(20s)) == at(20ms));
    controller.stop("done");
    anchor->stop("done");
    body->stop("done");
    anchor_link.reset();
    body_link.reset();
    anchor.reset();
    body.reset();
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"Anchor", "Body"});
            return time->state().ended && vals.size() == 2 && !vals[0].connected && !vals[1].connected;
        },
        vehicle_sil::test::scaled_timeout(10s)));

    const Client client(server);
    v1::GetSnapshotReply baseline;
    CHECK(client.snapshot({"Body", "MidDrop"}, baseline).ok());
    CHECK(baseline.time().ended());
    CHECK_EQ(baseline.values_size(), 2);
    CHECK(baseline.values(0).peer() == "Body" && baseline.values(0).connected() && baseline.values(0).has_snapshot());
    const std::string body_incarnation = baseline.values(0).incarnation();
    const std::int64_t body_final_time_ns = baseline.values(0).snapshot().time_ns();
    CHECK(!body_incarnation.empty());
    CHECK_EQ(baseline.values(0).snapshot().values(1).d(), 2000.0);
    CHECK_EQ(baseline.values(0).availability_size(), 2);
    CHECK_EQ(baseline.values(0).availability(1), v1::AVAILABILITY_ACTIVE);
    CHECK(baseline.values(1).peer() == "MidDrop" && !baseline.values(1).connected() && !baseline.values(1).has_snapshot());

    // Subscribe to hub updates after end so we also confirm HubTransport::on_hello blocks post-ending
    // Hellos before they reach Hub or Watch.
    auto watch_sub = server.hub().subscribe();
    static_cast<void>(watch_sub->poll(0, 0ms)); // drain initial state

    const auto check_post_end_snapshot = [&] {
        v1::GetSnapshotReply reply;
        CHECK(client.snapshot({"Body", "MidDrop"}, reply).ok());
        CHECK(reply.time().ended());
        CHECK_EQ(reply.values_size(), 2);
        CHECK(reply.values(0).peer() == "Body");
        CHECK(reply.values(0).incarnation() == body_incarnation);
        CHECK(reply.values(0).connected());
        CHECK(reply.values(0).has_snapshot());
        CHECK_EQ(reply.values(0).snapshot().time_ns(), body_final_time_ns);
        CHECK_EQ(reply.values(0).snapshot().values(1).d(), 2000.0);
        CHECK_EQ(reply.values(0).availability_size(), 2);
        CHECK_EQ(reply.values(0).availability(1), v1::AVAILABILITY_ACTIVE);

        CHECK(reply.values(1).peer() == "MidDrop");
        CHECK(!reply.values(1).connected());
        CHECK(!reply.values(1).has_snapshot());
        CHECK_EQ(reply.values(1).availability_size(), 0);
    };

    // Real SIL Kit post-ending reconnect 1: Autonomous MidDrop restarts with a new AgentTransport
    // while HubTransport (on controller.runtime()) is still alive after controller.stop().
    {
        double mid2_rpm = 3333.0;
        std::atomic<int> mid2_steps{0};
        Peer mid2(mid_opts);
        mid2.set_agent_options(control::AgentOptions{.sample_period = 10ms});
        mid2.output("rpm", &mid2_rpm);
        mid2.on_step([&](SimTime) {
            mid2_rpm = 3333.0;
            ++mid2_steps;
        });
        auto mid2_link = std::make_unique<control_silkit::AgentTransport>(mid2.agent(), mid2.runtime());
        mid2.start(vehicle_sil::test::scaled_timeout(20s));
        CHECK(vehicle_sil::unit::eventually(
            [&] { return mid2_steps.load() >= 5; }, vehicle_sil::test::scaled_timeout(10s)));
        check_post_end_snapshot();
        mid2.stop("post-end exit");
        mid2_link.reset();
    }
    check_post_end_snapshot();

    // Real SIL Kit post-ending join 2: brand-new LatePeer joins while HubTransport is still alive.
    {
        double late_rpm = 7777.0;
        std::atomic<int> late_steps{0};
        PeerOptions late_opts = mid_opts;
        late_opts.participant = "LatePeer";
        Peer late(late_opts);
        late.set_agent_options(control::AgentOptions{.sample_period = 10ms});
        late.output("rpm", &late_rpm);
        late.on_step([&](SimTime) {
            late_rpm = 7777.0;
            ++late_steps;
        });
        auto late_link = std::make_unique<control_silkit::AgentTransport>(late.agent(), late.runtime());
        late.start(vehicle_sil::test::scaled_timeout(20s));
        CHECK(vehicle_sil::unit::eventually(
            [&] { return late_steps.load() >= 5; }, vehicle_sil::test::scaled_timeout(10s)));
        check_post_end_snapshot();
        v1::GetSnapshotReply all_reply;
        CHECK(client.snapshot({}, all_reply).ok());
        for (int i = 0; i < all_reply.values_size(); ++i)
        {
            CHECK(all_reply.values(i).peer() != "LatePeer");
        }
        late.stop("post-end exit");
        late_link.reset();
    }
    check_post_end_snapshot();

    // HubTransport::on_hello blocked post-ending Hellos from reaching Hub / Watch.
    for (const auto& update : watch_sub->poll(0, 0ms))
    {
        if (const auto* peer_upd = std::get_if<control::PeerUpdate>(&update))
        {
            CHECK(!peer_upd->peer.connected);
        }
    }
}

TEST_CASE(control_server_snapshot_real_silkit_blocks_same_name_body_restart_after_run_ending)
{
    // Dedicated Autonomous hub runtime stays connected across Body's clean exit so SIL Kit's
    // registry/VAsio layer cleanly evicts the first Body participant and lets a restarted Body
    // with the same participant name connect and send a real SIL Kit Hello after mark_run_ending().
    InProcessRegistry registry;
    ParticipantRuntimeOptions hub_rt_opts;
    hub_rt_opts.participant_name = "ControlHub";
    hub_rt_opts.registry_uri = registry.uri;
    hub_rt_opts.lifecycle_mode = LifecycleMode::Autonomous;
    ParticipantRuntime hub_runtime(hub_rt_opts);

    SetTime time;
    time.set(at(20ms), /*paused=*/false, /*ended=*/false, /*running=*/true, 10ms);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time, .monitor_period = 0ms});
    control_silkit::HubTransport hub_link(server.hub(), hub_runtime);
    hub_runtime.start(vehicle_sil::test::scaled_timeout(20s));

    double body_rpm = 2000.0;
    PeerOptions body_opts;
    body_opts.participant = "Body";
    body_opts.registry_uri = registry.uri;
    body_opts.lifecycle = LifecycleMode::Autonomous;
    body_opts.virtual_time = std::nullopt;
    body_opts.max_idle = 1ms;
    body_opts.name_in_use_wait = 30s;
    body_opts.monitor = false;
    auto body = std::make_unique<Peer>(body_opts);
    body->set_agent_options(control::AgentOptions{.sample_period = 10ms});
    body->output("rpm", &body_rpm, control::VariableOptions{.availability = control::Availability::Unknown});
    body->on_step([&](SimTime) {
        body_rpm = 2000.0;
        body->set_availability("rpm", control::Availability::Active);
    });
    auto body_link = std::make_unique<control_silkit::AgentTransport>(body->agent(), body->runtime());
    body->start(vehicle_sil::test::scaled_timeout(20s));

    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"Body"});
            return vals.size() == 1 && vals[0].connected && vals[0].snapshot != nullptr
                   && vals[0].availability.size() == 2 && vals[0].availability[1] == control::Availability::Active;
        },
        vehicle_sil::test::scaled_timeout(10s)));

    // Run begins ending while Body is connected, then Body exits cleanly.
    server.hub().mark_run_ending();
    body->stop("done");
    body_link.reset();
    body.reset();
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto vals = server.hub().latest_of({"Body"});
            return vals.size() == 1 && !vals[0].connected;
        },
        vehicle_sil::test::scaled_timeout(10s)));
    time.set(at(20ms), /*paused=*/false, /*ended=*/true, /*running=*/false, 10ms);

    const Client client(server);
    v1::GetSnapshotReply baseline;
    CHECK(client.snapshot({"Body"}, baseline).ok());
    CHECK(baseline.time().ended());
    CHECK_EQ(baseline.values_size(), 1);
    CHECK(baseline.values(0).connected() && baseline.values(0).has_snapshot());
    const std::string body_incarnation = baseline.values(0).incarnation();
    const std::int64_t body_final_time_ns = baseline.values(0).snapshot().time_ns();
    CHECK(!body_incarnation.empty());
    CHECK_EQ(baseline.values(0).snapshot().values(1).d(), 2000.0);
    CHECK_EQ(baseline.values(0).availability_size(), 2);
    CHECK_EQ(baseline.values(0).availability(1), v1::AVAILABILITY_ACTIVE);

    auto watch_sub = server.hub().subscribe();
    static_cast<void>(watch_sub->poll(0, 0ms));
    const std::uint64_t hellos_before = hub_link.stats().hellos;

    const auto check_body_intact = [&] {
        v1::GetSnapshotReply reply;
        CHECK(client.snapshot({"Body"}, reply).ok());
        CHECK(reply.time().ended());
        CHECK_EQ(reply.values_size(), 1);
        CHECK(reply.values(0).peer() == "Body");
        CHECK(reply.values(0).incarnation() == body_incarnation);
        CHECK(reply.values(0).connected());
        CHECK(reply.values(0).has_snapshot());
        CHECK_EQ(reply.values(0).snapshot().time_ns(), body_final_time_ns);
        CHECK_EQ(reply.values(0).snapshot().values(1).d(), 2000.0);
        CHECK_EQ(reply.values(0).availability_size(), 2);
        CHECK_EQ(reply.values(0).availability(1), v1::AVAILABILITY_ACTIVE);
    };

    // Restarted Body joins with the same participant name and a new AgentTransport after mark_run_ending().
    {
        double body2_rpm = 9999.0;
        std::atomic<int> body2_steps{0};
        Peer body2(body_opts);
        body2.set_agent_options(control::AgentOptions{.sample_period = 10ms});
        body2.output("rpm", &body2_rpm, control::VariableOptions{.availability = control::Availability::Inactive});
        body2.on_step([&](SimTime) {
            body2_rpm = 9999.0;
            ++body2_steps;
        });
        auto body2_link = std::make_unique<control_silkit::AgentTransport>(body2.agent(), body2.runtime());
        body2.start(vehicle_sil::test::scaled_timeout(20s));
        CHECK(vehicle_sil::unit::eventually(
            [&] { return body2_steps.load() >= 5; }, vehicle_sil::test::scaled_timeout(10s)));
        check_body_intact();
        body2.stop("post-end exit");
        body2_link.reset();
    }
    check_body_intact();
    CHECK_EQ(hub_link.stats().hellos, hellos_before);
    for (const auto& update : watch_sub->poll(0, 0ms))
    {
        if (const auto* peer_upd = std::get_if<control::PeerUpdate>(&update))
        {
            CHECK(!peer_upd->peer.connected);
        }
    }
    hub_runtime.stop("done");
}

TEST_CASE(control_server_snapshot_connection_id_and_watch_leaves_zero)
{
    SetTime time;
    time.set(at(100ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 10ms);
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time, .monitor_period = 0ms});

    FedPeer engine(server.hub(), "Engine", "e1");
    FedPeer body(server.hub(), "Body", "b1");
    FedPeer faulted(server.hub(), "Faulted", "f1");
    FedPeer mid_drop(server.hub(), "MidDrop", "m1");
    const auto engine_c1 = engine.connection;
    const auto body_c1 = body.connection;
    const auto faulted_c1 = faulted.connection;
    const auto mid_drop_c1 = mid_drop.connection;
    engine.sample(at(90ms), 1.0);
    body.sample(at(90ms), 2.0);
    faulted.sample(at(90ms), 3.0);
    mid_drop.sample(at(90ms), 4.0);

    const Client client(server);
    v1::GetSnapshotReply reply;

    // 1. Live connected peers: all-peers and explicit (including unknown peer -> 0).
    CHECK(client.snapshot({}, reply).ok());
    CHECK_EQ(reply.values_size(), 4);
    CHECK(reply.values(0).peer() == "Body" && reply.values(0).connection_id() == body_c1);
    CHECK(reply.values(1).peer() == "Engine" && reply.values(1).connection_id() == engine_c1);
    CHECK(reply.values(2).peer() == "Faulted" && reply.values(2).connection_id() == faulted_c1);
    CHECK(reply.values(3).peer() == "MidDrop" && reply.values(3).connection_id() == mid_drop_c1);

    CHECK(client.snapshot({"Engine", "Nobody", "Body"}, reply).ok());
    CHECK_EQ(reply.values_size(), 3);
    CHECK(reply.values(0).peer() == "Engine" && reply.values(0).connection_id() == engine_c1);
    CHECK(reply.values(1).peer() == "Nobody" && reply.values(1).connection_id() == std::uint64_t{0});
    CHECK(reply.values(2).peer() == "Body" && reply.values(2).connection_id() == body_c1);

    // 2. Watch Update.values must leave PeerValues.connection_id == 0 (while PeerInfo has connection_id).
    {
        grpc::ClientContext watch_ctx;
        watch_ctx.set_deadline(std::chrono::system_clock::now() + 20s);
        v1::WatchRequest wreq;
        wreq.add_peers("Engine");
        wreq.set_values(true);
        auto reader = client.stub->Watch(&watch_ctx, wreq);

        bool saw_peer_info = false;
        bool saw_initial_values = false;
        v1::Update upd;
        while (reader->Read(&upd))
        {
            if (upd.has_peer() && upd.peer().participant() == "Engine")
            {
                CHECK_EQ(upd.peer().connection_id(), engine_c1);
                saw_peer_info = true;
            }
            else if (upd.has_values() && upd.values().peer() == "Engine")
            {
                CHECK_EQ(upd.values().connection_id(), std::uint64_t{0});
                saw_initial_values = true;
            }
            else if (upd.has_initial_done())
            {
                break;
            }
        }
        CHECK(saw_peer_info && saw_initial_values);

        // Live subsequent sample on Watch also leaves PeerValues.connection_id == 0.
        engine.sample(at(100ms), 1.5);
        bool saw_live_values = false;
        while (reader->Read(&upd))
        {
            if (upd.has_values() && upd.values().peer() == "Engine")
            {
                CHECK_EQ(upd.values().snapshot().time_ns(), ns(100ms));
                CHECK_EQ(upd.values().connection_id(), std::uint64_t{0});
                saw_live_values = true;
                break;
            }
        }
        CHECK(saw_live_values);
        watch_ctx.TryCancel();
        static_cast<void>(reader->Finish());
    }

    // 3. Disconnected peer retains its last connection_id on live GetSnapshot (all and explicit).
    server.hub().agent_disconnected(engine_c1);
    CHECK(client.snapshot({}, reply).ok());
    CHECK(reply.values(1).peer() == "Engine" && !reply.values(1).connected() && !reply.values(1).has_snapshot()
          && reply.values(1).connection_id() == engine_c1);
    CHECK(client.snapshot({"Engine"}, reply).ok());
    CHECK(!reply.values(0).connected() && !reply.values(0).has_snapshot()
          && reply.values(0).connection_id() == engine_c1);

    // 4. Same-incarnation reconnect updates connection_id; new-incarnation reconnect updates it again.
    double v = 0.0;
    control::Agent agent;
    agent.output("value", &v);
    agent.complete_schema();
    engine.connection = server.hub().agent_connected(control::PeerHello{"Engine", "e1", agent.schema(), 4},
                                                     std::make_shared<SilentLink>());
    const auto engine_c2 = engine.connection;
    CHECK(engine_c2 != 0 && engine_c2 != engine_c1);
    CHECK(client.snapshot({"Engine"}, reply).ok());
    CHECK(reply.values(0).connected() && reply.values(0).incarnation() == "e1" && !reply.values(0).has_snapshot()
          && reply.values(0).connection_id() == engine_c2);
    engine.sample(at(100ms), 2.5);
    CHECK(client.snapshot({"Engine"}, reply).ok());
    CHECK(reply.values(0).has_snapshot() && reply.values(0).connection_id() == engine_c2);

    FedPeer engine_v2(server.hub(), "Engine", "e2");
    const auto engine_c3 = engine_v2.connection;
    CHECK(engine_c3 != 0 && engine_c3 != engine_c2);
    engine_v2.sample(at(100ms), 3.5);
    CHECK(client.snapshot({"Engine"}, reply).ok());
    CHECK(reply.values(0).incarnation() == "e2" && reply.values(0).connection_id() == engine_c3);

    // 5. Ended simulation: GetSnapshot uses latched run-end connection_id.
    server.hub().agent_disconnected(mid_drop_c1);
    server.hub().mark_run_ending();
    server.hub().agent_ended(engine_c3, "normal exit");
    server.hub().agent_ended(body_c1, "normal exit");
    server.hub().agent_ended(faulted_c1, "lifecycle state Error", /*clean=*/false);
    time.set(at(100ms), /*paused=*/false, /*ended=*/true, /*running=*/false, 10ms);

    // Post-ending reconnect and late peer must not alter ended GetSnapshot connection_id.
    FedPeer engine_late_reconn(server.hub(), "Engine", "e3");
    CHECK(engine_late_reconn.connection != engine_c3);
    FedPeer late_peer(server.hub(), "LatePeer", "l1");
    CHECK(late_peer.connection != 0);

    CHECK(client.snapshot({}, reply).ok());
    CHECK(reply.time().ended());
    CHECK_EQ(reply.values_size(), 4); // LatePeer excluded
    CHECK(reply.values(0).peer() == "Body" && reply.values(0).connected() && reply.values(0).connection_id() == body_c1);
    CHECK(reply.values(1).peer() == "Engine" && reply.values(1).connected() && reply.values(1).connection_id() == engine_c3);
    CHECK(reply.values(2).peer() == "Faulted" && !reply.values(2).connected() && !reply.values(2).has_snapshot()
          && reply.values(2).connection_id() == faulted_c1);
    CHECK(reply.values(3).peer() == "MidDrop" && !reply.values(3).connected() && !reply.values(3).has_snapshot()
          && reply.values(3).connection_id() == std::uint64_t{0});

    CHECK(client.snapshot({"Engine", "Faulted", "MidDrop", "LatePeer", "Nobody"}, reply).ok());
    CHECK_EQ(reply.values_size(), 5);
    CHECK(reply.values(0).connection_id() == engine_c3);
    CHECK(reply.values(1).connection_id() == faulted_c1);
    CHECK(reply.values(2).connection_id() == std::uint64_t{0});
    CHECK(reply.values(3).connection_id() == std::uint64_t{0});
    CHECK(reply.values(4).connection_id() == std::uint64_t{0});
}

TEST_CASE(control_server_snapshot_stable_stop_verification_and_error_translation)
{
    class ScriptedTime final : public control_grpc::TimeControl
    {
    public:
        mutable std::mutex mutex;
        mutable std::size_t calls = 0;
        std::function<control_grpc::TimeView(std::size_t)> handler;

        [[nodiscard]] control_grpc::TimeView state() const override
        {
            std::function<control_grpc::TimeView(std::size_t)> fn;
            std::size_t call_no = 0;
            {
                const std::lock_guard lock(mutex);
                call_no = ++calls;
                fn = handler;
            }
            return fn(call_no);
        }
        void reset(std::function<control_grpc::TimeView(std::size_t)> fn)
        {
            const std::lock_guard lock(mutex);
            calls = 0;
            handler = std::move(fn);
        }
        [[nodiscard]] std::size_t call_count() const
        {
            const std::lock_guard lock(mutex);
            return calls;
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

    auto make_base = [] {
        control_grpc::TimeView t;
        t.available = true;
        t.now = at(100ms);
        t.paused = true;
        t.pause_target = std::nullopt;
        t.speed = 1.0;
        t.running = true;
        t.ended = false;
        t.time_step = 10ms;
        t.holding = false;
        t.time_epoch = 7;
        return t;
    };

    ScriptedTime time;
    time.reset([&](std::size_t) { return make_base(); });
    control_grpc::ControlServer server({.listen = "127.0.0.1:0", .time = &time, .monitor_period = 0ms});
    FedPeer engine(server.hub(), "Engine", "e1", true, {}, 10ms, 10ms);
    engine.sample(at(100ms), 12.5);
    const Client client(server);

    v1::GetSnapshotReply reply;
    std::string reason;

    // 1. stable_stop=false reads state() once; stable_stop=true reads state() twice and passes when unchanged.
    time.reset([&](std::size_t) { return make_base(); });
    CHECK(client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/false, &reason).ok());
    CHECK_EQ(time.call_count(), std::size_t{1});
    CHECK(reason.empty());

    time.reset([&](std::size_t) { return make_base(); });
    CHECK(client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/true, &reason).ok());
    CHECK_EQ(time.call_count(), std::size_t{2});
    CHECK(reason.empty());
    CHECK(reply.consistent() && reply.settled());
    CHECK_EQ(reply.values(0).connection_id(), engine.connection);

    // 2. Speed-only change between 1st and 2nd state() is explicitly allowed.
    time.reset([&](std::size_t n) {
        auto t = make_base();
        t.speed = (n == 1) ? std::optional<double>(1.0) : std::optional<double>(4.0);
        return t;
    });
    CHECK(client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/true, &reason).ok());
    CHECK_EQ(time.call_count(), std::size_t{2});
    CHECK(reason.empty());

    time.reset([&](std::size_t n) {
        auto t = make_base();
        t.speed = (n == 1) ? std::nullopt : std::optional<double>(0.5);
        return t;
    });
    CHECK(client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/true, &reason).ok());
    CHECK_EQ(time.call_count(), std::size_t{2});
    CHECK(reason.empty());

    // 3. Change in EVERY one of the 9 stop-state fields returns ABORTED + vehicle-sil-reason: stop-changed.
    const auto check_stop_changed = [&](const std::function<void(control_grpc::TimeView&)>& mutate_second,
                                        const std::function<void(control_grpc::TimeView&)>& init_both = {}) {
        time.reset([&](std::size_t n) {
            auto t = make_base();
            if (init_both)
            {
                init_both(t);
            }
            if (n >= 2)
            {
                mutate_second(t);
            }
            return t;
        });
        const auto status = client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/true, &reason);
        CHECK_EQ(status.error_code(), grpc::StatusCode::ABORTED);
        CHECK(reason == "stop-changed");
        CHECK_EQ(time.call_count(), std::size_t{2});
    };

    check_stop_changed([](auto& t) { t.available = false; });
    check_stop_changed([](auto& t) { t.paused = false; });
    check_stop_changed([](auto& t) { t.holding = true; });
    check_stop_changed([](auto& t) { t.running = false; });
    check_stop_changed([](auto& t) { t.ended = true; });
    check_stop_changed([](auto& t) { t.now = at(110ms); });
    check_stop_changed([](auto& t) { t.time_epoch = 8; });
    check_stop_changed([](auto& t) { t.time_step = 5ms; });
    check_stop_changed([](auto& t) { t.pause_target = at(200ms); });
    check_stop_changed([](auto& t) { t.pause_target = at(250ms); }, [](auto& t) { t.pause_target = at(200ms); });
    check_stop_changed([](auto& t) { t.pause_target = std::nullopt; }, [](auto& t) { t.pause_target = at(200ms); });

    // Following a stop-changed ABORTED, a subsequent stable read succeeds cleanly.
    time.reset([&](std::size_t) { return make_base(); });
    CHECK(client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/true, &reason).ok());
    CHECK(reason.empty());

    // 4. Exceptions on 1st and 2nd state() translate identically (Refused, invalid_argument, runtime_error).
    for (const std::size_t fail_on : {std::size_t{1}, std::size_t{2}})
    {
        time.reset([&, fail_on](std::size_t n) {
            if (n == fail_on)
            {
                throw control_grpc::Refused("not-running", "simulation is not running");
            }
            return make_base();
        });
        auto status = client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/true, &reason);
        CHECK_EQ(status.error_code(), grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(status.error_message() == "simulation is not running");
        CHECK(reason == "not-running");
        CHECK_EQ(time.call_count(), fail_on);

        time.reset([&, fail_on](std::size_t n) {
            if (n == fail_on)
            {
                throw std::invalid_argument("invalid time state");
            }
            return make_base();
        });
        status = client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/true, &reason);
        CHECK_EQ(status.error_code(), grpc::StatusCode::INVALID_ARGUMENT);
        CHECK(status.error_message() == "invalid time state");
        CHECK(reason.empty());
        CHECK_EQ(time.call_count(), fail_on);

        time.reset([&, fail_on](std::size_t n) {
            if (n == fail_on)
            {
                throw std::runtime_error("time backend failed");
            }
            return make_base();
        });
        status = client.snapshot({"Engine"}, reply, 0, /*stable_stop=*/true, &reason);
        CHECK_EQ(status.error_code(), grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(status.error_message() == "time backend failed");
        CHECK(reason.empty());
        CHECK_EQ(time.call_count(), fail_on);
    }

    // 5. stable_stop=true with settle_timeout_ms > 0 validates every read including the final adopted read.
    //    5a. Final adopted read stays stable -> succeeds once Engine publishes at 110ms.
    {
        std::mutex sync_mu;
        std::condition_variable sync_cv;
        bool first_read_done = false;
        time.reset([&](std::size_t n) {
            auto t = make_base();
            t.now = at(110ms);
            t.time_epoch = 8;
            if (n == 2)
            {
                {
                    const std::lock_guard lock(sync_mu);
                    first_read_done = true;
                }
                sync_cv.notify_all();
            }
            return t;
        });
        std::thread feeder([&] {
            std::unique_lock lock(sync_mu);
            sync_cv.wait(lock, [&] { return first_read_done; });
            engine.sample(at(110ms), 25.0);
        });
        const auto status = client.snapshot({"Engine"}, reply, 5000, /*stable_stop=*/true, &reason);
        feeder.join();
        CHECK(status.ok());
        CHECK(reason.empty());
        CHECK(reply.consistent() && reply.settled());
        CHECK_EQ(reply.values(0).snapshot().time_ns(), ns(110ms));
        CHECK_EQ(reply.values(0).snapshot().values(0).d(), 25.0);
        CHECK(time.call_count() >= 4 && (time.call_count() % 2 == 0));
    }

    //    5b. Stop changes DURING the final adopted read after settle wakes -> ABORTED + stop-changed.
    {
        std::mutex sync_mu;
        std::condition_variable sync_cv;
        bool first_read_done = false;
        std::atomic<bool> saw_settled_read{false};
        time.reset([&](std::size_t n) {
            auto t = make_base();
            t.now = at(120ms);
            t.time_epoch = 9;
            if (n == 2)
            {
                {
                    const std::lock_guard lock(sync_mu);
                    first_read_done = true;
                }
                sync_cv.notify_all();
            }
            else if (n >= 3 && (n % 2 == 1))
            {
                if (const auto latest = server.hub().latest("Engine"); latest && latest->time >= at(120ms))
                {
                    saw_settled_read.store(true, std::memory_order_release);
                }
            }
            else if (n >= 4 && (n % 2 == 0) && saw_settled_read.load(std::memory_order_acquire))
            {
                // Final adopted read: stop state changes between 1st and 2nd state() of the settled read.
                t.time_epoch = 10;
            }
            return t;
        });
        std::thread feeder([&] {
            std::unique_lock lock(sync_mu);
            sync_cv.wait(lock, [&] { return first_read_done; });
            engine.sample(at(120ms), 35.0);
        });
        const auto status = client.snapshot({"Engine"}, reply, 5000, /*stable_stop=*/true, &reason);
        feeder.join();
        CHECK(saw_settled_read.load());
        CHECK_EQ(status.error_code(), grpc::StatusCode::ABORTED);
        CHECK(reason == "stop-changed");
    }

    // 6. stable_stop=true without TimeControl (options_.time == nullptr) returns OK with time.available=false.
    {
        control_grpc::ControlServer no_time_server({.listen = "127.0.0.1:0"});
        FedPeer solo(no_time_server.hub(), "Solo", "s1");
        solo.sample(at(10ms), 9.0);
        const Client no_time_client(no_time_server);
        v1::GetSnapshotReply no_time_reply;
        std::string no_time_reason;
        const auto status = no_time_client.snapshot({}, no_time_reply, 0, /*stable_stop=*/true, &no_time_reason);
        CHECK(status.ok());
        CHECK(no_time_reason.empty());
        CHECK(!no_time_reply.time().available());
        CHECK(!no_time_reply.consistent());
        CHECK(!no_time_reply.settled());
        CHECK_EQ(no_time_reply.values_size(), 1);
        CHECK_EQ(no_time_reply.values(0).connection_id(), solo.connection);
    }
}

TEST_CASE(control_server_snapshot_late_join_unobserved_counterexamples_and_happy_control)
{
    SetTime time;
    std::mutex state_mu;
    std::condition_variable state_cv;
    std::size_t state_calls = 0;
    time.on_state = [&] {
        {
            const std::lock_guard lock(state_mu);
            ++state_calls;
        }
        state_cv.notify_all();
    };
    time.set(at(805ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
    control_grpc::ServerOptions opts;
    opts.listen = "127.0.0.1:0";
    opts.time = &time;
    opts.monitor_period = 0ms;
    opts.max_waiting_calls = 1;
    control_grpc::ControlServer server(std::move(opts));
    server.hub().retain_incarnation_history("Late");
    CHECK(server.hub().expect_late_join("Late"));
    FedPeer late(server.hub(), "Late", "l1", /*virtual_time=*/true, {}, 100ms, 100ms);
    const Client client(server);

    // Hold the sole WaitingCall slot with a Watch to prove Unknown-only fast paths consume 0 slots.
    grpc::ClientContext watch_ctx;
    v1::WatchRequest wreq;
    wreq.set_values(true);
    auto watch_reader = client.stub->Watch(&watch_ctx, wreq);
    v1::Update initial_upd;
    CHECK(watch_reader->Read(&initial_upd));

    const auto check_unsettled_fast = [&](SimTime pause_at) {
        time.set(pause_at, /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
        for (const std::vector<std::string>& peers : {std::vector<std::string>{}, std::vector<std::string>{"Late"}})
        {
            v1::GetSnapshotReply reply;
            const auto st = client.snapshot(peers, reply, /*settle_timeout_ms=*/500);
            CHECK(st.ok());
            CHECK(reply.consistent());
            CHECK(!reply.settled());
            CHECK_EQ(reply.values_size(), 1);
            CHECK(reply.values(0).peer() == "Late");
            CHECK(!reply.values(0).settled());
        }
    };

    // Counterexamples 1 & 2 (pre-seq=1, F=805ms, step=sample_period=100ms):
    // P=805ms and P=900ms both return OK, settled=false, 0 wait slots (never RESOURCE_EXHAUSTED, never timeout).
    check_unsettled_fast(at(805ms));
    check_unsettled_fast(at(900ms));

    // Counterexamples 3 & 4 (dropped seq=1 + seq=2 @ 905ms arrived):
    // P=905ms -> OK, settled=true (0 wait slots); P=1000ms and P=1005ms -> OK, settled=false (0 wait slots).
    server.hub().agent_values(late.connection, control::Snapshot{at(905ms), 2, {control::Value{2.0}}});
    {
        time.set(at(905ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
        for (const std::vector<std::string>& peers : {std::vector<std::string>{}, std::vector<std::string>{"Late"}})
        {
            v1::GetSnapshotReply reply;
            const auto st = client.snapshot(peers, reply, /*settle_timeout_ms=*/500);
            CHECK(st.ok());
            CHECK(reply.consistent());
            CHECK(reply.settled());
            CHECK_EQ(reply.values_size(), 1);
            CHECK(reply.values(0).settled());
            CHECK(reply.values(0).has_snapshot() && reply.values(0).snapshot().time_ns() == ns(905ms));
        }
    }
    check_unsettled_fast(at(1000ms));
    check_unsettled_fast(at(1005ms));

    // Pre-start hold (!time.running) with an unobserved Unknown peer returns OK, settled == consistent, 0 wait slots.
    {
        FedPeer late_v2(server.hub(), "Late", "l2", /*virtual_time=*/true, {}, 100ms, 100ms);
        time.set(at(0ms), /*paused=*/true, /*ended=*/false, /*running=*/false, 5ms);
        for (const std::vector<std::string>& peers : {std::vector<std::string>{}, std::vector<std::string>{"Late"}})
        {
            v1::GetSnapshotReply reply;
            CHECK(client.snapshot(peers, reply, /*settle_timeout_ms=*/500).ok());
            CHECK(reply.consistent());
            CHECK(reply.settled());
            CHECK_EQ(reply.values_size(), 1);
            CHECK(reply.values(0).settled());
        }

        // Happy control after seq=1 @ 805ms observed:
        // - P=900ms (off 805 + 100k) -> OK, settled=true, 0 wait slots (Watch still holds the sole slot).
        late_v2.sample(at(805ms), 1.0);
        time.set(at(900ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
        {
            v1::GetSnapshotReply reply;
            CHECK(client.snapshot({"Late"}, reply, /*settle_timeout_ms=*/500).ok());
            CHECK(reply.consistent());
            CHECK(reply.settled());
            CHECK(reply.values(0).settled());
        }

        // - P=905ms (on 805 + 100k) pre-arrival: non-blocking -> settled=false; blocking with slot held -> RESOURCE_EXHAUSTED.
        time.set(at(905ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
        {
            v1::GetSnapshotReply reply;
            CHECK(client.snapshot({"Late"}, reply, /*settle_timeout_ms=*/0).ok());
            CHECK(reply.consistent() && !reply.settled() && !reply.values(0).settled());
            const auto full = client.snapshot({"Late"}, reply, /*settle_timeout_ms=*/500);
            CHECK_EQ(full.error_code(), grpc::StatusCode::RESOURCE_EXHAUSTED);
        }

        // Release Watch slot and confirm the server handler released the sole WaitingCall slot.
        watch_ctx.TryCancel();
        static_cast<void>(watch_reader->Finish());
        {
            const auto release_deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(10s);
            bool slot_free = false;
            while (std::chrono::steady_clock::now() < release_deadline)
            {
                v1::GetSnapshotReply probe;
                const auto st = client.snapshot({"Late"}, probe, /*settle_timeout_ms=*/1);
                if (st.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED)
                {
                    slot_free = true;
                    break;
                }
                std::this_thread::yield();
            }
            CHECK(slot_free);
        }

        // Prove P=905ms waits event-driven until 905ms arrives -> OK, settled=true.
        {
            const std::lock_guard lock(state_mu);
            state_calls = 0;
        }
        v1::GetSnapshotReply waited_reply;
        grpc::Status waited_status;
        const auto wait_ms = static_cast<std::uint32_t>(vehicle_sil::test::scaled_timeout(5000ms).count());
        std::thread waiter([&] { waited_status = client.snapshot({"Late"}, waited_reply, wait_ms); });

        // Wait until waiter has completed initial read_once() + first settle slice (inside wait_in_slices).
        bool entered_wait = false;
        {
            std::unique_lock lock(state_mu);
            entered_wait = state_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s),
                                             [&] { return state_calls >= std::size_t{2}; });
        }
        grpc::Status probe_st;
        if (entered_wait)
        {
            v1::GetSnapshotReply probe;
            probe_st = client.snapshot({"Late"}, probe, /*settle_timeout_ms=*/500);
        }
        late_v2.sample(at(905ms), 2.0);
        waiter.join();
        CHECK(entered_wait);
        CHECK_EQ(probe_st.error_code(), grpc::StatusCode::RESOURCE_EXHAUSTED);
        CHECK(waited_status.ok());
        CHECK(waited_reply.consistent() && waited_reply.settled());
        CHECK_EQ(waited_reply.values_size(), 1);
        CHECK(waited_reply.values(0).settled());
        CHECK(waited_reply.values(0).has_snapshot() && waited_reply.values(0).snapshot().time_ns() == ns(905ms));
    }

    // Compatibility contrast: undeclared peer keeps 0-origin settling and waiting behavior.
    {
        FedPeer undeclared(server.hub(), "Undeclared", "u1", /*virtual_time=*/true, {}, 100ms, 100ms);
        time.set(at(900ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
        v1::GetSnapshotReply reply;
        CHECK(client.snapshot({"Undeclared"}, reply, /*settle_timeout_ms=*/0).ok());
        CHECK(reply.consistent() && !reply.settled() && !reply.values(0).settled());
        const auto timed_out = client.snapshot({"Undeclared"}, reply, /*settle_timeout_ms=*/50);
        CHECK_EQ(timed_out.error_code(), grpc::StatusCode::DEADLINE_EXCEEDED);

        // Off-grid pause (950ms) settles immediately on 0-origin grid.
        time.set(at(950ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
        CHECK(client.snapshot({"Undeclared"}, reply, /*settle_timeout_ms=*/500).ok());
        CHECK(reply.consistent() && reply.settled() && reply.values(0).settled());
        static_cast<void>(undeclared);
    }
}

TEST_CASE(control_server_snapshot_mixed_unknown_and_waiting_peers_both_orderings)
{
    SetTime time;
    std::mutex state_mu;
    std::condition_variable state_cv;
    std::size_t round_reads = 0;
    std::atomic<bool> b_delivered{false};
    std::atomic<std::size_t> post_delivery_reads{0};
    time.on_state = [&] {
        if (b_delivered.load(std::memory_order_acquire))
        {
            post_delivery_reads.fetch_add(1, std::memory_order_relaxed);
        }
        {
            const std::lock_guard lock(state_mu);
            ++round_reads;
        }
        state_cv.notify_all();
    };

    control_grpc::ServerOptions opts;
    opts.listen = "127.0.0.1:0";
    opts.time = &time;
    opts.monitor_period = 0ms;
    opts.max_waiting_calls = 1;
    control_grpc::ControlServer server(std::move(opts));
    server.hub().retain_incarnation_history("A_unknown");
    CHECK(server.hub().expect_late_join("A_unknown"));
    FedPeer a_unknown(server.hub(), "A_unknown", "a1", /*virtual_time=*/true, {}, 100ms, 100ms);
    FedPeer b_waiting(server.hub(), "B_waiting", "b1", /*virtual_time=*/true, {}, 100ms, 100ms);
    b_waiting.sample(at(800ms), 1.0);
    const Client client(server);

    const auto wait_ms = static_cast<std::uint32_t>(vehicle_sil::test::scaled_timeout(5000ms).count());
    const std::vector<std::pair<std::vector<std::string>, SimTime>> shapes{
        {{"A_unknown", "B_waiting"}, at(900ms)},
        {{"B_waiting", "A_unknown"}, at(1000ms)},
        {{}, at(1100ms)},
    };

    for (const auto& [requested, pause_at] : shapes)
    {
        time.set(pause_at, /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
        b_delivered.store(false, std::memory_order_release);
        post_delivery_reads.store(0, std::memory_order_release);
        {
            const std::lock_guard lock(state_mu);
            round_reads = 0;
        }

        v1::GetSnapshotReply reply;
        grpc::Status status;
        std::thread mixed_rpc([&] { status = client.snapshot(requested, reply, wait_ms); });

        // Wait until mixed_rpc has completed initial read_once() and entered wait_in_slices (2nd state() read).
        bool entered_wait = false;
        {
            std::unique_lock lock(state_mu);
            entered_wait = state_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s),
                                             [&] { return round_reads >= std::size_t{2}; });
        }
        // Deterministically confirm the mixed RPC holds the sole WaitingCall slot.
        grpc::Status probe_st;
        if (entered_wait)
        {
            v1::GetSnapshotReply probe;
            probe_st = client.snapshot({"B_waiting"}, probe, /*settle_timeout_ms=*/500);
        }

        // Commit B_waiting before marking b_delivered so any read_once() that observes b_delivered
        // is guaranteed by release-acquire ordering to see B_waiting settled in Hub.
        b_waiting.sample(pause_at, 10.0);
        b_delivered.store(true, std::memory_order_release);
        mixed_rpc.join();

        CHECK(entered_wait);
        CHECK_EQ(probe_st.error_code(), grpc::StatusCode::RESOURCE_EXHAUSTED);
        CHECK(status.ok());
        CHECK(reply.consistent());
        CHECK(!reply.settled());
        CHECK_EQ(reply.values_size(), 2);

        const v1::PeerValues* a_val = nullptr;
        const v1::PeerValues* b_val = nullptr;
        for (const auto& pv : reply.values())
        {
            if (pv.peer() == "A_unknown")
            {
                a_val = &pv;
            }
            else if (pv.peer() == "B_waiting")
            {
                b_val = &pv;
            }
        }
        CHECK(a_val != nullptr && b_val != nullptr);
        CHECK(!a_val->settled());
        CHECK(b_val->settled());
        CHECK(b_val->has_snapshot() && b_val->snapshot().time_ns() == to_ns(pause_at));

        // Prove zero busy-loop spin once only A_unknown remains after B_waiting wakes the RPC.
        CHECK(post_delivery_reads.load(std::memory_order_acquire) <= std::size_t{1});

        // Per-peer GetSnapshot({"B_waiting"}) reports settled=true.
        v1::GetSnapshotReply b_only;
        CHECK(client.snapshot({"B_waiting"}, b_only, /*settle_timeout_ms=*/500).ok());
        CHECK(b_only.consistent() && b_only.settled());
        CHECK_EQ(b_only.values_size(), 1);
        CHECK(b_only.values(0).settled());
    }

    // When B_waiting never arrives, mixed GetSnapshot legitimately returns DEADLINE_EXCEEDED in all shapes.
    time.set(at(1200ms), /*paused=*/true, /*ended=*/false, /*running=*/true, 5ms);
    for (const std::vector<std::string>& requested :
         {std::vector<std::string>{"A_unknown", "B_waiting"}, std::vector<std::string>{"B_waiting", "A_unknown"},
          std::vector<std::string>{}})
    {
        v1::GetSnapshotReply reply;
        const auto timed_out = client.snapshot(requested, reply, /*settle_timeout_ms=*/60);
        CHECK_EQ(timed_out.error_code(), grpc::StatusCode::DEADLINE_EXCEEDED);
    }
    static_cast<void>(a_unknown);
}
