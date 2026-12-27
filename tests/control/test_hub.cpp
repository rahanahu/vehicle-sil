// SPDX-License-Identifier: MIT
//
// The control hub with in-process links to real agents (no transport, no SIL Kit).
#include "test_harness.hpp"

#include "vehicle_sil/control/hub.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <deque>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using namespace vehicle_sil;
using namespace vehicle_sil::control;

SimTime at(SimDuration d)
{
    return SimTime{} + d;
}

/// A link that queues, and an in-process "transport" that delivers the queue to an agent and
/// reports back to the hub.
struct FakePeer
{
    struct Link final : AgentLink
    {
        std::mutex mutex;
        std::deque<Command> queue;
        bool up = true;
        bool closed = false; ///< the hub closed it (replaced by another connection)
        bool send(const Command& command) override
        {
            const std::lock_guard lock(mutex);
            if (!up)
            {
                return false;
            }
            queue.push_back(command);
            return true;
        }
        void close() override
        {
            const std::lock_guard lock(mutex);
            closed = true;
        }
    };

    std::string name;
    std::string incarnation;
    Hub& hub;
    double level = 0.0;
    bool lamp = false;
    double speed = 0.0;
    std::unique_ptr<Agent> agent;
    std::shared_ptr<Link> link = std::make_shared<Link>();
    ConnectionId connection = 0;

    /// With `reports`, "level" (Unknown at first) and "speed" (Inactive) report their availability.
    FakePeer(std::string n, std::string inc, Hub& h, std::size_t max_pending = 256, bool reports = false) :
      name(std::move(n)), incarnation(std::move(inc)), hub(h)
    {
        agent = std::make_unique<Agent>(AgentOptions{.max_pending = max_pending, .sample_period = SimDuration::zero()});
        const auto starts = [&](Availability state) { return reports ? std::optional(state) : std::nullopt; };
        agent->input("level", &level, {.unit = "%", .min = 0.0, .max = 100.0, .availability = starts(Availability::Unknown)});
        agent->input("lamp", &lamp);
        agent->output("speed", &speed, {.availability = starts(Availability::Inactive)});
    }

    PeerHello hello() const { return PeerHello{name, incarnation, agent->schema(), 4}; }

    /// Connects with a fresh link (a reconnect keeps the agent and its incarnation).
    void connect(std::optional<std::vector<std::uint64_t>> open_seqs = std::nullopt)
    {
        link = std::make_shared<Link>();
        auto h = hello();
        h.open_seqs = std::move(open_seqs);
        connection = hub.agent_connected(std::move(h), link);
    }

    /// Delivers what the link queued (the transport's job).
    void pump()
    {
        std::deque<Command> commands;
        {
            const std::lock_guard lock(link->mutex);
            commands.swap(link->queue);
        }
        for (auto& c : commands)
        {
            const auto seq = c.seq;
            hub.agent_submitted(connection, seq, agent->submit(std::move(c)));
        }
    }

    SimTime last_step_time{};

    void step(SimTime now, bool report = true)
    {
        pump();
        last_step_time = now;
        agent->on_step_begin(now);
        speed += 1.0;
        agent->on_step_end(now);
        if (report)
        {
            this->report();
        }
    }

    /// What the transport sends of the agent's availability (after the schema is complete).
    void report_availability(std::optional<SimTime> time = std::nullopt)
    {
        const auto states = agent->availability();
        hub.agent_availability(connection, time.value_or(last_step_time), agent->availability_version(),
                               std::vector<Availability>(states.begin(), states.end()));
    }

    void report()
    {
        std::vector<CommandResult> results;
        agent->drain_results(results);
        for (const auto& r : results)
        {
            hub.agent_result(connection, r);
        }
        hub.agent_values(connection, agent->latest());
        std::vector<Event> events;
        agent->drain_events(events);
        hub.agent_events(connection, events);
    }
};

TargetResult target(const OperationResult& op, const std::string& peer)
{
    for (const auto& t : op.targets)
    {
        if (t.peer == peer)
        {
            return t;
        }
    }
    throw vehicle_sil::unit::Failure("no target " + peer);
}

TargetStatus status_of(Hub& hub, std::uint64_t seq, const std::string& peer)
{
    return target(*hub.operation(seq), peer).status;
}

OperationRequest req(std::vector<PeerWrite> writes, std::optional<SimTime> when = std::nullopt)
{
    return OperationRequest{std::move(writes), when, LatePolicy::Reject, "test"};
}

} // namespace

TEST_CASE(control_hub_routes_one_operation_to_several_peers)
{
    Hub hub(HubOptions{.first_seq = 100});
    FakePeer engine("Engine", "e1", hub), body("Body", "b1", hub);
    engine.connect();
    body.connect();
    CHECK_EQ(hub.peers().size(), std::size_t{2});

    const auto seq = hub.write(req({{"Engine", "level", 40.0}, {"Body", "lamp", true}, {"Engine", "lamp", true}}, at(25ms)));
    CHECK_EQ(seq, std::uint64_t{100});
    auto op = *hub.operation(seq);
    CHECK_EQ(op.targets.size(), std::size_t{2});
    CHECK(op.request.client == "test");
    CHECK(target(op, "Engine").status == TargetStatus::Sent);
    for (auto t = 0ms; t < 60ms; t += 10ms)
    {
        engine.step(at(t));
        if (t.count() % 20 == 0)
        {
            body.step(at(t));
        }
    }
    op = *hub.operation(seq);
    CHECK(op.done());
    CHECK(target(op, "Engine").applied_at == std::optional<SimTime>(at(30ms)));
    CHECK(target(op, "Body").applied_at == std::optional<SimTime>(at(40ms)));
    CHECK_EQ(engine.level, 40.0);
    CHECK(engine.lamp);
    CHECK(body.lamp);
    CHECK_EQ(hub.write(req({{"Engine", "lamp", false}})), std::uint64_t{101});
    CHECK(vehicle_sil::unit::throws<std::invalid_argument>([&] { hub.write(req({})); }));
}

TEST_CASE(control_hub_refuses_what_it_cannot_send)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    const auto check = [&](std::vector<PeerWrite> writes, const char* peer, TargetStatus expected) {
        const auto op = *hub.operation(hub.write(req(std::move(writes))));
        CHECK(op.done());
        CHECK(target(op, peer).status == expected);
        CHECK(!target(op, peer).reason.empty());
    };
    check({{"Nobody", "level", 1.0}}, "Nobody", TargetStatus::Invalid);
    check({{"Engine", "nope", 1.0}}, "Engine", TargetStatus::Invalid);
    check({{"Engine", "speed", 1.0}}, "Engine", TargetStatus::Invalid); // an output
    const auto seq = hub.write(req({{"Engine", "level", 500.0}}));     // the agent's own range check
    engine.pump();
    CHECK(status_of(hub, seq, "Engine") == TargetStatus::Invalid);
    engine.link->up = false;
    check({{"Engine", "level", 1.0}}, "Engine", TargetStatus::Invalid);
    CHECK(vehicle_sil::unit::throws<std::invalid_argument>([&] { hub.agent_connected(PeerHello{}, engine.link); }));
    CHECK(vehicle_sil::unit::throws<std::invalid_argument>([&] { hub.agent_connected(PeerHello{"X", "x", {}, 4}, nullptr); }));
    CHECK(vehicle_sil::unit::throws<std::invalid_argument>([&] { hub.agent_connected(PeerHello{"X", "x", {}, 0}, engine.link); }));
}

TEST_CASE(control_hub_bounds_the_open_commands_per_peer)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub); // max_pending 4 in its hello
    engine.connect();
    std::vector<std::uint64_t> seqs;
    for (int i = 0; i < 6; ++i)
    {
        seqs.push_back(hub.write(req({{"Engine", "level", 1.0}}, at(1s))));
    }
    CHECK(status_of(hub, seqs[3], "Engine") == TargetStatus::Sent);
    CHECK(status_of(hub, seqs[4], "Engine") == TargetStatus::Busy);
    CHECK(status_of(hub, seqs[5], "Engine") == TargetStatus::Busy);
}

TEST_CASE(control_hub_reconnect_of_the_same_process)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    const auto first = engine.connection;
    const auto queued = hub.write(req({{"Engine", "level", 1.0}}, at(20ms)));
    engine.pump();
    const auto unsent = hub.write(req({{"Engine", "level", 2.0}}, at(30ms))); // handed to the link, not queued
    hub.agent_disconnected(first);
    CHECK(status_of(hub, queued, "Engine") == TargetStatus::Disconnected);
    CHECK(status_of(hub, unsent, "Engine") == TargetStatus::Unknown);
    CHECK(!hub.peers().at(0).connected);
    CHECK(status_of(hub, hub.write(req({{"Engine", "level", 3.0}})), "Engine") == TargetStatus::Invalid);

    // The agent applies the queued command while disconnected, reconnects (same incarnation) and
    // reports the result: it is taken.
    engine.agent->on_step_begin(at(20ms));
    engine.connect();
    engine.report();
    CHECK(status_of(hub, queued, "Engine") == TargetStatus::Applied);

    // The process reconnects again while its previous connection is still open, and the notice
    // that the previous connection closed arrives afterwards: the peer stays connected.
    const auto second = engine.connection;
    const auto second_link = engine.link;
    engine.connect();
    CHECK(second_link->closed); // the replaced connection is ended, not left open
    CHECK(!engine.link->closed);
    hub.agent_disconnected(second);
    CHECK(hub.peers().at(0).connected);
    hub.agent_disconnected(first); // long gone: no effect either
    CHECK(hub.peers().at(0).connected);
    const auto after = hub.write(req({{"Engine", "lamp", true}}));
    CHECK(status_of(hub, after, "Engine") == TargetStatus::Sent);
}

TEST_CASE(control_hub_restart_of_the_peer)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    engine.step(at(0ms)); // a sample of e1
    auto sub = hub.subscribe();
    static_cast<void>(sub->poll(0, 0ms));
    const auto open = hub.write(req({{"Engine", "level", 3.0}}, at(50ms)));
    engine.pump();
    engine.agent->on_step_end(at(1ms));
    hub.agent_values(engine.connection, engine.agent->latest()); // an unread sample of e1

    FakePeer restarted("Engine", "e2", hub);
    CHECK(!engine.link->closed);
    restarted.connect();
    // Also another incarnation (perhaps a second process with the same name that still runs)
    // ends the old connection, so that the old process learns it was replaced.
    CHECK(engine.link->closed);
    CHECK(!restarted.link->closed);
    CHECK(status_of(hub, open, "Engine") == TargetStatus::Unknown);
    CHECK(hub.peers().at(0).incarnation == "e2");
    CHECK(hub.latest("Engine") == nullptr); // e1's sample does not follow e2's schema
    // A result claiming to be from the old process does not settle a command for the new one.
    const auto to_new = hub.write(req({{"Engine", "level", 4.0}}));
    hub.agent_result(engine.connection, CommandResult{to_new, CommandStatus::Applied, at(60ms), false, {}});
    CHECK(status_of(hub, to_new, "Engine") == TargetStatus::Sent);
    // The subscriber sees the new incarnation and no value of the old one.
    for (const auto& u : sub->poll(0, 0ms))
    {
        if (const auto* v = std::get_if<ValuesUpdate>(&u))
        {
            CHECK(v->incarnation == "e2");
        }
    }
    // Values of the old connection are ignored; a sample that does not match the schema too.
    hub.agent_values(engine.connection, engine.agent->latest());
    CHECK(hub.latest("Engine") == nullptr);
    Snapshot wrong;
    wrong.sequence = 9;
    wrong.values = {Value{1.0}};
    hub.agent_values(restarted.connection, wrong);
    CHECK(hub.latest("Engine") == nullptr);
    restarted.step(at(0ms));
    CHECK(hub.latest("Engine") != nullptr);
    // An older sample does not replace a newer one.
    auto older = *hub.latest("Engine");
    older.sequence = 0;
    hub.agent_values(restarted.connection, older);
    CHECK(hub.latest("Engine")->sequence == 1);
}

TEST_CASE(control_hub_forgets_disconnected_peers)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    const auto seq = hub.write(req({{"Engine", "level", 1.0}}, at(1s)));
    engine.pump();
    CHECK(!hub.forget_peer("Engine")); // still connected
    hub.agent_disconnected(engine.connection);
    CHECK(status_of(hub, seq, "Engine") == TargetStatus::Disconnected);
    CHECK(hub.forget_peer("Engine"));
    CHECK(status_of(hub, seq, "Engine") == TargetStatus::Unknown);
    CHECK(hub.peers().empty());
}

TEST_CASE(control_hub_subscriptions_keep_the_latest_and_bound_the_rest)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub), body("Body", "b1", hub);
    engine.connect();
    engine.step(at(0ms));
    // A new subscriber gets the peers and the latest values first, beyond its capacity (here no
    // newer sample comes: the value is the one the hub kept).
    {
        auto late = hub.subscribe(SubscriptionOptions{.capacity = 1});
        const auto first = late->poll(0, 0ms);
        CHECK_EQ(first.size(), std::size_t{2});
        CHECK(std::holds_alternative<PeerUpdate>(first.at(0)));
        CHECK(std::get<ValuesUpdate>(first.at(1)).snapshot->time == at(0ms));
    }
    auto all = hub.subscribe(SubscriptionOptions{.capacity = 1});
    auto only_body = hub.subscribe(SubscriptionOptions{.peers = {"Body"}, .values = false});
    body.connect();
    for (auto t = 1ms; t < 50ms; t += 1ms)
    {
        engine.step(at(t));
    }
    auto updates = all->poll(0, 0ms);
    std::size_t values = 0;
    std::size_t peers = 0;
    for (const auto& u : updates)
    {
        if (const auto* v = std::get_if<ValuesUpdate>(&u))
        {
            ++values;
            CHECK(v->peer == "Engine");
            CHECK(v->snapshot->time == at(49ms));
        }
        peers += std::holds_alternative<PeerUpdate>(u) ? 1 : 0;
    }
    CHECK_EQ(values, std::size_t{1});
    CHECK_EQ(peers, std::size_t{2});
    CHECK_EQ(all->dropped(), std::uint64_t{0});
    // Events beyond the capacity drop the oldest and count them.
    std::vector<Event> burst(10, Event{at(1ms), EventLevel::Info, "e"});
    hub.agent_events(engine.connection, burst);
    updates = all->poll(0, 0ms);
    CHECK_EQ(updates.size(), std::size_t{1});
    CHECK_EQ(all->dropped(), std::uint64_t{9});
    // An operation's progress is kept as its latest state: the final one is never lost.
    const auto seq = hub.write(req({{"Body", "lamp", true}}));
    body.step(at(0ms));
    hub.agent_events(engine.connection, burst); // a burst that does not touch the operation
    updates = only_body->poll(0, 0ms);
    std::optional<OperationResult> seen;
    for (const auto& u : updates)
    {
        if (const auto* o = std::get_if<OperationUpdate>(&u))
        {
            seen = o->operation;
        }
        if (const auto* p = std::get_if<PeerUpdate>(&u))
        {
            CHECK(p->peer.participant == "Body");
        }
    }
    CHECK(seen.has_value());
    CHECK_EQ(seen->seq, seq);
    CHECK(seen->targets.at(0).status == TargetStatus::Applied);
    // close() wakes a waiting poll.
    std::thread closer([&] {
        std::this_thread::sleep_for(20ms);
        only_body->close();
    });
    const auto begin = std::chrono::steady_clock::now();
    CHECK(only_body->poll(0, vehicle_sil::test::scaled_timeout(5s)).empty());
    CHECK(std::chrono::steady_clock::now() - begin < vehicle_sil::test::scaled_timeout(3s));
    closer.join();
}

TEST_CASE(control_hub_wait_returns_the_operation)
{
    Hub hub(HubOptions{.max_operations = 1});
    FakePeer engine("Engine", "e1", hub), busy("Busy", "x1", hub, 1);
    engine.connect();
    busy.connect();
    const auto seq = hub.write(req({{"Engine", "level", 10.0}}, at(30ms)));
    CHECK(!hub.wait_queued(seq, 10ms).has_value());
    std::thread transport([&] {
        std::this_thread::sleep_for(20ms);
        engine.pump();
    });
    const auto queued = hub.wait_queued(seq, scaled_timeout(5s));
    transport.join();
    CHECK(queued.has_value());
    CHECK(queued->targets.at(0).status == TargetStatus::Queued);
    engine.step(at(30ms));
    // The result comes with the wait, even if the operation is forgotten right after.
    const auto done = hub.wait_done(seq, scaled_timeout(5s));
    CHECK(done.has_value());
    CHECK(done->targets.at(0).status == TargetStatus::Applied);
    hub.write(req({{"Nobody", "x", 1.0}}));
    hub.write(req({{"Nobody", "x", 1.0}}));
    CHECK(!hub.operation(seq).has_value());
    CHECK(!hub.wait_done(seq, 10ms).has_value()); // unknown seq: at once
    // A Busy target is not "queued": the caller sees it in the returned operation.
    const auto first = hub.write(req({{"Busy", "level", 1.0}}, at(1s)));
    busy.pump();
    const auto mixed = hub.write(req({{"Engine", "level", 1.0}, {"Busy", "level", 2.0}}, at(1s)));
    engine.pump();
    busy.pump(); // the agent refuses it: its one slot is taken
    const auto w = hub.wait_queued(mixed, scaled_timeout(1s));
    CHECK(w.has_value());
    CHECK(target(*w, "Engine").status == TargetStatus::Queued);
    CHECK(target(*w, "Busy").status == TargetStatus::Busy);
    static_cast<void>(first);
}

namespace {

/// A link that delivers to the agent and reports to the hub from inside send(): allowed, because
/// the hub calls send() without its lock.
struct DirectLink final : AgentLink
{
    Hub* hub = nullptr;
    Agent* agent = nullptr;
    ConnectionId connection = 0;
    bool send(const Command& command) override
    {
        hub->agent_submitted(connection, command.seq, agent->submit(command));
        return true;
    }
};

} // namespace

TEST_CASE(control_hub_a_link_may_call_back_into_the_hub)
{
    Hub hub;
    double level = 0.0;
    Agent agent;
    agent.input("level", &level);
    auto link = std::make_shared<DirectLink>();
    link->hub = &hub;
    link->agent = &agent;
    link->connection = hub.agent_connected(PeerHello{"Direct", "d1", agent.schema(), 256}, link);
    const auto seq = hub.write(req({{"Direct", "level", 5.0}}));
    CHECK(status_of(hub, seq, "Direct") == TargetStatus::Queued);
}

TEST_CASE(control_hub_clients_transports_and_subscribers_on_many_threads)
{
    // Two clients write, a transport thread delivers and steps two peers, a subscriber reads:
    // every operation finishes Applied (run under ThreadSanitizer).
    Hub hub;
    FakePeer engine("Engine", "e1", hub), body("Body", "b1", hub);
    engine.connect();
    body.connect();
    auto sub = hub.subscribe(SubscriptionOptions{.capacity = 64});
    constexpr int kPerClient = 300;
    std::atomic<bool> stop{false};
    std::atomic<int> not_applied{0};
    std::thread reader([&] {
        while (!stop.load())
        {
            static_cast<void>(sub->poll(32, 1ms));
        }
    });
    std::thread transport([&] {
        for (auto t = 0ms; !stop.load(); t += 1ms)
        {
            engine.step(at(t));
            body.step(at(t));
        }
    });
    std::thread clients[2];
    for (auto& client : clients)
    {
        client = std::thread([&] {
            for (int i = 0; i < kPerClient; ++i)
            {
                const auto seq = hub.write(req({{"Engine", "level", static_cast<double>(i % 100)}, {"Body", "lamp", i % 2 == 0}}));
                const auto done = hub.wait_done(seq, scaled_timeout(10s));
                if (!done || done->targets.at(0).status != TargetStatus::Applied || done->targets.at(1).status != TargetStatus::Applied)
                {
                    ++not_applied;
                }
            }
        });
    }
    for (auto& client : clients)
    {
        client.join();
    }
    stop = true;
    transport.join();
    reader.join();
    CHECK_EQ(not_applied.load(), 0);
}

TEST_CASE(control_hub_reconnects_that_lost_results_do_not_pile_up)
{
    // The transport loses results on a breaking link, again and again. The agent's process lives
    // on; at each reconnect the hello lists what the agent still holds, so the rest is settled
    // (Unknown) and the peer never runs out of room.
    Hub hub;
    FakePeer engine("Engine", "e1", hub); // max_pending 4 in its hello
    engine.connect();
    for (int round = 0; round < 10; ++round)
    {
        const auto lost = hub.write(req({{"Engine", "level", 1.0}}));
        const auto kept = hub.write(req({{"Engine", "level", 2.0}}, at(1h)));
        engine.pump();
        engine.step(at(std::chrono::milliseconds(round * 10 + 1)), false); // applies `lost`; its result is not reported
        std::vector<CommandResult> dropped;
        engine.agent->drain_results(dropped); // ... and lost with the link
        hub.agent_disconnected(engine.connection);
        CHECK(status_of(hub, lost, "Engine") == TargetStatus::Disconnected);
        engine.connect(std::vector<std::uint64_t>{kept}); // the agent still holds `kept`
        CHECK(status_of(hub, lost, "Engine") == TargetStatus::Unknown);
        CHECK(status_of(hub, kept, "Engine") == TargetStatus::Queued); // the agent holds it
        engine.agent->finish(); // a fresh agent for the next round would be a new process; here we just cancel `kept`
        engine.report();
        CHECK(status_of(hub, kept, "Engine") == TargetStatus::Cancelled);
        engine.agent = std::make_unique<Agent>(AgentOptions{.sample_period = SimDuration::zero()});
        engine.agent->input("level", &engine.level);
        engine.agent->input("lamp", &engine.lamp);
        engine.agent->output("speed", &engine.speed);
    }
    CHECK(status_of(hub, hub.write(req({{"Engine", "lamp", true}})), "Engine") == TargetStatus::Sent);
}

TEST_CASE(control_hub_commands_on_a_replaced_connection_are_settled_by_its_disconnect)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    const auto old_connection = engine.connection;
    const auto in_flight = hub.write(req({{"Engine", "level", 1.0}})); // taken by the old link, never delivered
    engine.connect(); // the same process reconnects before the old link reports its end
    CHECK(status_of(hub, in_flight, "Engine") == TargetStatus::Sent);
    hub.agent_disconnected(old_connection);
    CHECK(status_of(hub, in_flight, "Engine") == TargetStatus::Unknown);
    CHECK(hub.peers().at(0).connected);
}

namespace {

/// A link that disconnects itself from inside send() and whose destructor calls the hub from
/// another thread and waits for it: it must not run under the hub's lock.
struct SelfDisconnectingLink final : AgentLink
{
    Hub* hub = nullptr;
    ConnectionId connection = 0;
    std::atomic<bool>* destroyed_ok = nullptr;
    bool send(const Command&) override
    {
        hub->agent_disconnected(connection);
        return true;
    }
    ~SelfDisconnectingLink() override
    {
        std::atomic<bool> done{false};
        std::thread other([&] {
            static_cast<void>(hub->peers());
            done = true;
        });
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(2s);
        while (!done.load() && std::chrono::steady_clock::now() < deadline)
        {
            std::this_thread::sleep_for(1ms);
        }
        *destroyed_ok = done.load();
        if (done.load())
        {
            other.join();
        }
        else
        {
            other.detach(); // the hub's lock is held: report it rather than hang
        }
    }
};

/// A slow link that records the order of the commands and whether two send() calls overlapped.
struct OrderLink final : AgentLink
{
    std::mutex mutex;
    std::vector<std::uint64_t> seqs;
    std::atomic<int> inside{0};
    std::atomic<bool> overlapped{false};
    bool send(const Command& command) override
    {
        if (inside.fetch_add(1) != 0)
        {
            overlapped = true;
        }
        std::this_thread::sleep_for(200us);
        {
            const std::lock_guard lock(mutex);
            seqs.push_back(command.seq);
        }
        inside.fetch_sub(1);
        return true;
    }
};

} // namespace

TEST_CASE(control_hub_releases_a_link_outside_its_lock)
{
    Hub hub;
    std::atomic<bool> destroyed_ok{false};
    {
        auto link = std::make_shared<SelfDisconnectingLink>();
        link->hub = &hub;
        link->destroyed_ok = &destroyed_ok;
        Agent agent;
        double level = 0.0;
        agent.input("level", &level);
        link->connection = hub.agent_connected(PeerHello{"Self", "s1", agent.schema(), 8}, link);
        link.reset(); // the hub holds the only reference
        const auto seq = hub.write(req({{"Self", "level", 1.0}}));
        CHECK(status_of(hub, seq, "Self") == TargetStatus::Unknown); // lost while being sent
    }
    CHECK(destroyed_ok.load());
}

TEST_CASE(control_hub_sends_to_a_peer_in_order_and_one_at_a_time)
{
    Hub hub;
    auto link = std::make_shared<OrderLink>();
    Agent agent;
    double level = 0.0;
    agent.input("level", &level);
    hub.agent_connected(PeerHello{"Slow", "s1", agent.schema(), 100000}, link);
    std::thread clients[3];
    for (auto& client : clients)
    {
        client = std::thread([&] {
            for (int i = 0; i < 100; ++i)
            {
                hub.write(req({{"Slow", "level", 1.0}}));
            }
        });
    }
    for (auto& client : clients)
    {
        client.join();
    }
    CHECK(!link->overlapped.load());
    CHECK_EQ(link->seqs.size(), std::size_t{300});
    CHECK(std::is_sorted(link->seqs.begin(), link->seqs.end()));
}

TEST_CASE(control_hub_tells_subscribers_about_a_forgotten_peer)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    engine.step(at(0ms));
    auto sub = hub.subscribe();
    hub.agent_disconnected(engine.connection);
    CHECK(hub.forget_peer("Engine"));
    const auto updates = sub->poll(0, 0ms);
    CHECK_EQ(updates.size(), std::size_t{1}); // the removal replaced the unread peer and its values
    const auto& p = std::get<PeerUpdate>(updates.at(0));
    CHECK(p.removed);
    CHECK(p.peer.participant == "Engine");
}

TEST_CASE(control_hub_a_full_subscription_drops_the_operation_that_changed_longest_ago)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub), body("Body", "b1", hub);
    engine.connect();
    body.connect();
    auto sub = hub.subscribe(SubscriptionOptions{.values = false, .events = false, .capacity = 2});
    static_cast<void>(sub->poll(0, 0ms)); // the peers
    const auto a = hub.write(req({{"Engine", "level", 1.0}}, at(1h)));
    const auto b = hub.write(req({{"Body", "level", 1.0}}, at(1h)));
    engine.pump(); // a changes again (Queued): b is now the one that changed longest ago
    const auto c = hub.write(req({{"Nobody", "x", 1.0}}));
    std::vector<std::uint64_t> seen;
    for (const auto& u : sub->poll(0, 0ms))
    {
        seen.push_back(std::get<OperationUpdate>(u).operation.seq);
    }
    CHECK((seen == std::vector<std::uint64_t>{a, c}));
    CHECK_EQ(sub->dropped(), std::uint64_t{1});
    static_cast<void>(b);
}

TEST_CASE(control_hub_a_subscription_leaves_out_the_operations_of_the_clients_it_names)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    auto every = hub.subscribe(SubscriptionOptions{.values = false, .events = false});
    // Room for one: what it leaves out neither takes room nor counts as dropped.
    auto without = hub.subscribe(
        SubscriptionOptions{.values = false, .events = false, .operation_clients_excluded = {"scenario", "other"}, .capacity = 1});
    static_cast<void>(every->poll(0, 0ms)); // the peers
    static_cast<void>(without->poll(0, 0ms));
    const auto from = [](std::string client) {
        auto request = req({{"Engine", "level", 1.0}}, at(1h));
        request.client = std::move(client);
        return request;
    };
    const auto a = hub.write(from("scenario"));
    const auto b = hub.write(from("test"));
    const auto c = hub.write(from("other"));
    engine.pump(); // each changes again (Queued)
    const auto seqs = [](const std::shared_ptr<Subscription>& sub) {
        std::vector<std::uint64_t> seen;
        for (const auto& u : sub->poll(0, 0ms))
        {
            seen.push_back(std::get<OperationUpdate>(u).operation.seq);
        }
        return seen;
    };
    CHECK((seqs(every) == std::vector<std::uint64_t>{a, b, c}));
    CHECK((seqs(without) == std::vector<std::uint64_t>{b}));
    CHECK_EQ(without->dropped(), std::uint64_t{0});
    CHECK_EQ(every->dropped(), std::uint64_t{0});
}

namespace {

/// A link whose send() lets the peer restart (a new incarnation connects) while it sends.
struct RestartingLink final : AgentLink
{
    Hub* hub = nullptr;
    std::shared_ptr<AgentLink> next;
    std::vector<VariableInfo> schema;
    bool restarted = false;
    bool send(const Command&) override
    {
        if (!restarted)
        {
            restarted = true;
            hub->agent_connected(PeerHello{"Peer", "p2", schema, 8}, next);
        }
        return true;
    }
};

struct CountingLink final : AgentLink
{
    std::atomic<int> sent{0};
    bool send(const Command&) override
    {
        ++sent;
        return true;
    }
};

} // namespace

TEST_CASE(control_hub_a_restart_during_send_does_not_stall_the_peer)
{
    Hub hub;
    Agent agent;
    double level = 0.0;
    agent.input("level", &level);
    auto next = std::make_shared<CountingLink>();
    auto first = std::make_shared<RestartingLink>();
    first->hub = &hub;
    first->next = next;
    first->schema = agent.schema();
    hub.agent_connected(PeerHello{"Peer", "p1", agent.schema(), 8}, first);
    const auto s1 = hub.write(req({{"Peer", "level", 1.0}})); // the peer restarts while this is sent
    CHECK(status_of(hub, s1, "Peer") == TargetStatus::Unknown);
    for (int i = 0; i < 4; ++i)
    {
        const auto s = hub.write(req({{"Peer", "level", 2.0}}));
        CHECK(status_of(hub, s, "Peer") == TargetStatus::Sent);
    }
    CHECK_EQ(next->sent.load(), 4); // the new incarnation's link got them
}

TEST_CASE(control_hub_open_seqs_survive_the_end_of_the_old_connection)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    const auto old_connection = engine.connection;
    const auto s1 = hub.write(req({{"Engine", "level", 1.0}}, at(10ms)));
    // The agent queues it, but its SubmitResult is lost with the old connection.
    {
        std::deque<Command> commands;
        const std::lock_guard lock(engine.link->mutex);
        commands.swap(engine.link->queue);
        CHECK(engine.agent->submit(commands.at(0)).status == SubmitStatus::Queued);
    }
    engine.connect(std::vector<std::uint64_t>{s1}); // the agent says it holds s1
    CHECK(status_of(hub, s1, "Engine") == TargetStatus::Queued);
    hub.agent_disconnected(old_connection); // the old connection's end arrives late
    CHECK(status_of(hub, s1, "Engine") == TargetStatus::Queued);
    engine.step(at(10ms)); // applies it; the result comes on the new connection
    CHECK(status_of(hub, s1, "Engine") == TargetStatus::Applied);
}

TEST_CASE(control_hub_the_end_of_an_agent_settles_what_is_open_for_it)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    FakePeer brake("Brake", "b1", hub);
    engine.connect();
    brake.connect();
    const auto queued = hub.write(req({{"Engine", "level", 1.0}, {"Brake", "level", 1.0}}, at(20ms)));
    engine.pump();
    brake.pump();
    const auto unsent = hub.write(req({{"Engine", "level", 2.0}}, at(30ms))); // handed to the link, not queued
    const auto done = hub.write(req({{"Engine", "lamp", true}}));
    engine.step(at(10ms));
    CHECK(status_of(hub, done, "Engine") == TargetStatus::Applied);

    // The transport knows that this incarnation will not come back: nothing stays open for it.
    hub.agent_ended(engine.connection, "the participant left");
    CHECK(status_of(hub, queued, "Engine") == TargetStatus::Unknown);
    CHECK(target(*hub.operation(queued), "Engine").reason == "the participant left");
    CHECK(status_of(hub, unsent, "Engine") == TargetStatus::Unknown);
    CHECK(status_of(hub, done, "Engine") == TargetStatus::Applied); // what was final stays
    CHECK(status_of(hub, queued, "Brake") == TargetStatus::Queued); // the others are not touched
    CHECK(!hub.operation(queued)->done());
    for (const auto& peer : hub.peers())
    {
        CHECK_EQ(peer.connected, peer.participant == "Brake");
    }
    // A waiter gets its answer.
    CHECK(hub.wait_done(unsent, 0ms).has_value());
    // A result that still arrives changes nothing; a second end neither.
    hub.agent_result(engine.connection, CommandResult{queued, CommandStatus::Applied, at(20ms), false, {}});
    hub.agent_ended(engine.connection, "again");
    CHECK(status_of(hub, queued, "Engine") == TargetStatus::Unknown);
    CHECK(target(*hub.operation(queued), "Engine").reason == "the participant left");

    // The end of a connection that another connection of the same incarnation has replaced
    // settles nothing of the new one.
    const auto old_connection = brake.connection;
    brake.connect(std::vector<std::uint64_t>{queued});
    hub.agent_ended(old_connection, "the old connection ended");
    CHECK(status_of(hub, queued, "Brake") == TargetStatus::Queued);
    CHECK(hub.peers().at(0).connected);
    hub.agent_ended(brake.connection, "gone");
    CHECK(status_of(hub, queued, "Brake") == TargetStatus::Unknown);
    CHECK(hub.operation(queued)->done());
}

TEST_CASE(control_hub_reads_the_latest_values_of_several_peers_in_one_look)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    FakePeer body("Body", "b1", hub);
    FakePeer quiet("Quiet", "q1", hub);
    engine.connect();
    body.connect();
    quiet.connect();
    engine.step(at(20ms));
    body.step(at(30ms));

    // Without names: every peer, by name; a peer without a sample has its incarnation only.
    const auto all = hub.latest_of({});
    CHECK_EQ(all.size(), std::size_t{3});
    CHECK(all[0].participant == "Body" && all[0].incarnation == "b1");
    CHECK(all[1].participant == "Engine" && all[1].incarnation == "e1");
    CHECK(all[2].participant == "Quiet" && all[2].incarnation == "q1" && all[2].snapshot == nullptr);
    CHECK(all[0].snapshot != nullptr && all[0].snapshot->time == at(30ms));
    CHECK(all[1].snapshot != nullptr && all[1].snapshot->time == at(20ms));
    CHECK(all[1].snapshot == hub.latest("Engine")); // the sample itself, not a copy

    // With names: in the order given, a name once, and an entry for a name the hub does not know.
    const auto some = hub.latest_of({"Engine", "Nobody", "Engine", "Body"});
    CHECK_EQ(some.size(), std::size_t{3});
    CHECK(some[0].participant == "Engine" && some[0].incarnation == "e1" && some[0].snapshot != nullptr);
    CHECK(some[1].participant == "Nobody" && some[1].incarnation.empty() && some[1].snapshot == nullptr);
    CHECK(some[2].participant == "Body" && some[2].snapshot != nullptr);

    // none_after(): a sample at the time is not after it; a missing sample is none.
    CHECK(none_after(all, at(30ms)));
    CHECK(!none_after(all, at(30ms) - SimDuration{1}));
    CHECK(none_after(some, at(31ms)));
    CHECK(!none_after(some, at(25ms))); // Body's
    CHECK(none_after(hub.latest_of({"Engine", "Quiet", "Nobody"}), at(20ms)));
    CHECK(none_after({}, SimTime{}));
}

TEST_CASE(control_hub_readers_that_never_read_change_nothing_for_the_tap_and_the_writer)
{
    // The same steps and writes on a hub nobody reads and on one with many subscriptions that
    // are never polled (the smallest queues): the tap gets the same samples in the same order,
    // the writes get the same numbers and results, and no call of the agent side waits.
    const auto run = [](std::size_t readers, std::vector<std::string>& seen, std::vector<std::string>& results,
                        std::uint64_t& dropped) {
        Hub hub(HubOptions{.first_seq = 100});
        FakePeer engine("Engine", "e1", hub);
        FakePeer body("Body", "b1", hub);
        engine.connect();
        body.connect();
        hub.set_values_tap([&seen](const std::string& participant, const std::string&, const std::shared_ptr<const Snapshot>& sample) {
            seen.push_back(participant + "@" + std::to_string(sample->time.time_since_epoch().count() / 1'000'000) + "#" +
                           std::to_string(sample->sequence));
        });
        std::vector<std::shared_ptr<Subscription>> stuck;
        for (std::size_t i = 0; i < readers; ++i)
        {
            stuck.push_back(hub.subscribe(SubscriptionOptions{.capacity = 1 + i % 3}));
        }
        for (int i = 1; i <= 200; ++i)
        {
            const SimTime now = at(10ms * i);
            const auto seq = hub.write(OperationRequest{{PeerWrite{"Engine", "level", static_cast<double>(i % 100)}}, now});
            engine.step(now);
            if (i % 2 == 0)
            {
                body.step(now);
            }
            const auto op = hub.operation(seq);
            results.push_back(std::to_string(seq) + ":" + (op ? std::to_string(static_cast<int>(op->targets.at(0).status)) : "?") + "@" +
                              (op && op->targets.at(0).applied_at
                                   ? std::to_string(op->targets.at(0).applied_at->time_since_epoch().count()) : "-"));
        }
        hub.set_values_tap({});
        for (const auto& sub : stuck)
        {
            dropped += sub->dropped();
            // What a reader that never read holds is bounded: the peers, one sample each, and
            // its capacity of operations.
            CHECK(sub->poll(0, 0ms).size() <= std::size_t{2 + 2 + 3});
        }
    };
    std::vector<std::string> seenAlone, seenRead, resultsAlone, resultsRead;
    std::uint64_t droppedAlone = 0, droppedRead = 0;
    run(0, seenAlone, resultsAlone, droppedAlone);
    run(64, seenRead, resultsRead, droppedRead);
    CHECK_EQ(seenAlone.size(), std::size_t{300});
    CHECK(seenRead == seenAlone);
    CHECK(resultsRead == resultsAlone);
    CHECK(resultsAlone.front().rfind("100:", 0) == 0);
    CHECK(droppedRead > 0); // the readers lost updates; the hub did not wait for them
}

TEST_CASE(control_hub_tap_sees_every_sample_in_order_until_it_is_taken_away)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    FakePeer body("Body", "b1", hub);
    engine.connect();
    body.connect();
    std::vector<std::string> seen;
    hub.set_values_tap([&seen](const std::string& participant, const std::string& incarnation,
                               const std::shared_ptr<const Snapshot>& sample) {
        seen.push_back(participant + "/" + incarnation + "@" + std::to_string(sample->time.time_since_epoch().count() / 1'000'000));
    });
    // A subscription keeps only the latest sample per peer; the tap gets each one.
    const auto subscription = hub.subscribe();
    engine.step(at(10ms));
    engine.step(at(20ms));
    body.step(at(20ms));
    engine.step(at(30ms));
    CHECK_EQ(seen.size(), std::size_t{4});
    CHECK(seen == (std::vector<std::string>{"Engine/e1@10", "Engine/e1@20", "Body/b1@20", "Engine/e1@30"}));
    hub.set_values_tap({});
    engine.step(at(40ms));
    CHECK_EQ(seen.size(), std::size_t{4});
}

TEST_CASE(control_hub_events_tap_sees_batches_and_agent_dropped_until_cleared)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    FakePeer body("Body", "b1", hub);
    engine.connect();
    body.connect();
    const auto sub = hub.subscribe();
    (void)sub->poll(0, 0ms); // clear initial peer updates

    struct SeenBatch
    {
        std::string participant;
        std::string incarnation;
        std::vector<std::string> texts;
        std::uint64_t dropped = 0;
    };
    std::vector<SeenBatch> seen;
    hub.set_events_tap([&seen](const std::string& participant, const std::string& incarnation,
                               std::span<const Event> events, std::uint64_t agent_dropped) {
        SeenBatch b;
        b.participant = participant;
        b.incarnation = incarnation;
        b.dropped = agent_dropped;
        for (const auto& ev : events)
        {
            b.texts.push_back(std::to_string(ev.time.time_since_epoch().count() / 1'000'000) + ":" + ev.text);
        }
        seen.push_back(std::move(b));
    });

    const ConnectionId oldConn = engine.connection;
    hub.agent_events(engine.connection,
                     {Event{at(10ms), EventLevel::Info, "started"}, Event{at(20ms), EventLevel::Warning, "warm"}}, 3);
    hub.agent_events(body.connection, {}, 5); // agent_dropped-only batch is still delivered to tap
    hub.agent_events(body.connection, {}, 0); // empty no-op batch is skipped

    CHECK_EQ(seen.size(), std::size_t{2});
    CHECK(seen[0].participant == "Engine");
    CHECK(seen[0].incarnation == "e1");
    CHECK((seen[0].texts == std::vector<std::string>{"10:started", "20:warm"}));
    CHECK_EQ(seen[0].dropped, std::uint64_t{3});
    CHECK(seen[1].participant == "Body");
    CHECK(seen[1].incarnation == "b1");
    CHECK(seen[1].texts.empty());
    CHECK_EQ(seen[1].dropped, std::uint64_t{5});

    // Subscribers still receive events identically.
    const auto updates = sub->poll(0, 0ms);
    CHECK_EQ(updates.size(), std::size_t{2});

    // Stale/replaced connection's events are ignored by the tap.
    FakePeer engine2("Engine", "e2", hub);
    engine2.connect();
    hub.agent_events(oldConn, {Event{at(30ms), EventLevel::Error, "stale"}}, 1);
    CHECK_EQ(seen.size(), std::size_t{2});

    // Clearing the tap stops delivery cleanly.
    hub.set_events_tap({});
    hub.agent_events(engine2.connection, {Event{at(40ms), EventLevel::Info, "after clear"}}, 2);
    CHECK_EQ(seen.size(), std::size_t{2});
}

namespace {

/// A peer that is a schema and a link, without an agent: the test says what its agent answers.
/// Its variables: the inputs "level" and "lamp", the parameter "gain" and the output "speed".
struct ScriptedPeer
{
    Hub& hub;
    std::string name;
    std::shared_ptr<FakePeer::Link> link = std::make_shared<FakePeer::Link>();
    ConnectionId connection = 0;

    ScriptedPeer(Hub& h, std::string n) : hub(h), name(std::move(n))
    {
        const auto variable = [](const char* variable_name, ValueType type, Causality causality) {
            VariableInfo v;
            v.name = variable_name;
            v.type = type;
            v.causality = causality;
            return v;
        };
        PeerHello hello{name, "i1",
                        {variable("level", ValueType::Real, Causality::Input), variable("lamp", ValueType::Bool, Causality::Input),
                         variable("gain", ValueType::Real, Causality::Parameter),
                         variable("speed", ValueType::Real, Causality::Output)},
                        64};
        connection = hub.agent_connected(std::move(hello), link);
    }

    /// Writes `names` (in this order, a value that fits each) as one command for the next step.
    std::uint64_t write(const std::vector<std::string>& names)
    {
        std::vector<PeerWrite> writes;
        for (const auto& variable : names)
        {
            writes.push_back({name, variable, variable == "lamp" ? Value{true} : Value{1.0}});
        }
        return hub.write(req(std::move(writes)));
    }
    void submitted(std::uint64_t seq, SubmitResult result) { hub.agent_submitted(connection, seq, result); }
    void queued(std::uint64_t seq) { submitted(seq, SubmitResult{SubmitStatus::Queued, {}}); }
    void result(std::uint64_t seq, CommandStatus status, std::string reason, std::optional<std::uint32_t> applied_writes)
    {
        hub.agent_result(connection, CommandResult{seq, status, std::nullopt, false, std::move(reason), applied_writes});
    }
    [[nodiscard]] TargetResult target(std::uint64_t seq) const { return ::target(*hub.operation(seq), name); }
};

using Count = std::optional<std::uint32_t>;
const Count kNone = std::nullopt;

/// The status and the two numbers of a target, as text: a difference shows all three.
std::string counts(const TargetResult& t)
{
    static const char* const kNames[] = {"Sent",     "Queued",    "Disconnected", "Applied", "Late",
                                         "Rejected", "Cancelled", "Invalid",      "Busy",    "Unknown"};
    const auto text = [](const Count& c) { return c ? std::to_string(*c) : std::string("-"); };
    return std::string(kNames[static_cast<std::size_t>(t.status)]) + " applied " + text(t.applied_writes) + " failed " +
           text(t.failed_write);
}

} // namespace

// TargetResult::applied_writes and failed_write for every status, with an agent that says them.
TEST_CASE(control_hub_says_how_many_writes_took_effect_and_which_one_was_refused)
{
    Hub hub;
    ScriptedPeer peer(hub, "Engine");
    const std::vector<std::string> three{"level", "lamp", "level"}; // a variable twice: the positions say which

    // Nothing is known while the command is on its way or queued.
    std::uint64_t seq = peer.write(three);
    CHECK(counts(peer.target(seq)) == "Sent applied - failed -");
    peer.queued(seq);
    CHECK(counts(peer.target(seq)) == "Queued applied - failed -");
    // Applied: all of them, whatever the agent's number is.
    peer.result(seq, CommandStatus::Applied, "", kNone);
    CHECK(counts(peer.target(seq)) == "Applied applied 3 failed -");
    // Late and Cancelled: none.
    seq = peer.write(three);
    peer.queued(seq);
    peer.result(seq, CommandStatus::Late, "its time had passed", Count{0});
    CHECK(counts(peer.target(seq)) == "Late applied 0 failed -");
    seq = peer.write(three);
    peer.queued(seq);
    peer.result(seq, CommandStatus::Cancelled, "", Count{0});
    CHECK(counts(peer.target(seq)) == "Cancelled applied 0 failed -");

    // Rejected: the setter of the write at the agent's number threw, the ones before it took
    // effect. The second "level" is not confused with the first.
    seq = peer.write(three);
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "level: a setter threw: no", Count{2});
    CHECK(counts(peer.target(seq)) == "Rejected applied 2 failed 2");
    seq = peer.write(three);
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "level: a setter threw: no", Count{0});
    CHECK(counts(peer.target(seq)) == "Rejected applied 0 failed 0");
    // The reason is not read: a name in it changes nothing.
    seq = peer.write(three);
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "lamp: a setter threw: no", Count{2});
    CHECK(counts(peer.target(seq)) == "Rejected applied 2 failed 2");
    // A number the command does not have is not believed: more writes than there are.
    seq = peer.write(three);
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "level: a setter threw: no", Count{4});
    CHECK(counts(peer.target(seq)) == "Rejected applied - failed -");
    // All of them and yet rejected: not believed either (a rejected command has a write that did
    // not take effect), and no write is the one.
    seq = peer.write(three);
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "odd", Count{3});
    CHECK(counts(peer.target(seq)) == "Rejected applied - failed -");
    // A parameter and an input in one command, after the first step: nothing was applied, and no
    // setter was called, so no write is the one. With the parameter alone it is that write.
    seq = peer.write({"level", "gain"});
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "a parameter is writable only before the first step", Count{0});
    CHECK(counts(peer.target(seq)) == "Rejected applied 0 failed -");
    seq = peer.write({"gain"});
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "a parameter is writable only before the first step", Count{0});
    CHECK(counts(peer.target(seq)) == "Rejected applied 0 failed 0");
    // An agent that says nothing (a transport of its own that leaves the number out): only a
    // command of one write is known, and the reason is not read for a name.
    seq = peer.write(three);
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "level: a setter threw: no", kNone);
    CHECK(counts(peer.target(seq)) == "Rejected applied - failed -");
    seq = peer.write({"lamp"});
    peer.queued(seq);
    peer.result(seq, CommandStatus::Rejected, "lamp: a setter threw: no", kNone);
    CHECK(counts(peer.target(seq)) == "Rejected applied 0 failed 0");

    // Invalid, refused by the agent's check: none applied, and the write the agent names.
    seq = peer.write(three);
    peer.submitted(seq, SubmitResult{SubmitStatus::Invalid, "level: out of range", Count{2}});
    CHECK(counts(peer.target(seq)) == "Invalid applied 0 failed 2");
    seq = peer.write(three);
    peer.submitted(seq, SubmitResult{SubmitStatus::Invalid, "level: out of range", Count{3}}); // not a write of the command
    CHECK(counts(peer.target(seq)) == "Invalid applied 0 failed -");
    seq = peer.write(three);
    peer.submitted(seq, SubmitResult{SubmitStatus::Invalid, "level: out of range", kNone}); // the reason is not read
    CHECK(counts(peer.target(seq)) == "Invalid applied 0 failed -");
    // Busy, said by the agent.
    seq = peer.write(three);
    peer.submitted(seq, SubmitResult{SubmitStatus::Busy, "full"});
    CHECK(counts(peer.target(seq)) == "Busy applied 0 failed -");

    // Invalid, refused by the hub's own check: the write at which it stopped.
    CHECK(counts(peer.target(peer.write({"level", "lamp", "speed", "nope"}))) == "Invalid applied 0 failed 2"); // an output
    CHECK(counts(peer.target(peer.write({"nope", "level"}))) == "Invalid applied 0 failed 0");                 // unknown
    // ... or the command as a whole: no write is the one.
    CHECK(counts(::target(*hub.operation(hub.write(req({{"Nobody", "level", 1.0}}))), "Nobody")) == "Invalid applied 0 failed -");
    peer.link->up = false;
    CHECK(counts(peer.target(peer.write(three))) == "Invalid applied 0 failed -"); // the link refused it
    peer.link->up = true;

    // No result will come: not known.
    seq = peer.write(three);
    peer.queued(seq);
    hub.agent_disconnected(peer.connection);
    CHECK(counts(peer.target(seq)) == "Disconnected applied - failed -");
    CHECK(hub.forget_peer("Engine"));
    CHECK(counts(peer.target(seq)) == "Unknown applied - failed -");
}

// The same with a variable map: the positions are those of the request, whatever the names are.
TEST_CASE(control_hub_positions_of_writes_do_not_depend_on_the_variable_map)
{
    Hub hub;
    hub.set_variable_map("Engine", VariableMap{VariableMapping{.name = "throttle", .from = "level"}});
    ScriptedPeer peer(hub, "Engine");
    std::uint64_t seq = peer.write({"lamp", "throttle"});
    peer.submitted(seq, SubmitResult{SubmitStatus::Invalid, "level: out of range", Count{1}});
    CHECK(counts(peer.target(seq)) == "Invalid applied 0 failed 1");
    CHECK(peer.target(seq).reason == "throttle (the executable's level): out of range");
    // The executable's name is not a name to write under the map: the hub's check stops there.
    CHECK(counts(peer.target(peer.write({"lamp", "level"}))) == "Invalid applied 0 failed 1");
}

namespace {

/// The AvailabilityUpdates among `updates`, in order.
std::vector<AvailabilityUpdate> availability_of(const std::vector<Update>& updates)
{
    std::vector<AvailabilityUpdate> out;
    for (const auto& u : updates)
    {
        if (const auto* a = std::get_if<AvailabilityUpdate>(&u))
        {
            out.push_back(*a);
        }
    }
    return out;
}

using States = std::vector<Availability>;

} // namespace

TEST_CASE(control_hub_passes_the_availability_on_and_decides_nothing_by_it)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub, 256, true), body("Body", "b1", hub);
    auto plain = hub.subscribe();
    auto sub = hub.subscribe(SubscriptionOptions{.availability = true});
    engine.connect();
    body.connect();
    // The peers first, then the availability of the one that reports, as declared.
    auto updates = sub->poll(0, 0ms);
    CHECK_EQ(updates.size(), std::size_t{3});
    CHECK(std::holds_alternative<PeerUpdate>(updates.at(0)));
    CHECK(std::holds_alternative<PeerUpdate>(updates.at(1)));
    auto got = availability_of(updates);
    CHECK_EQ(got.size(), std::size_t{1});
    CHECK(got.at(0).peer == "Engine");
    CHECK(got.at(0).incarnation == "e1");
    CHECK(got.at(0).states == (States{Availability::Unknown, Availability::Active, Availability::Inactive}));

    // A write to an Inactive variable is routed and applied as any other.
    engine.step(at(0ms));
    engine.agent->set_availability("level", Availability::Inactive);
    engine.report_availability();
    const auto seq = hub.write(req({{"Engine", "level", 40.0}}));
    engine.step(at(10ms));
    CHECK(status_of(hub, seq, "Engine") == TargetStatus::Applied);
    CHECK_EQ(engine.level, 40.0);
    got = availability_of(sub->poll(0, 0ms));
    CHECK_EQ(got.size(), std::size_t{1});
    CHECK(got.at(0).states == (States{Availability::Inactive, Availability::Active, Availability::Inactive}));

    // A subscriber that does not read keeps the latest per peer, and drops nothing.
    for (int i = 0; i < 100; ++i)
    {
        engine.agent->set_availability("level", i % 2 == 0 ? Availability::Active : Availability::Inactive);
        engine.agent->set_availability("speed", Availability::Active);
        engine.report_availability();
    }
    got = availability_of(sub->poll(0, 0ms));
    CHECK_EQ(got.size(), std::size_t{1});
    CHECK(got.at(0).states == (States{Availability::Inactive, Availability::Active, Availability::Active}));
    CHECK_EQ(sub->dropped(), std::uint64_t{0});

    // Ignored: an older version, the same states again, a list of another size, another connection.
    const std::uint64_t now = engine.agent->availability_version();
    const States other{Availability::Unknown, Availability::Unknown, Availability::Unknown};
    hub.agent_availability(engine.connection, at(10ms), now - 1, other);
    hub.agent_availability(engine.connection, at(10ms), now, got.at(0).states);
    hub.agent_availability(engine.connection, at(10ms), now + 1, States{Availability::Unknown});
    hub.agent_availability(engine.connection + 100, at(10ms), now + 1, other);
    hub.agent_availability(body.connection, at(10ms), 1, other); // nothing of Body reports
    CHECK(availability_of(sub->poll(0, 0ms)).empty());
    // A new subscription begins with what the hub has now.
    got = availability_of(hub.subscribe(SubscriptionOptions{.availability = true})->poll(0, 0ms));
    CHECK_EQ(got.size(), std::size_t{1});
    CHECK(got.at(0).states == (States{Availability::Inactive, Availability::Active, Availability::Active}));

    // Not asked for: none.
    CHECK(availability_of(plain->poll(0, 0ms)).empty());
}

TEST_CASE(control_hub_a_new_incarnation_starts_from_the_declared_availability)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub, 256, true);
    engine.connect();
    engine.step(at(0ms));
    engine.agent->set_availability("level", Availability::Active);
    engine.agent->set_availability("speed", Availability::Active);
    engine.report_availability();
    auto sub = hub.subscribe(SubscriptionOptions{.availability = true});
    // The same process again keeps its states.
    engine.connect();
    auto got = availability_of(sub->poll(0, 0ms));
    CHECK_EQ(got.size(), std::size_t{1});
    CHECK(got.at(0).states == (States{Availability::Active, Availability::Active, Availability::Active}));
    engine.agent->set_availability("level", Availability::Inactive);
    engine.report_availability(); // unread when the peer restarts

    // Another process: what the subscription held of the one before is replaced by the declared
    // states of the new one, and what the old connection says is ignored.
    FakePeer restarted("Engine", "e2", hub, 256, true);
    restarted.connect();
    engine.report_availability();
    got = availability_of(sub->poll(0, 0ms));
    CHECK_EQ(got.size(), std::size_t{1});
    CHECK(got.at(0).incarnation == "e2");
    CHECK(got.at(0).states == (States{Availability::Unknown, Availability::Active, Availability::Inactive}));
    // The new process counts its versions from 0 again.
    restarted.step(at(0ms));
    restarted.agent->set_availability("speed", Availability::Active);
    restarted.report_availability();
    got = availability_of(sub->poll(0, 0ms));
    CHECK_EQ(got.size(), std::size_t{1});
    CHECK(got.at(0).states == (States{Availability::Unknown, Availability::Active, Availability::Active}));
    // A forgotten peer takes its availability with it.
    restarted.agent->set_availability("speed", Availability::Inactive);
    restarted.report_availability();
    hub.agent_disconnected(restarted.connection);
    hub.forget_peer("Engine");
    CHECK(availability_of(sub->poll(0, 0ms)).empty());
}

TEST_CASE(control_hub_availability_follows_the_variable_map_by_position)
{
    Hub hub;
    hub.set_variable_map("Engine", VariableMap{VariableMapping{.name = "throttle", .from = "level"},
                                               VariableMapping{.name = "aa.speed", .from = "speed"}});
    FakePeer engine("Engine", "e1", hub, 256, true);
    engine.connect();
    auto sub = hub.subscribe(SubscriptionOptions{.availability = true});
    const auto updates = sub->poll(0, 0ms);
    const auto got = availability_of(updates);
    CHECK_EQ(got.size(), std::size_t{1});
    const PeerInfo& seen = std::get<PeerUpdate>(updates.at(0)).peer;
    CHECK_EQ(seen.schema.size(), got.at(0).states.size());
    CHECK(seen.schema.at(0).name == "throttle");
    CHECK(seen.schema.at(0).availability == std::optional(Availability::Unknown));
    CHECK(got.at(0).states.at(0) == Availability::Unknown);
    CHECK(seen.schema.at(2).name == "aa.speed");
    CHECK(got.at(0).states.at(2) == Availability::Inactive);
}

namespace {

/// The number of `peer`'s commands in flight, computed from the public view only: the targets
/// that are not final in the operations that are not done. `open` holds the seqs that were not
/// done when last looked at (an operation that is gone had finished).
std::size_t in_flight(Hub& hub, std::vector<std::uint64_t>& open, const std::string& peer)
{
    std::size_t n = 0;
    std::vector<std::uint64_t> still;
    for (const auto seq : open)
    {
        const auto op = hub.operation(seq);
        CHECK(op.has_value()); // an operation that was not done is never forgotten
        if (!op || op->done())
        {
            continue;
        }
        still.push_back(seq);
        for (const auto& t : op->targets)
        {
            n += t.peer == peer && !is_final(t.status) ? 1 : 0;
        }
    }
    open = std::move(still);
    return n;
}

bool is_connected(Hub& hub, const std::string& peer)
{
    for (const auto& p : hub.peers())
    {
        if (p.participant == peer)
        {
            return p.connected;
        }
    }
    return false;
}

/// Writes four commands to Engine (its limit), so that the next one is turned away.
std::vector<std::uint64_t> fill_to_the_limit(Hub& hub)
{
    std::vector<std::uint64_t> seqs;
    for (int i = 0; i < 4; ++i)
    {
        seqs.push_back(hub.write(req({{"Engine", "level", 1.0 + i}}, at(1s))));
        CHECK(status_of(hub, seqs.back(), "Engine") == TargetStatus::Sent);
    }
    return seqs;
}

TargetStatus next_write(Hub& hub)
{
    return status_of(hub, hub.write(req({{"Engine", "lamp", true}}, at(2s))), "Engine");
}

} // namespace

TEST_CASE(control_hub_busy_decision_equals_the_count_of_open_targets_in_any_sequence)
{
    // Whatever happened before (answers, refusals, a failing link, disconnects, reconnects,
    // restarts, an ended agent, a forgotten peer, the oldest finished operations dropped), a write
    // is turned away as Busy exactly when the peer has max_pending targets that are not final in
    // operations that are not done.
    std::mt19937_64 rng(20261119);
    Hub hub(HubOptions{.max_operations = 8});
    const std::vector<std::string> names{"Engine", "Body"};
    std::vector<std::unique_ptr<FakePeer>> peers;
    std::vector<int> incarnation(2, 1);
    for (std::size_t i = 0; i < 2; ++i)
    {
        peers.push_back(std::make_unique<FakePeer>(names[i], names[i] + "1", hub));
        peers[i]->connect();
    }
    std::vector<std::uint64_t> open;
    SimDuration now = 0ms;
    std::size_t busy = 0, not_busy = 0;
    const auto roll = [&](std::uint64_t n) { return static_cast<std::size_t>(rng() % n); };

    // A reconnect of the same process: half of them list what the agent still holds (a random
    // part of this peer's operations that are open), the others do not list.
    const auto reconnect = [&](FakePeer& p) {
        p.link->up = true;
        if (roll(2) == 0)
        {
            p.connect();
            return;
        }
        std::vector<std::uint64_t> held;
        for (const auto seq : open)
        {
            const auto op = hub.operation(seq);
            const bool mine = op && std::any_of(op->targets.begin(), op->targets.end(), [&](const TargetResult& t) { return t.peer == p.name; });
            if (mine && roll(2) == 0)
            {
                held.push_back(seq);
            }
        }
        p.connect(std::move(held));
    };

    for (int iteration = 0; iteration < 4000; ++iteration)
    {
        static_cast<void>(in_flight(hub, open, "Engine")); // looks at every open operation once per step
        const auto which = roll(2);
        auto& peer = *peers[which];
        const auto action = roll(14);
        if (action < 7) // a write to one peer or to both; sometimes with a value out of range
        {
            const bool bad = roll(8) == 0;
            std::vector<PeerWrite> writes;
            for (std::size_t i = 0; i < 2; ++i)
            {
                if (i == which || roll(4) == 0)
                {
                    const bool lamp = roll(2) == 0;
                    writes.push_back({names[i], lamp ? "lamp" : "level", lamp ? Value{true} : Value{bad ? 500.0 : 50.0}});
                }
            }
            std::vector<std::size_t> before;
            std::vector<bool> connected;
            for (const auto& w : writes)
            {
                before.push_back(in_flight(hub, open, w.peer));
                connected.push_back(is_connected(hub, w.peer));
            }
            const auto when = roll(3) == 0 ? std::optional<SimTime>{} : std::optional<SimTime>(at(now + std::chrono::milliseconds(roll(60))));
            const auto seq = hub.write(req(writes, when));
            open.push_back(seq);
            const auto result = *hub.operation(seq);
            for (std::size_t i = 0; i < writes.size(); ++i)
            {
                const auto status = target(result, writes[i].peer).status;
                if (status == TargetStatus::Busy)
                {
                    CHECK(before[i] >= 4);
                    ++busy;
                }
                else if (connected[i])
                {
                    CHECK(before[i] < 4); // nothing else turns it away
                    ++not_busy;
                }
            }
        }
        else if (action < 9) // the transport delivers, the agent steps and answers
        {
            now += 10ms;
            peer.step(at(now), roll(4) != 0);
        }
        else if (action == 9) // the link fails for a while, or works again
        {
            peer.link->up = roll(2) == 0;
        }
        else if (action == 10) // the connection is lost; the same process may come back
        {
            hub.agent_disconnected(peer.connection);
            if (roll(2) == 0)
            {
                reconnect(peer);
            }
        }
        else if (action == 11) // a restart: another incarnation
        {
            peers[which] = std::make_unique<FakePeer>(names[which], names[which] + std::to_string(++incarnation[which]), hub);
            peers[which]->connect();
        }
        else if (action == 12) // the agent ends, and perhaps connects again
        {
            hub.agent_ended(peer.connection, "ended in the test");
            if (roll(2) == 0)
            {
                reconnect(peer);
            }
        }
        else // the peer is forgotten, and perhaps comes back
        {
            hub.agent_disconnected(peer.connection);
            hub.forget_peer(peer.name);
            if (roll(2) == 0)
            {
                reconnect(peer);
            }
        }
    }
    // Both outcomes must have been reached many times, or the run proves nothing.
    CHECK(busy > 50);
    CHECK(not_busy > 200);
}

TEST_CASE(control_hub_open_commands_free_up_on_every_way_an_operation_ends)
{
    // (a) the agent answers
    {
        Hub hub;
        FakePeer engine("Engine", "e1", hub);
        engine.connect();
        static_cast<void>(fill_to_the_limit(hub));
        CHECK(next_write(hub) == TargetStatus::Busy);
        for (int i = 0; i < 5; ++i)
        {
            engine.step(at(1s + std::chrono::milliseconds(i)));
        }
        CHECK(next_write(hub) == TargetStatus::Sent);
    }
    // (b) the agent turns commands away (it holds one at a time)
    {
        Hub hub;
        FakePeer engine("Engine", "e1", hub, 1);
        engine.connect();
        static_cast<void>(fill_to_the_limit(hub));
        CHECK(next_write(hub) == TargetStatus::Busy);
        engine.pump();
        CHECK(next_write(hub) == TargetStatus::Sent); // three of the four were refused by the agent
        CHECK(next_write(hub) == TargetStatus::Sent);
        CHECK(next_write(hub) == TargetStatus::Sent);
        CHECK(next_write(hub) == TargetStatus::Busy);
    }
    // (c) a disconnect keeps them open; after the reconnect the results free them
    {
        Hub hub;
        FakePeer engine("Engine", "e1", hub);
        engine.connect();
        static_cast<void>(fill_to_the_limit(hub));
        engine.pump();
        hub.agent_disconnected(engine.connection);
        engine.connect();
        CHECK(next_write(hub) == TargetStatus::Busy);
        for (int i = 0; i < 5; ++i)
        {
            engine.step(at(1s + std::chrono::milliseconds(i)));
        }
        CHECK(next_write(hub) == TargetStatus::Sent);
    }
    // (d) a restart settles them
    {
        Hub hub;
        FakePeer engine("Engine", "e1", hub);
        engine.connect();
        static_cast<void>(fill_to_the_limit(hub));
        engine.pump();
        CHECK(next_write(hub) == TargetStatus::Busy);
        FakePeer restarted("Engine", "e2", hub);
        restarted.connect();
        CHECK(next_write(hub) == TargetStatus::Sent);
    }
    // (e) the end of the agent settles them
    {
        Hub hub;
        FakePeer engine("Engine", "e1", hub);
        engine.connect();
        static_cast<void>(fill_to_the_limit(hub));
        engine.pump();
        CHECK(next_write(hub) == TargetStatus::Busy);
        hub.agent_ended(engine.connection, "ended in the test");
        engine.connect();
        CHECK(next_write(hub) == TargetStatus::Sent);
    }
    // (f) forgetting the peer settles them
    {
        Hub hub;
        FakePeer engine("Engine", "e1", hub);
        engine.connect();
        const auto seqs = fill_to_the_limit(hub);
        engine.pump();
        hub.agent_disconnected(engine.connection);
        for (const auto seq : seqs)
        {
            CHECK(status_of(hub, seq, "Engine") == TargetStatus::Disconnected); // still open
        }
        CHECK(hub.forget_peer("Engine"));
        engine.connect();
        CHECK(next_write(hub) == TargetStatus::Sent);
    }
}

TEST_CASE(control_hub_busy_decision_does_not_depend_on_the_finished_operations_kept)
{
    Hub hub(HubOptions{.max_operations = 2});
    FakePeer engine("Engine", "e1", hub);
    engine.connect();
    for (int round = 0; round < 20; ++round)
    {
        const auto t = std::chrono::milliseconds(round * 10);
        for (int i = 0; i < 4; ++i)
        {
            CHECK(status_of(hub, hub.write(req({{"Engine", "level", 1.0 + i}}, at(t + 5ms))), "Engine") == TargetStatus::Sent);
        }
        CHECK(next_write(hub) == TargetStatus::Busy);
        engine.step(at(t + 5ms));
        engine.step(at(t + 6ms));
        engine.step(at(t + 7ms));
        engine.step(at(t + 8ms));
        engine.step(at(t + 9ms));
    }
}

TEST_CASE(control_hub_reports_diagnostic_reasons_for_empty_and_invalid_writes)
{
    Hub hub;
    // Empty write throws a user-facing message without internal C++ symbols.
    CHECK(vehicle_sil::unit::throws_if<std::invalid_argument>([&] { hub.write(req({})); }, [](const std::invalid_argument& e) {
        const std::string msg = e.what();
        return msg == "write requires at least one variable" && msg.find("Hub::write") == std::string::npos;
    }));

    // Unknown peer when no peers have connected yet.
    {
        const auto op = *hub.operation(hub.write(req({{"Engine", "engine.throttle", 10.0}})));
        CHECK(target(op, "Engine").status == TargetStatus::Invalid);
        CHECK(target(op, "Engine").reason == "unknown peer 'Engine' (no peers connected)");
    }

    FakePeer engine("Engine", "e1", hub);
    double throttle = 0.0;
    engine.agent->input("engine.throttle", &throttle, {.unit = "%", .min = 0.0, .max = 100.0});
    engine.connect();

    FakePeer dashboard("Dashboard", "d1", hub);
    dashboard.connect();

    // Unknown peer with typo suggests the close match and lists connected peers.
    {
        const auto op = *hub.operation(hub.write(req({{"Engne", "engine.throttle", 10.0}})));
        CHECK(target(op, "Engne").status == TargetStatus::Invalid);
        CHECK(target(op, "Engne").reason == "unknown peer 'Engne': did you mean 'Engine'? (connected peers: Dashboard, Engine)");
    }
    // Unknown peer without typo lists connected peers.
    {
        const auto op = *hub.operation(hub.write(req({{"Nobody", "level", 1.0}})));
        CHECK(target(op, "Nobody").status == TargetStatus::Invalid);
        CHECK(target(op, "Nobody").reason == "unknown peer 'Nobody' (connected peers: Dashboard, Engine)");
    }

    // Disconnected peer is clearly distinguished from an unknown peer.
    hub.agent_disconnected(dashboard.connection);
    {
        const auto op = *hub.operation(hub.write(req({{"Dashboard", "level", 1.0}})));
        CHECK(target(op, "Dashboard").status == TargetStatus::Invalid);
        CHECK(target(op, "Dashboard").reason == "peer 'Dashboard' is disconnected");
    }
    // Unknown peer when some peers are connected and others disconnected lists both.
    {
        const auto op = *hub.operation(hub.write(req({{"Nobody", "level", 1.0}})));
        CHECK(target(op, "Nobody").status == TargetStatus::Invalid);
        CHECK(target(op, "Nobody").reason == "unknown peer 'Nobody' (connected peers: Engine; disconnected peers: Dashboard)");
    }

    // Unknown variable with <peer>. prefix matching a schema variable shows the {<peer>: {<var>: ...}} hint.
    {
        const auto op = *hub.operation(hub.write(req({{"Engine", "Engine.engine.throttle", 10.0}})));
        CHECK(target(op, "Engine").status == TargetStatus::Invalid);
        CHECK(target(op, "Engine").reason ==
              "unknown variable 'Engine.engine.throttle': omit the peer prefix (use {Engine: {engine.throttle: ...}})");
    }
    // Unknown variable with a typo suggests similar schema variables.
    {
        const auto op = *hub.operation(hub.write(req({{"Engine", "engine.throttel", 10.0}})));
        CHECK(target(op, "Engine").status == TargetStatus::Invalid);
        CHECK(target(op, "Engine").reason == "unknown variable 'engine.throttel': did you mean 'engine.throttle'?");
    }
    // Unknown variable with no close match produces no spurious suggestion.
    {
        const auto op = *hub.operation(hub.write(req({{"Engine", "zzzz_unrelated", 10.0}})));
        CHECK(target(op, "Engine").status == TargetStatus::Invalid);
        CHECK(target(op, "Engine").reason == "unknown variable 'zzzz_unrelated'");
    }
}

TEST_CASE(control_hub_resolves_enum_item_names_and_validates_item_writes)
{
    Hub hub(HubOptions{.first_seq = 1});

    // Structural XOR validation: both value and item, or neither, throw std::invalid_argument.
    CHECK(vehicle_sil::unit::throws_if<std::invalid_argument>(
        [&] { hub.write(req({PeerWrite{"Vcu", "vcu.gear", std::int64_t{3}, std::string("D")}})); },
        [](const std::invalid_argument& e) { return std::string(e.what()).find("both value and item") != std::string::npos; }));
    CHECK(vehicle_sil::unit::throws_if<std::invalid_argument>(
        [&] { hub.write(req({PeerWrite{"Vcu", "vcu.gear", std::nullopt, std::nullopt}})); },
        [](const std::invalid_argument& e) { return std::string(e.what()).find("either value or item") != std::string::npos; }));

    FakePeer vcu("Vcu", "v1", hub);
    std::int32_t gear = 0;
    std::int32_t count = 0;
    vcu.agent->input_enum("vcu.gear", &gear, {{"P", 0}, {"R", 1}, {"N", 2}, {"D", 3}});
    vcu.agent->input("vcu.count", &count);
    vcu.connect();

    // Valid item write: resolved to integer 3 before reaching the agent, while Operation.request echoes item "D".
    {
        const auto seq = hub.write(req({PeerWrite{"Vcu", "vcu.gear", std::nullopt, std::string("D")}}));
        {
            const std::lock_guard lock(vcu.link->mutex);
            CHECK_EQ(vcu.link->queue.size(), std::size_t{1});
            CHECK_EQ(vcu.link->queue.front().writes.size(), std::size_t{1});
            CHECK(std::holds_alternative<std::int64_t>(vcu.link->queue.front().writes[0].value));
            CHECK_EQ(std::get<std::int64_t>(vcu.link->queue.front().writes[0].value), std::int64_t{3});
        }
        vcu.step(at(10ms));
        CHECK_EQ(gear, 3);
        const OperationResult done = *hub.operation(seq);
        CHECK(target(done, "Vcu").status == TargetStatus::Applied);
        CHECK(!done.request.writes[0].value.has_value());
        CHECK(done.request.writes[0].item == std::optional<std::string>("D"));
    }

    // Unknown enum item with close match (case typo 'd') suggests 'D' and lists allowed items.
    {
        const auto seq = hub.write(req({PeerWrite{"Vcu", "vcu.gear", std::nullopt, std::string("d")}}));
        const OperationResult op = *hub.operation(seq);
        const TargetResult t = target(op, "Vcu");
        CHECK(t.status == TargetStatus::Invalid);
        CHECK(t.applied_writes == std::optional<std::uint32_t>{0});
        CHECK(t.failed_write == std::optional<std::uint32_t>{0});
        CHECK(t.reason == "vcu.gear: unknown enum item 'd': did you mean 'D'? (allowed: P (0), R (1), N (2), D (3))");
    }

    // Unknown enum item with no close match lists allowed items without a bogus suggestion.
    {
        const auto seq = hub.write(req({PeerWrite{"Vcu", "vcu.gear", std::nullopt, std::string("sideways")}}));
        const TargetResult t = target(*hub.operation(seq), "Vcu");
        CHECK(t.status == TargetStatus::Invalid);
        CHECK(t.reason == "vcu.gear: unknown enum item 'sideways' (allowed: P (0), R (1), N (2), D (3))");
    }

    // Empty item string is also rejected cleanly as an unknown enum item.
    {
        const auto seq = hub.write(req({PeerWrite{"Vcu", "vcu.gear", std::nullopt, std::string("")}}));
        const TargetResult t = target(*hub.operation(seq), "Vcu");
        CHECK(t.status == TargetStatus::Invalid);
        CHECK(t.reason == "vcu.gear: unknown enum item '' (allowed: P (0), R (1), N (2), D (3))");
    }

    // Item writes on non-enum variables (bool, integer, real) are rejected with failed_write pointing to the bad write.
    for (const auto& [var, expected_type] :
         std::vector<std::pair<std::string, std::string>>{{"lamp", "bool"}, {"vcu.count", "integer"}, {"level", "real"}})
    {
        const auto seq = hub.write(req({PeerWrite{"Vcu", "vcu.gear", std::nullopt, std::string("P")},
                                        PeerWrite{"Vcu", var, std::nullopt, std::string("D")}}));
        const TargetResult t = target(*hub.operation(seq), "Vcu");
        CHECK(t.status == TargetStatus::Invalid);
        CHECK(t.applied_writes == std::optional<std::uint32_t>{0});
        CHECK(t.failed_write == std::optional<std::uint32_t>{1});
        CHECK(t.reason == var + ": enum item name 'D' is only valid for an enum variable (variable is " + expected_type + ")");
    }

    // Peer restarts with a new incarnation where 'D' maps to a different integer (7 instead of 3):
    // Hub resolves against the new incarnation's schema.
    FakePeer vcu2("Vcu", "v2", hub);
    std::int32_t gear2 = 0;
    vcu2.agent->input_enum("vcu.gear", &gear2, {{"P", 0}, {"D", 7}});
    vcu2.connect();
    {
        const auto seq = hub.write(req({PeerWrite{"Vcu", "vcu.gear", std::nullopt, std::string("D")}}));
        vcu2.step(at(20ms));
        CHECK(target(*hub.operation(seq), "Vcu").status == TargetStatus::Applied);
        CHECK_EQ(gear2, 7);
    }
}

TEST_CASE(control_hub_disconnect_tap_and_latest_of_stale_guard)
{
    Hub hub;
    std::vector<std::string> disconnects;
    hub.set_disconnect_tap([&](const std::string& participant, const std::string& incarnation) {
        disconnects.push_back(participant + "/" + incarnation);
    });

    FakePeer engine("Engine", "e1", hub);
    FakePeer body("Body", "b1", hub);
    engine.connect();
    body.connect();
    engine.step(at(10ms));
    body.step(at(10ms));

    // While connected, latest_of returns live snapshots with connected=true.
    {
        const auto all = hub.latest_of({});
        CHECK_EQ(all.size(), std::size_t{2});
        CHECK(all[0].participant == "Body" && all[0].connected && all[0].snapshot != nullptr);
        CHECK(all[1].participant == "Engine" && all[1].connected && all[1].snapshot != nullptr);
    }

    // Replacing an active connection (same incarnation) without disconnecting does NOT fire the
    // disconnect tap when the old connection later reports agent_disconnected(), AND clears live
    // sample status + unread subscriber values until a fresh sample arrives on the new connection.
    const auto active_sub = hub.subscribe();
    static_cast<void>(active_sub->poll(0, 0ms)); // drain initial state
    engine.step(at(12ms));                       // buffer an unread ValuesUpdate on active_sub
    const auto first_conn = engine.connection;
    engine.connect();
    hub.agent_disconnected(first_conn);
    CHECK(disconnects.empty());
    CHECK(hub.latest_of({"Engine"}).at(0).connected);
    CHECK(hub.latest_of({"Engine"}).at(0).snapshot == nullptr);
    for (const auto& u : active_sub->poll(0, 0ms))
    {
        if (const auto* v = std::get_if<ValuesUpdate>(&u))
        {
            CHECK(v->peer != "Engine");
        }
    }
    engine.step(at(15ms));
    CHECK(hub.latest_of({"Engine"}).at(0).snapshot != nullptr);
    CHECK(hub.latest_of({"Engine"}).at(0).snapshot->time == at(15ms));

    // Existing subscriber with an unread ValuesUpdate must NOT receive that stale ValuesUpdate
    // after PeerUpdate(connected=false) when the peer disconnects.
    const auto second_conn = engine.connection;
    hub.agent_disconnected(second_conn);
    CHECK((disconnects == std::vector<std::string>{"Engine/e1"}));
    {
        bool saw_disconnected_peer = false;
        for (const auto& u : active_sub->poll(0, 0ms))
        {
            if (const auto* p = std::get_if<PeerUpdate>(&u); p != nullptr && p->peer.participant == "Engine")
            {
                CHECK(!p->peer.connected);
                saw_disconnected_peer = true;
            }
            if (const auto* v = std::get_if<ValuesUpdate>(&u))
            {
                CHECK(v->peer != "Engine");
            }
        }
        CHECK(saw_disconnected_peer);
    }
    hub.agent_disconnected(second_conn); // duplicate disconnect: no second notification
    CHECK((disconnects == std::vector<std::string>{"Engine/e1"}));
    {
        const auto all = hub.latest_of({});
        CHECK_EQ(all.size(), std::size_t{2});
        CHECK(all[0].participant == "Body" && all[0].connected && all[0].snapshot != nullptr);
        CHECK(all[1].participant == "Engine" && !all[1].connected && all[1].snapshot == nullptr);
        const auto named = hub.latest_of({"Engine"});
        CHECK_EQ(named.size(), std::size_t{1});
        CHECK(!named[0].connected && named[0].incarnation == "e1" && named[0].snapshot == nullptr);
        CHECK(hub.latest("Engine") != nullptr); // post-run direct inspection still sees last sample
        // A new subscription joining after disconnect does not receive stale values for Engine.
        const auto sub = hub.subscribe();
        for (const auto& u : sub->poll(0, 0ms))
        {
            if (const auto* v = std::get_if<ValuesUpdate>(&u))
            {
                CHECK(v->peer != "Engine");
            }
        }
    }

    // Same-incarnation reconnect does not expose stale pre-disconnect snapshot before a fresh sample.
    engine.connect();
    {
        const auto named = hub.latest_of({"Engine"});
        CHECK(named[0].connected && named[0].snapshot == nullptr);
    }
    engine.step(at(20ms));
    {
        const auto named = hub.latest_of({"Engine"});
        CHECK(named[0].connected && named[0].snapshot != nullptr && named[0].snapshot->time == at(20ms));
    }

    // Direct incarnation replacement (connected "e1" replaced by "e2" before old connection reports
    // agent_disconnected, as HubTransport::on_hello does) fires disconnect_tap once for "e1".
    const auto replaced_e1_conn = engine.connection;
    FakePeer engine_v2("Engine", "e2", hub);
    engine_v2.connect();
    CHECK((disconnects == std::vector<std::string>{"Engine/e1", "Engine/e1"}));
    hub.agent_disconnected(replaced_e1_conn); // already replaced: must not fire again
    CHECK((disconnects == std::vector<std::string>{"Engine/e1", "Engine/e1"}));
    CHECK(hub.latest_of({"Engine"}).at(0).connected);
    CHECK(hub.latest_of({"Engine"}).at(0).snapshot == nullptr);

    // agent_ended() fires the disconnect tap once on true -> false; replacing an already
    // disconnected incarnation with a new incarnation does not fire a second disconnect.
    hub.agent_ended(body.connection, "participant left");
    CHECK((disconnects == std::vector<std::string>{"Engine/e1", "Engine/e1", "Body/b1"}));
    hub.agent_ended(body.connection, "again");
    CHECK((disconnects == std::vector<std::string>{"Engine/e1", "Engine/e1", "Body/b1"}));
    FakePeer body_v2("Body", "b2", hub);
    body_v2.connect();
    CHECK((disconnects == std::vector<std::string>{"Engine/e1", "Engine/e1", "Body/b1"}));

    // Clearing the tap stops further notifications.
    hub.set_disconnect_tap({});
    hub.agent_disconnected(engine_v2.connection);
    CHECK((disconnects == std::vector<std::string>{"Engine/e1", "Engine/e1", "Body/b1"}));
}

TEST_CASE(control_hub_schedules_sample_at_and_wait_settled)
{
    // Invalid / off-grid / step == 0 cases never schedule a sample.
    CHECK(!schedules_sample_at(SimTime{} - 1ms, 10ms, 10ms));
    CHECK(!schedules_sample_at(at(0ms), 0ms, 10ms));
    CHECK(!schedules_sample_at(at(0ms), -5ms, 10ms));
    CHECK(!schedules_sample_at(at(5ms), 10ms, 10ms));
    CHECK(!schedules_sample_at(at(15ms), 10ms, 0ms));

    // sample_period == 0: every step on grid.
    CHECK(schedules_sample_at(at(0ms), 10ms, 0ms));
    CHECK(schedules_sample_at(at(10ms), 10ms, 0ms));
    CHECK(schedules_sample_at(at(20ms), 10ms, 0ms));

    // step == sample_period.
    CHECK(schedules_sample_at(at(0ms), 10ms, 10ms));
    CHECK(schedules_sample_at(at(10ms), 10ms, 10ms));
    CHECK(!schedules_sample_at(at(15ms), 10ms, 10ms));

    // sample_period > step (5ms step, 10ms sample_period): samples at 0, 10, 20...; skips 5, 15...
    CHECK(schedules_sample_at(at(0ms), 5ms, 10ms));
    CHECK(!schedules_sample_at(at(5ms), 5ms, 10ms));
    CHECK(schedules_sample_at(at(10ms), 5ms, 10ms));
    CHECK(!schedules_sample_at(at(15ms), 5ms, 10ms));
    CHECK(schedules_sample_at(at(20ms), 5ms, 10ms));

    // Cross-check schedules_sample_at against actual Agent::on_step_end() for non-divisible ratios.
    for (const auto& [step, sp] : std::vector<std::pair<SimDuration, SimDuration>>{
             {3ms, 10ms}, {5ms, 10ms}, {7ms, 10ms}, {25ms, 10ms}, {10ms, 0ms}})
    {
        double v = 0.0;
        Agent agent(AgentOptions{.sample_period = sp});
        agent.output("x", &v);
        agent.complete_schema();
        bool sampled = false;
        agent.set_step_sink([&](SimTime, const Snapshot* s) { sampled = s != nullptr; });
        for (int k = 0; k < 50; ++k)
        {
            const SimTime t = SimTime{} + step * k;
            sampled = false;
            agent.on_step_begin(t);
            agent.on_step_end(t);
            CHECK_EQ(schedules_sample_at(t, step, sp), sampled);
        }
    }

    // PeerHello.{step, sample_period} forward to PeerInfo and LatestValues; unknown peer reports
    // connected == false and virtual_time == false.
    Hub hub;
    double x = 0.0;
    Agent a;
    a.output("x", &x);
    a.complete_schema();
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };

    PeerHello dash_hello{"Dash", "d1", a.schema(), 4};
    dash_hello.virtual_time = true;
    dash_hello.step = 5ms;
    dash_hello.sample_period = 10ms;
    const auto dash_conn = hub.agent_connected(dash_hello, std::make_shared<NoopLink>());

    PeerHello rt_hello{"Device", "r1", a.schema(), 4};
    rt_hello.virtual_time = false;
    rt_hello.step = 5ms;
    rt_hello.sample_period = 10ms;
    static_cast<void>(hub.agent_connected(rt_hello, std::make_shared<NoopLink>()));

    const auto peers = hub.peers();
    CHECK_EQ(peers.size(), std::size_t{2});
    CHECK(peers[0].participant == "Dash" && peers[0].step == 5ms && peers[0].sample_period == 10ms);

    const auto unknown = hub.latest_of({"Nobody"});
    CHECK_EQ(unknown.size(), std::size_t{1});
    CHECK(!unknown[0].connected && !unknown[0].virtual_time && unknown[0].snapshot == nullptr);

    // Unsampled step (5ms) and off-grid step (7ms) settle immediately without waiting.
    CHECK(hub.wait_settled({}, at(5ms), 0ms));
    CHECK(hub.wait_settled({}, at(7ms), 0ms));
    CHECK(hub.wait_settled({"Device", "Nobody"}, at(10ms), 0ms));

    // Scheduled step (10ms) for Dash is unsettled until sample arrives (event-driven wakeup).
    CHECK(!hub.wait_settled({"Dash"}, at(10ms), 0ms));
    CHECK(!hub.wait_settled({"Dash"}, at(10ms), 10ms)); // times out cleanly

    std::thread publisher([&] {
        std::this_thread::sleep_for(15ms);
        hub.agent_values(dash_conn, Snapshot{at(10ms), 1, {Value{1.0}}});
    });
    const auto settled_ok = hub.wait_settled({"Dash"}, at(10ms), scaled_timeout(2000ms));
    publisher.join();
    CHECK(settled_ok);
    CHECK(all_settled_at(hub.latest_of({"Dash"}), at(10ms)));

    // Mid-wait disconnect wakes wait_settled() immediately.
    CHECK(!hub.wait_settled({"Dash"}, at(20ms), 0ms));
    std::thread disconnector([&] {
        std::this_thread::sleep_for(15ms);
        hub.agent_disconnected(dash_conn);
    });
    CHECK(hub.wait_settled({"Dash"}, at(20ms), scaled_timeout(2000ms)));
    disconnector.join();
    CHECK(all_settled_at(hub.latest_of({"Dash"}), at(20ms)));
}

TEST_CASE(control_hub_latest_of_include_ended_preserves_final_sample_after_disconnect)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    FakePeer body("Body", "b1", hub);
    FakePeer slow("SlowEcu", "s1", hub);
    FakePeer faulted("Faulted", "f1", hub);
    FakePeer quiet_reconn("QuietReconn", "q1", hub);
    engine.connect();
    body.connect();
    slow.connect();
    faulted.connect();
    quiet_reconn.connect();
    engine.step(at(10ms));
    slow.step(at(10ms));
    body.step(at(30ms));
    faulted.step(at(20ms));
    quiet_reconn.step(at(10ms));

    // Engine disconnects mid-run BEFORE mark_run_ending(); QuietReconn reconnects with the same
    // incarnation before mark_run_ending() without sending any new sample yet.
    hub.agent_disconnected(engine.connection);
    hub.agent_disconnected(quiet_reconn.connection);
    quiet_reconn.connect();

    // Run begins ending: Body, SlowEcu, Faulted, and QuietReconn are connected; Engine is already gone.
    hub.mark_run_ending();
    // Idempotent second call after peers start disconnecting must not clear connected_at_run_end.
    hub.agent_ended(body.connection, "normal exit");
    hub.agent_ended(slow.connection, "normal exit");
    hub.agent_ended(quiet_reconn.connection, "normal exit");
    hub.mark_run_ending();
    // Faulted ends with clean=false (ParticipantState::Error racing with mark_run_ending).
    hub.agent_ended(faulted.connection, "lifecycle state Error", /*clean=*/false);

    // Mid-run default (include_ended = false) omits all disconnected peer snapshots.
    {
        const auto live_all = hub.latest_of({});
        CHECK_EQ(live_all.size(), std::size_t{5});
        for (const auto& v : live_all)
        {
            CHECK(!v.connected && v.snapshot == nullptr);
        }
    }

    // Post-end read (include_ended = true):
    // - Body & SlowEcu (low-rate old 10ms sample) were connected at mark_run_ending -> connected_at_run_end=true + snapshot.
    // - QuietReconn was connected at mark_run_ending but had no new sample since reconnect -> connected_at_run_end=true, snapshot=nullptr.
    // - Engine (mid-run disconnect) & Faulted (clean=false) -> connected_at_run_end=false, snapshot=nullptr.
    {
        const auto ended_all = hub.latest_of({}, /*include_ended=*/true);
        CHECK_EQ(ended_all.size(), std::size_t{5});
        // Ordered by participant name: Body, Engine, Faulted, QuietReconn, SlowEcu
        CHECK(ended_all[0].participant == "Body" && !ended_all[0].connected && ended_all[0].connected_at_run_end
              && ended_all[0].snapshot != nullptr && ended_all[0].snapshot->time == at(30ms));
        CHECK(ended_all[1].participant == "Engine" && !ended_all[1].connected && !ended_all[1].connected_at_run_end
              && ended_all[1].snapshot == nullptr);
        CHECK(ended_all[2].participant == "Faulted" && !ended_all[2].connected && !ended_all[2].connected_at_run_end
              && ended_all[2].snapshot == nullptr);
        CHECK(ended_all[3].participant == "QuietReconn" && !ended_all[3].connected && ended_all[3].connected_at_run_end
              && ended_all[3].snapshot == nullptr);
        CHECK(ended_all[4].participant == "SlowEcu" && !ended_all[4].connected && ended_all[4].connected_at_run_end
              && ended_all[4].snapshot != nullptr && ended_all[4].snapshot->time == at(10ms));

        const auto ended_named = hub.latest_of({"Engine", "Body", "Faulted", "QuietReconn", "SlowEcu"}, /*include_ended=*/true);
        CHECK_EQ(ended_named.size(), std::size_t{5});
        CHECK(!ended_named[0].connected_at_run_end && ended_named[0].snapshot == nullptr);
        CHECK(ended_named[1].connected_at_run_end && ended_named[1].snapshot != nullptr && ended_named[1].snapshot->time == at(30ms));
        CHECK(!ended_named[2].connected_at_run_end && ended_named[2].snapshot == nullptr);
        CHECK(ended_named[3].connected_at_run_end && ended_named[3].snapshot == nullptr);
        CHECK(ended_named[4].connected_at_run_end && ended_named[4].snapshot != nullptr && ended_named[4].snapshot->time == at(10ms));
    }

    // A late/post-ending reconnect after mark_run_ending() must preserve Body's latched run-end state.
    body.connect();
    {
        const auto while_reconnected = hub.latest_of({"Body"}, /*include_ended=*/true);
        CHECK_EQ(while_reconnected.size(), std::size_t{1});
        CHECK(while_reconnected[0].connected_at_run_end && while_reconnected[0].incarnation == "b1"
              && while_reconnected[0].snapshot != nullptr && while_reconnected[0].snapshot->time == at(30ms));
    }
    hub.agent_disconnected(body.connection);
    {
        const auto after_reconnect = hub.latest_of({"Body"}, /*include_ended=*/true);
        CHECK_EQ(after_reconnect.size(), std::size_t{1});
        CHECK(!after_reconnect[0].connected && after_reconnect[0].connected_at_run_end
              && after_reconnect[0].incarnation == "b1"
              && after_reconnect[0].snapshot != nullptr && after_reconnect[0].snapshot->time == at(30ms));
    }
}

TEST_CASE(control_hub_run_end_state_ignores_post_ending_reconnects_and_late_peers)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub, 256, /*reports=*/true);
    FakePeer body("Body", "b1", hub, 256, /*reports=*/true);
    engine.connect();
    body.connect();

    const std::vector<Availability> all_active{Availability::Active, Availability::Active, Availability::Active};
    const std::vector<Availability> all_inactive{Availability::Inactive, Availability::Active, Availability::Inactive};
    engine.step(at(10ms));
    hub.agent_availability(engine.connection, at(10ms), 1, all_active);
    body.step(at(20ms));
    hub.agent_availability(body.connection, at(20ms), 1, all_active);

    // Engine disconnects mid-run BEFORE mark_run_ending(); Body stays connected until run end.
    CHECK(!hub.is_run_ending());
    hub.agent_disconnected(engine.connection);
    hub.mark_run_ending();
    CHECK(hub.is_run_ending());
    hub.agent_ended(body.connection, "normal exit");

    const auto check_invariant = [&] {
        const auto ended_all = hub.latest_of({}, /*include_ended=*/true);
        CHECK_EQ(ended_all.size(), std::size_t{2});
        CHECK(ended_all[0].participant == "Body");
        CHECK(ended_all[0].incarnation == "b1");
        CHECK(ended_all[0].connected_at_run_end);
        CHECK(ended_all[0].snapshot != nullptr && ended_all[0].snapshot->time == at(20ms));
        CHECK(ended_all[0].availability == all_active);
        CHECK(ended_all[0].availability_time == std::optional<SimTime>(at(20ms)));

        CHECK(ended_all[1].participant == "Engine");
        CHECK(ended_all[1].incarnation == "e1");
        CHECK(!ended_all[1].connected_at_run_end);
        CHECK(ended_all[1].snapshot == nullptr);
        CHECK(ended_all[1].availability.empty());
        CHECK(!ended_all[1].availability_time.has_value());

        const auto ended_named = hub.latest_of({"Engine", "Body"}, /*include_ended=*/true);
        CHECK_EQ(ended_named.size(), std::size_t{2});
        CHECK(ended_named[0].incarnation == "e1");
        CHECK(!ended_named[0].connected_at_run_end);
        CHECK(ended_named[0].snapshot == nullptr);
        CHECK(ended_named[0].availability.empty());
        CHECK(!ended_named[0].availability_time.has_value());

        CHECK(ended_named[1].incarnation == "b1");
        CHECK(ended_named[1].connected_at_run_end);
        CHECK(ended_named[1].snapshot != nullptr && ended_named[1].snapshot->time == at(20ms));
        CHECK(ended_named[1].availability == all_active);
        CHECK(ended_named[1].availability_time == std::optional<SimTime>(at(20ms)));
    };

    check_invariant();

    // 1a. Mid-run disconnected Engine reconnects after mark_run_ending() with the SAME incarnation.
    engine.connect();
    check_invariant();
    engine.step(at(30ms));
    hub.agent_availability(engine.connection, at(30ms), 2, all_inactive);
    check_invariant();
    hub.agent_disconnected(engine.connection);
    check_invariant();

    // 1b. Mid-run disconnected Engine reconnects after mark_run_ending() with a NEW incarnation.
    FakePeer engine_v2("Engine", "e2", hub, 256, /*reports=*/true);
    engine_v2.connect();
    check_invariant();
    engine_v2.step(at(40ms));
    hub.agent_availability(engine_v2.connection, at(40ms), 1, all_active);
    check_invariant();
    hub.agent_disconnected(engine_v2.connection);
    check_invariant();

    // 2a. Cleanly ended Body receives a delayed Hello after mark_run_ending() with the SAME incarnation.
    body.connect();
    check_invariant();
    body.step(at(35ms));
    hub.agent_availability(body.connection, at(35ms), 2, all_inactive);
    check_invariant();
    hub.agent_disconnected(body.connection);
    check_invariant();

    // 2b. Cleanly ended Body receives a restarted Hello after mark_run_ending() with a NEW incarnation
    //     (including a fault disconnect on that post-ending connection).
    FakePeer body_v2("Body", "b2", hub, 256, /*reports=*/true);
    body_v2.connect();
    check_invariant();
    body_v2.step(at(45ms));
    hub.agent_availability(body_v2.connection, at(45ms), 1, all_inactive);
    check_invariant();
    hub.agent_ended(body_v2.connection, "post-end fault", /*clean=*/false);
    check_invariant();

    // 3. Brand-new LatePeer connects after mark_run_ending(): omitted from latest_of({}, true) and
    //    reported disconnected with no sample/availability when explicitly named.
    FakePeer late("LatePeer", "l1", hub, 256, /*reports=*/true);
    late.connect();
    late.step(at(50ms));
    hub.agent_availability(late.connection, at(50ms), 1, all_active);
    check_invariant();
    {
        const auto named_late = hub.latest_of({"LatePeer"}, /*include_ended=*/true);
        CHECK_EQ(named_late.size(), std::size_t{1});
        CHECK(named_late[0].participant == "LatePeer");
        CHECK(named_late[0].incarnation.empty());
        CHECK(!named_late[0].connected);
        CHECK(!named_late[0].connected_at_run_end);
        CHECK(named_late[0].run_ending);
        CHECK(named_late[0].snapshot == nullptr);
        CHECK(named_late[0].availability.empty());
        CHECK(!named_late[0].availability_time.has_value());
    }
    hub.agent_disconnected(late.connection);
    check_invariant();
}

TEST_CASE(control_hub_run_end_state_accepts_inflight_final_updates_and_preserves_standalone_hub)
{
    // 4. Latched connections continue updating RunEndState for in-flight final samples/availability
    //    after mark_run_ending(), while clean=false fault disconnects invalidate RunEndState.
    {
        Hub hub;
        FakePeer body("Body", "b1", hub, 256, /*reports=*/true);
        FakePeer faulted("Faulted", "f1", hub, 256, /*reports=*/true);
        body.connect();
        faulted.connect();
        const std::vector<Availability> initial{Availability::Unknown, Availability::Active, Availability::Inactive};
        const std::vector<Availability> final_avail{Availability::Active, Availability::Active, Availability::Active};
        body.step(at(10ms));
        hub.agent_availability(body.connection, at(10ms), 1, initial);
        faulted.step(at(10ms));
        hub.agent_availability(faulted.connection, at(10ms), 1, initial);

        hub.mark_run_ending();

        // In-flight final step and availability on the latched Body connection after mark_run_ending().
        body.step(at(20ms));
        hub.agent_availability(body.connection, at(20ms), 2, final_avail);
        hub.agent_ended(body.connection, "normal exit");

        // Fault disconnect on Faulted's latched connection clears its RunEndState.
        hub.agent_ended(faulted.connection, "lifecycle state Error", /*clean=*/false);

        const auto ended = hub.latest_of({"Body", "Faulted"}, /*include_ended=*/true);
        CHECK_EQ(ended.size(), std::size_t{2});
        CHECK(ended[0].connected_at_run_end);
        CHECK(ended[0].snapshot != nullptr && ended[0].snapshot->time == at(20ms));
        CHECK(ended[0].availability == final_avail);
        CHECK(ended[0].availability_time == std::optional<SimTime>(at(20ms)));

        CHECK(!ended[1].connected_at_run_end);
        CHECK(ended[1].snapshot == nullptr);
        CHECK(ended[1].availability.empty());
        CHECK(!ended[1].availability_time.has_value());
    }

    // 5. Standalone Hub without mark_run_ending() keeps live-connection semantics for latest_of(..., true).
    {
        Hub hub;
        FakePeer live("Live", "l1", hub, 256, /*reports=*/true);
        FakePeer dropped("Dropped", "d1", hub, 256, /*reports=*/true);
        FakePeer quiet("QuietReconn", "q1", hub);
        live.connect();
        dropped.connect();
        quiet.connect();
        const std::vector<Availability> active{Availability::Active, Availability::Active, Availability::Active};
        live.step(at(10ms));
        hub.agent_availability(live.connection, at(10ms), 1, active);
        dropped.step(at(10ms));
        hub.agent_availability(dropped.connection, at(10ms), 1, active);
        quiet.step(at(10ms));
        hub.agent_disconnected(dropped.connection);
        hub.agent_disconnected(quiet.connection);
        quiet.connect(); // reconnected without a new sample yet

        const auto vals = hub.latest_of({"Live", "Dropped", "QuietReconn"}, /*include_ended=*/true);
        CHECK(!hub.is_run_ending());
        CHECK_EQ(vals.size(), std::size_t{3});
        CHECK(!vals[0].run_ending && vals[0].connected && !vals[0].connected_at_run_end && vals[0].snapshot != nullptr
              && vals[0].snapshot->time == at(10ms) && vals[0].availability == active);
        CHECK(!vals[1].run_ending && !vals[1].connected && !vals[1].connected_at_run_end && vals[1].snapshot == nullptr
              && vals[1].availability.empty());
        CHECK(!vals[2].run_ending && vals[2].connected && !vals[2].connected_at_run_end && vals[2].snapshot == nullptr);
    }
}

TEST_CASE(control_hub_availability_tap_tracks_since_monotonic_time_and_resends)
{
    // VariableInfo::reports_availability defaults to false on default and 9-field aggregate init,
    // and Agent::schema() keeps it false.
    CHECK(!VariableInfo{}.reports_availability);
    const VariableInfo aggregate{"x", ValueType::Real, Causality::Input, "", {}, {}, {}, "", {}};
    CHECK(!aggregate.reports_availability);

    Hub hub;
    struct TapEvent
    {
        std::string participant;
        std::string incarnation;
        std::shared_ptr<const AvailabilitySnapshot> snapshot;
    };
    std::vector<TapEvent> seen;
    hub.set_availability_tap([&](const std::string& participant, const std::string& incarnation,
                                 const std::shared_ptr<const AvailabilitySnapshot>& snapshot) {
        seen.push_back({participant, incarnation, snapshot});
    });

    FakePeer engine("Engine", "e1", hub, 256, true);
    FakePeer body("Body", "b1", hub);
    auto sub = hub.subscribe(SubscriptionOptions{.availability = true});
    engine.connect();
    body.connect();
    for (const auto& info : engine.agent->schema())
    {
        CHECK(!info.reports_availability);
    }

    // Hello delivers declared availability to subscriptions, but never fires availability_tap_.
    CHECK(seen.empty());
    CHECK_EQ(availability_of(sub->poll(0, 0ms)).size(), std::size_t{1});

    // Step 0 live report matching declared states: fires availability_tap_ with since = 0 ms for
    // reporting variables (level, speed) and nullopt for non-reporting (lamp), without sending a
    // duplicate AvailabilityUpdate to subscriptions.
    const States declared{Availability::Unknown, Availability::Active, Availability::Inactive};
    hub.agent_availability(engine.connection, at(0ms), 0, declared);
    CHECK_EQ(seen.size(), std::size_t{1});
    CHECK(seen.back().participant == "Engine");
    CHECK(seen.back().incarnation == "e1");
    CHECK(seen.back().snapshot->time == at(0ms));
    CHECK_EQ(seen.back().snapshot->version, std::uint64_t{0});
    CHECK(seen.back().snapshot->states == declared);
    CHECK((seen.back().snapshot->since ==
           std::vector<std::optional<SimTime>>{at(0ms), std::nullopt, at(0ms)}));
    CHECK(availability_of(sub->poll(0, 0ms)).empty());

    // Duplicate (time, version) is dropped even if states differ.
    const States level_active{Availability::Active, Availability::Active, Availability::Inactive};
    hub.agent_availability(engine.connection, at(0ms), 0, declared);
    hub.agent_availability(engine.connection, at(0ms), 0, level_active);
    CHECK_EQ(seen.size(), std::size_t{1});
    CHECK(availability_of(sub->poll(0, 0ms)).empty());

    // Transition of level at 20 ms preserves speed's since = 0 ms.
    hub.agent_availability(engine.connection, at(20ms), 1, level_active);
    CHECK_EQ(seen.size(), std::size_t{2});
    CHECK(seen.back().snapshot->time == at(20ms));
    CHECK_EQ(seen.back().snapshot->version, std::uint64_t{1});
    CHECK(seen.back().snapshot->states == level_active);
    CHECK((seen.back().snapshot->since ==
           std::vector<std::optional<SimTime>>{at(20ms), std::nullopt, at(0ms)}));
    CHECK_EQ(availability_of(sub->poll(0, 0ms)).size(), std::size_t{1});

    // Transition of speed at 500 ms preserves level's since = 20 ms.
    const States both_active{Availability::Active, Availability::Active, Availability::Active};
    hub.agent_availability(engine.connection, at(500ms), 2, both_active);
    CHECK_EQ(seen.size(), std::size_t{3});
    CHECK(seen.back().snapshot->time == at(500ms));
    CHECK_EQ(seen.back().snapshot->version, std::uint64_t{2});
    CHECK((seen.back().snapshot->since ==
           std::vector<std::optional<SimTime>>{at(20ms), std::nullopt, at(500ms)}));
    CHECK_EQ(availability_of(sub->poll(0, 0ms)).size(), std::size_t{1});

    // Periodic resend at 1020 ms with unchanged version and states: fires availability_tap_ before
    // subscription dedup, preserving since = [20 ms, nullopt, 500 ms], and sends no subscription update.
    hub.agent_availability(engine.connection, at(1020ms), 2, both_active);
    CHECK_EQ(seen.size(), std::size_t{4});
    CHECK(seen.back().snapshot->time == at(1020ms));
    CHECK_EQ(seen.back().snapshot->version, std::uint64_t{2});
    CHECK(seen.back().snapshot->states == both_active);
    CHECK((seen.back().snapshot->since ==
           std::vector<std::optional<SimTime>>{at(20ms), std::nullopt, at(500ms)}));
    CHECK(availability_of(sub->poll(0, 0ms)).empty());

    // Non-monotonic time guard: earlier time (1000 ms < 1020 ms) is dropped even with higher version,
    // and must not advance availability_version.
    const States both_inactive{Availability::Inactive, Availability::Active, Availability::Inactive};
    hub.agent_availability(engine.connection, at(1000ms), 3, both_inactive);
    CHECK_EQ(seen.size(), std::size_t{4});
    CHECK(availability_of(sub->poll(0, 0ms)).empty());

    // Older version at newer time is dropped; current version (2) at newer time (1030 ms) is still accepted.
    hub.agent_availability(engine.connection, at(1030ms), 1, both_inactive);
    CHECK_EQ(seen.size(), std::size_t{4});
    hub.agent_availability(engine.connection, at(1030ms), 2, both_active);
    CHECK_EQ(seen.size(), std::size_t{5});
    CHECK(seen.back().snapshot->time == at(1030ms));
    CHECK((seen.back().snapshot->since ==
           std::vector<std::optional<SimTime>>{at(20ms), std::nullopt, at(500ms)}));

    // Same time with higher version is accepted and updates since for changed variables only.
    const States level_inactive{Availability::Inactive, Availability::Active, Availability::Active};
    hub.agent_availability(engine.connection, at(1030ms), 3, level_inactive);
    CHECK_EQ(seen.size(), std::size_t{6});
    CHECK(seen.back().snapshot->time == at(1030ms));
    CHECK_EQ(seen.back().snapshot->version, std::uint64_t{3});
    CHECK((seen.back().snapshot->since ==
           std::vector<std::optional<SimTime>>{at(1030ms), std::nullopt, at(500ms)}));
    CHECK_EQ(availability_of(sub->poll(0, 0ms)).size(), std::size_t{1});

    // Non-reporting peer is ignored.
    hub.agent_availability(body.connection, at(1040ms), 0, both_active);
    CHECK_EQ(seen.size(), std::size_t{6});

    // Clearing the tap stops further notifications.
    hub.set_availability_tap({});
    hub.agent_availability(engine.connection, at(1050ms), 4, both_active);
    CHECK_EQ(seen.size(), std::size_t{6});
    CHECK_EQ(availability_of(sub->poll(0, 0ms)).size(), std::size_t{1});
}

TEST_CASE(control_hub_availability_resets_on_disconnect_and_reconnect)
{
    Hub hub;
    std::vector<std::pair<std::string, std::shared_ptr<const AvailabilitySnapshot>>> seen;
    hub.set_availability_tap([&](const std::string&, const std::string& incarnation,
                                 const std::shared_ptr<const AvailabilitySnapshot>& snapshot) {
        seen.emplace_back(incarnation, snapshot);
    });

    FakePeer engine("Engine", "e1", hub, 256, true);
    engine.connect();
    const ConnectionId c1 = engine.connection;
    const States declared{Availability::Unknown, Availability::Active, Availability::Inactive};
    const States active{Availability::Active, Availability::Active, Availability::Inactive};
    hub.agent_availability(c1, at(0ms), 0, declared);
    hub.agent_availability(c1, at(20ms), 1, active);
    CHECK_EQ(seen.size(), std::size_t{2});
    CHECK((seen.back().second->since ==
           std::vector<std::optional<SimTime>>{at(20ms), std::nullopt, at(0ms)}));

    // Same-incarnation direct link replacement (c2 replaces c1 without prior disconnect):
    // resets has_live_availability, last_availability_time, and availability_since.
    engine.connect();
    const ConnectionId c2 = engine.connection;
    CHECK(c2 != c1);
    hub.agent_availability(c1, at(30ms), 2, declared); // replaced connection: ignored
    CHECK_EQ(seen.size(), std::size_t{2});

    // First report on c2 re-establishes since at c2's first live time (even at earlier time 15 ms).
    hub.agent_availability(c2, at(15ms), 1, active);
    CHECK_EQ(seen.size(), std::size_t{3});
    CHECK(seen.back().first == "e1");
    CHECK(seen.back().second->time == at(15ms));
    CHECK((seen.back().second->since ==
           std::vector<std::optional<SimTime>>{at(15ms), std::nullopt, at(15ms)}));

    // Delayed disconnect of already-replaced c1 must NOT reset c2's live availability state.
    hub.agent_disconnected(c1);
    hub.agent_availability(c2, at(1015ms), 1, active);
    CHECK_EQ(seen.size(), std::size_t{4});
    CHECK((seen.back().second->since ==
           std::vector<std::optional<SimTime>>{at(15ms), std::nullopt, at(15ms)}));

    // Disconnect of active connection c2 resets state; subsequent same-incarnation reconnect c3
    // must re-seed since from c3's first live report.
    hub.agent_disconnected(c2);
    hub.agent_availability(c2, at(1020ms), 2, declared); // disconnected: ignored
    CHECK_EQ(seen.size(), std::size_t{4});
    engine.connect();
    const ConnectionId c3 = engine.connection;
    hub.agent_availability(c3, at(50ms), 1, active);
    CHECK_EQ(seen.size(), std::size_t{5});
    CHECK((seen.back().second->since ==
           std::vector<std::optional<SimTime>>{at(50ms), std::nullopt, at(50ms)}));

    // New incarnation replaces connected e1: resets version, live flag, time, and since.
    FakePeer engine_v2("Engine", "e2", hub, 256, true);
    engine_v2.connect();
    CHECK_EQ(seen.size(), std::size_t{5}); // Hello does not fire availability_tap_
    hub.agent_availability(c3, at(60ms), 2, declared); // old incarnation: ignored
    CHECK_EQ(seen.size(), std::size_t{5});
    hub.agent_availability(engine_v2.connection, at(0ms), 0, declared);
    CHECK_EQ(seen.size(), std::size_t{6});
    CHECK(seen.back().first == "e2");
    CHECK(seen.back().second->time == at(0ms));
    CHECK_EQ(seen.back().second->version, std::uint64_t{0});
    CHECK((seen.back().second->since ==
           std::vector<std::optional<SimTime>>{at(0ms), std::nullopt, at(0ms)}));

    hub.set_availability_tap({});
}

TEST_CASE(control_hub_reconnect_tap_same_incarnation_replacement)
{
    Hub hub;
    std::vector<std::string> disconnects;
    std::vector<std::string> reconnects;
    hub.set_disconnect_tap([&](const std::string& participant, const std::string& incarnation) {
        disconnects.push_back(participant + "/" + incarnation);
    });
    hub.set_reconnect_tap([&](const std::string& participant, const std::string& incarnation) {
        reconnects.push_back(participant + "/" + incarnation);
    });

    // Initial connection: neither disconnect nor reconnect tap fires.
    FakePeer engine("Engine", "e1", hub, 256, true);
    engine.connect();
    const ConnectionId c1 = engine.connection;
    CHECK(disconnects.empty());
    CHECK(reconnects.empty());

    // Direct same-incarnation link replacement (c2 replaces active c1): reconnect_tap fires once,
    // disconnect_tap does NOT fire (and subsequent agent_disconnected(c1) is ignored).
    engine.connect();
    const ConnectionId c2 = engine.connection;
    CHECK(c2 != c1);
    CHECK(disconnects.empty());
    CHECK((reconnects == std::vector<std::string>{"Engine/e1"}));
    hub.agent_disconnected(c1);
    CHECK(disconnects.empty());
    CHECK((reconnects == std::vector<std::string>{"Engine/e1"}));

    // Explicit disconnect followed by same-incarnation reconnect fires disconnect_tap then reconnect_tap.
    hub.agent_disconnected(c2);
    CHECK((disconnects == std::vector<std::string>{"Engine/e1"}));
    engine.connect();
    CHECK((reconnects == std::vector<std::string>{"Engine/e1", "Engine/e1"}));

    // New incarnation replacing connected e1 fires disconnect_tap for e1, not reconnect_tap.
    FakePeer engine_v2("Engine", "e2", hub, 256, true);
    engine_v2.connect();
    CHECK((disconnects == std::vector<std::string>{"Engine/e1", "Engine/e1"}));
    CHECK((reconnects == std::vector<std::string>{"Engine/e1", "Engine/e1"}));

    // Clearing the tap stops notifications.
    hub.set_reconnect_tap({});
    hub.set_disconnect_tap({});
    engine_v2.connect();
    CHECK((reconnects == std::vector<std::string>{"Engine/e1", "Engine/e1"}));
}

TEST_CASE(control_hub_none_after_tracks_live_availability_time_for_virtual_time_peers)
{
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };

    Hub hub;
    double x = 0.0;
    Agent vt_agent(AgentOptions{.sample_period = 10ms});
    vt_agent.output("mode", &x, {.availability = Availability::Unknown});
    vt_agent.complete_schema();

    PeerHello dash_hello{"Dash", "d1", vt_agent.schema(), 4};
    dash_hello.virtual_time = true;
    dash_hello.step = 5ms;
    dash_hello.sample_period = 10ms;
    const ConnectionId dash_conn = hub.agent_connected(dash_hello, std::make_shared<NoopLink>());

    PeerHello rt_hello{"Device", "r1", vt_agent.schema(), 4};
    rt_hello.virtual_time = false;
    const ConnectionId rt_conn = hub.agent_connected(rt_hello, std::make_shared<NoopLink>());

    // Declared availability before any live report has empty availability_time and is not after t = 0.
    {
        const auto all = hub.latest_of({});
        CHECK_EQ(all.size(), std::size_t{2});
        CHECK(!all[0].availability_time.has_value());
        CHECK(none_after(all, at(0ms)));
    }

    // Sample and live availability at 10 ms are consistent with paused time 10 ms.
    hub.agent_availability(dash_conn, at(10ms), 1, {Availability::Active});
    hub.agent_values(dash_conn, Snapshot{at(10ms), 1, {Value{1.0}}});
    CHECK(none_after(hub.latest_of({"Dash"}), at(10ms)));

    // Out-of-sample-period availability update at 15 ms (while Snapshot stays at 10 ms) is after 10 ms.
    hub.agent_availability(dash_conn, at(15ms), 2, {Availability::Inactive});
    {
        const auto named = hub.latest_of({"Dash"});
        CHECK_EQ(named.size(), std::size_t{1});
        CHECK(named[0].snapshot != nullptr && named[0].snapshot->time == at(10ms));
        CHECK(named[0].availability == std::vector<Availability>{Availability::Inactive});
        CHECK(named[0].availability_time == std::optional<SimTime>(at(15ms)));
        CHECK(!none_after(named, at(10ms)));
        CHECK(none_after(named, at(15ms)));
        CHECK(!none_after(hub.latest_of({}), at(10ms)));
        CHECK(none_after(hub.latest_of({}), at(15ms)));
    }

    // Real-time peer carries its own clock: a later availability timestamp does not fail none_after().
    hub.agent_availability(rt_conn, at(5000ms), 1, {Availability::Active});
    CHECK(none_after(hub.latest_of({"Dash", "Device"}), at(15ms)));

    // Mid-run disconnected peer omits live availability (and availability_time) even when include_ended is true.
    hub.agent_disconnected(dash_conn);
    {
        const auto live = hub.latest_of({"Dash"});
        CHECK(live[0].availability.empty());
        CHECK(!live[0].availability_time.has_value());
        CHECK(none_after(live, at(10ms)));

        const auto mid_ended = hub.latest_of({"Dash"}, /*include_ended=*/true);
        CHECK(!mid_ended[0].connected_at_run_end);
        CHECK(mid_ended[0].availability.empty());
        CHECK(!mid_ended[0].availability_time.has_value());
    }

    // Same-incarnation reconnect retains the incarnation's last availability and its step timestamp;
    // disconnecting after mark_run_ending() preserves availability for include_ended=true.
    const auto dash_conn2 = hub.agent_connected(dash_hello, std::make_shared<NoopLink>());
    CHECK(!none_after(hub.latest_of({"Dash"}), at(10ms)));
    CHECK(none_after(hub.latest_of({"Dash"}), at(15ms)));

    Hub end_hub;
    const auto end_dash = end_hub.agent_connected(dash_hello, std::make_shared<NoopLink>());
    end_hub.agent_availability(end_dash, at(15ms), 2, {Availability::Inactive});
    end_hub.mark_run_ending();
    end_hub.agent_ended(end_dash, "normal exit");
    {
        const auto ended = end_hub.latest_of({"Dash"}, /*include_ended=*/true);
        CHECK(ended[0].connected_at_run_end);
        CHECK(ended[0].availability == std::vector<Availability>{Availability::Inactive});
        CHECK(ended[0].availability_time == std::optional<SimTime>(at(15ms)));
    }
    static_cast<void>(dash_conn2);

    PeerHello dash_v2 = dash_hello;
    dash_v2.incarnation = "d2";
    static_cast<void>(hub.agent_connected(dash_v2, std::make_shared<NoopLink>()));
    {
        const auto reset = hub.latest_of({"Dash"});
        CHECK(reset[0].availability == std::vector<Availability>{Availability::Unknown});
        CHECK(!reset[0].availability_time.has_value());
        CHECK(none_after(reset, at(0ms)));
    }
}

TEST_CASE(hub_peer_info_connection_id_and_map_problems_track_reconnects)
{
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };
    const auto make_var = [](std::string name) {
        VariableInfo v;
        v.name = std::move(name);
        v.type = ValueType::Real;
        v.causality = Causality::Output;
        return v;
    };

    Hub hub;
    // Unfit variable mapping on BadMap produces map_problems on its connection.
    VariableMap bad_map;
    VariableMapping bad_entry;
    bad_entry.name = "renamed";
    bad_entry.from = "does_not_exist";
    bad_map.push_back(bad_entry);
    hub.set_variable_map("BadMap", bad_map);

    auto sub = hub.subscribe({.values = false, .events = false, .operations = false});

    PeerHello hello;
    hello.participant = "Engine";
    hello.incarnation = "inc-1";
    hello.schema = {make_var("rpm")};

    const ConnectionId c1 = hub.agent_connected(hello, std::make_shared<NoopLink>());
    CHECK(c1 != 0);
    CHECK(!hub.connection_has_map_problems(c1));
    CHECK(!hub.connection_has_map_problems(999999));

    const auto p1 = hub.peers();
    CHECK_EQ(p1.size(), std::size_t{1});
    CHECK_EQ(p1[0].connection_id, c1);
    CHECK(p1[0].connected);

    auto u1 = sub->poll(0, 0ms);
    CHECK_EQ(u1.size(), std::size_t{1});
    CHECK_EQ(std::get<PeerUpdate>(u1[0]).peer.connection_id, c1);

    // Disconnect keeps the last non-zero connection_id alongside incarnation while connected=false.
    hub.agent_disconnected(c1);
    const auto p_disc = hub.peers();
    CHECK_EQ(p_disc.size(), std::size_t{1});
    CHECK(!p_disc[0].connected);
    CHECK_EQ(p_disc[0].connection_id, c1);
    auto u_disc = sub->poll(0, 0ms);
    CHECK_EQ(u_disc.size(), std::size_t{1});
    CHECK(!std::get<PeerUpdate>(u_disc[0]).peer.connected);
    CHECK_EQ(std::get<PeerUpdate>(u_disc[0]).peer.connection_id, c1);

    // Same-participant, SAME-incarnation reconnect gets a strictly different non-zero ConnectionId.
    const ConnectionId c2 = hub.agent_connected(hello, std::make_shared<NoopLink>());
    CHECK(c2 != 0 && c2 != c1);
    const auto p2 = hub.peers();
    CHECK(p2[0].connected);
    CHECK(p2[0].incarnation == "inc-1");
    CHECK_EQ(p2[0].connection_id, c2);
    auto u2 = sub->poll(0, 0ms);
    CHECK_EQ(u2.size(), std::size_t{1});
    CHECK_EQ(std::get<PeerUpdate>(u2[0]).peer.connection_id, c2);

    // Unfit variable map marks connection_has_map_problems(id) == true.
    PeerHello bad_hello;
    bad_hello.participant = "BadMap";
    bad_hello.incarnation = "bad-1";
    bad_hello.schema = {make_var("actual")};
    const ConnectionId c_bad = hub.agent_connected(bad_hello, std::make_shared<NoopLink>());
    CHECK(c_bad != 0);
    CHECK(hub.connection_has_map_problems(c_bad));
}

TEST_CASE(hub_start_catalog_publication_opt_in_ordering_non_starvation_and_cleanup)
{
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };
    const auto make_var = [](std::string name) {
        VariableInfo v;
        v.name = std::move(name);
        v.type = ValueType::Real;
        v.causality = Causality::Output;
        return v;
    };

    // 1. Opt-in vs opt-out, immediate CV wakeup, once-only immutability, late subscriber, and close() cleanup.
    {
        Hub hub;
        CHECK(hub.start_catalog() == nullptr);

        PeerHello a;
        a.participant = "A";
        a.incarnation = "a1";
        a.schema = {make_var("x")};
        const ConnectionId ca = hub.agent_connected(a, std::make_shared<NoopLink>());

        auto opt_out = hub.subscribe({.values = false, .events = true, .operations = false, .start_catalog = false});
        auto opt_in = hub.subscribe({.values = false, .events = true, .operations = false, .start_catalog = true, .capacity = 2});
        // Drain initial PeerUpdate on both.
        CHECK_EQ(opt_out->poll(0, 0ms).size(), std::size_t{1});
        CHECK_EQ(opt_in->poll(0, 0ms).size(), std::size_t{1});

        // Overflow bounded event FIFO before publication: StartCatalog must never be dropped or counted in dropped().
        for (int i = 0; i < 6; ++i)
        {
            hub.agent_events(ca, {Event{at(1ms * i), EventLevel::Info, "e" + std::to_string(i)}});
        }
        CHECK(opt_in->dropped() >= 4);
        const auto dropped_before = opt_in->dropped();

        // Thread blocked in poll() wakes up immediately via CV when publish_start_catalog() runs.
        auto opt_in_waiter = hub.subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});
        CHECK_EQ(opt_in_waiter->poll(0, 0ms).size(), std::size_t{1});
        std::vector<Update> woken;
        std::atomic<bool> waiting{false};
        const auto wake_begin = std::chrono::steady_clock::now();
        std::chrono::steady_clock::duration wake_elapsed{};
        std::thread waiter([&] {
            waiting.store(true, std::memory_order_release);
            woken = opt_in_waiter->poll(64, scaled_timeout(5s));
            wake_elapsed = std::chrono::steady_clock::now() - wake_begin;
        });
        while (!waiting.load(std::memory_order_acquire))
        {
            std::this_thread::yield();
        }
        std::this_thread::sleep_for(10ms);

        StartCatalog first_cat;
        first_cat.rows = {StartCatalogRow{"A", ca, ""}, StartCatalogRow{"B", 0, "not-confirmed"}};
        CHECK(hub.publish_start_catalog(first_cat));
        // Second publication is ignored (once-only, immutable).
        StartCatalog second_cat;
        second_cat.rows = {StartCatalogRow{"A", 999, ""}};
        CHECK(!hub.publish_start_catalog(second_cat));

        waiter.join();
        CHECK(wake_elapsed < scaled_timeout(2s));
        CHECK_EQ(woken.size(), std::size_t{1});
        const auto& woken_sc = std::get<StartCatalogUpdate>(woken[0]);
        CHECK(woken_sc.catalog != nullptr);
        CHECK_EQ(woken_sc.catalog->rows.size(), std::size_t{2});
        CHECK(woken_sc.catalog->rows[0].peer == "A");
        CHECK_EQ(woken_sc.catalog->rows[0].connection, ca);
        CHECK(woken_sc.catalog->rows[0].reason.empty());
        CHECK(woken_sc.catalog->rows[1].peer == "B");
        CHECK_EQ(woken_sc.catalog->rows[1].connection, ConnectionId{0});
        CHECK(woken_sc.catalog->rows[1].reason == "not-confirmed");
        // Delivered at most once: subsequent poll gets nothing.
        CHECK(opt_in_waiter->poll(64, 0ms).empty());

        // opt_in with overflowed events still receives StartCatalog and dropped() did not change for it.
        const auto opt_in_updates = opt_in->poll(0, 0ms);
        CHECK_EQ(opt_in->dropped(), dropped_before);
        int sc_count = 0;
        for (const auto& u : opt_in_updates)
        {
            if (std::holds_alternative<StartCatalogUpdate>(u))
            {
                ++sc_count;
            }
        }
        CHECK_EQ(sc_count, 1);

        // opt_out NEVER receives StartCatalogUpdate.
        for (const auto& u : opt_out->poll(0, 0ms))
        {
            CHECK(!std::holds_alternative<StartCatalogUpdate>(u));
        }

        // Late opt-in subscriber receives PeerInfo BEFORE StartCatalogUpdate on initial poll.
        auto late = hub.subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});
        const auto late_updates = late->poll(0, 0ms);
        CHECK_EQ(late_updates.size(), std::size_t{2});
        CHECK(std::holds_alternative<PeerUpdate>(late_updates[0]));
        CHECK(std::holds_alternative<StartCatalogUpdate>(late_updates[1]));
        CHECK(std::get<StartCatalogUpdate>(late_updates[1]).catalog == hub.start_catalog());

        // close() releases pending_start_catalog_ reference cleanly.
        auto closed_sub = hub.subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});
        const auto before_close_refs = hub.start_catalog().use_count();
        closed_sub->close();
        CHECK(hub.start_catalog().use_count() < before_close_refs);
    }

    // 2. Empty expected set E publishes a present StartCatalog with empty rows.
    {
        Hub hub;
        CHECK(hub.publish_start_catalog(StartCatalog{}));
        CHECK(hub.start_catalog() != nullptr);
        CHECK(hub.start_catalog()->rows.empty());
        auto sub = hub.subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});
        const auto updates = sub->poll(0, 0ms);
        CHECK_EQ(updates.size(), std::size_t{1});
        const auto& sc = std::get<StartCatalogUpdate>(updates[0]);
        CHECK(sc.catalog != nullptr);
        CHECK(sc.catalog->rows.empty());
    }

    // 3. Non-starvation under peer churn when max > 0 (both max = 4 and max = 1).
    {
        Hub hub;
        for (int i = 0; i < 12; ++i)
        {
            PeerHello h;
            h.participant = "Peer" + std::to_string(i);
            h.incarnation = "inc";
            static_cast<void>(hub.agent_connected(h, std::make_shared<NoopLink>()));
        }
        CHECK(hub.publish_start_catalog(StartCatalog{{StartCatalogRow{"Peer0", 1, ""}}}));

        // max = 4: first 3 updates are PeerUpdate, 4th is StartCatalogUpdate (no starvation!).
        auto sub4 = hub.subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});
        const auto batch4 = sub4->poll(4, 0ms);
        CHECK_EQ(batch4.size(), std::size_t{4});
        CHECK(std::holds_alternative<PeerUpdate>(batch4[0]));
        CHECK(std::holds_alternative<PeerUpdate>(batch4[1]));
        CHECK(std::holds_alternative<PeerUpdate>(batch4[2]));
        CHECK(std::holds_alternative<StartCatalogUpdate>(batch4[3]));

        // max = 1: StartCatalogUpdate delivered immediately on first poll without starvation.
        auto sub1 = hub.subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});
        const auto batch1 = sub1->poll(1, 0ms);
        CHECK_EQ(batch1.size(), std::size_t{1});
        CHECK(std::holds_alternative<StartCatalogUpdate>(batch1[0]));
    }

    // 4. Concurrency stress: subscribe, publish_start_catalog, peer churn, poll, and close concurrently (TSan).
    {
        Hub hub;
        std::atomic<bool> stop{false};
        std::thread churn([&] {
            for (int i = 0; !stop.load(std::memory_order_acquire) && i < 200; ++i)
            {
                PeerHello h;
                h.participant = "Churn" + std::to_string(i % 16);
                h.incarnation = "inc";
                static_cast<void>(hub.agent_connected(h, std::make_shared<NoopLink>()));
            }
        });
        std::vector<std::thread> readers;
        std::atomic<int> received{0};
        for (int r = 0; r < 6; ++r)
        {
            readers.emplace_back([&, r] {
                auto sub = hub.subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});
                const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(5s);
                int seen = 0;
                while (std::chrono::steady_clock::now() < deadline && seen == 0)
                {
                    for (const auto& u : sub->poll(8, 20ms))
                    {
                        if (std::holds_alternative<StartCatalogUpdate>(u))
                        {
                            ++seen;
                        }
                    }
                }
                CHECK_EQ(seen, 1);
                received.fetch_add(1, std::memory_order_relaxed);
                if (r % 2 == 0)
                {
                    sub->close();
                }
            });
        }
        std::this_thread::sleep_for(5ms);
        CHECK(hub.publish_start_catalog(StartCatalog{{StartCatalogRow{"Churn0", 1, ""}}}));
        for (auto& t : readers)
        {
            t.join();
        }
        stop.store(true, std::memory_order_release);
        churn.join();
        CHECK_EQ(received.load(), 6);
    }
}

// Real Agent -> Hub integration: Scenarios 1, 2, 5, 6 (interrupted before start, interrupted after
// pre_step gate write before regular write, and multi-ECU sibling completion after Cancelled).
TEST_CASE(control_hub_real_agent_cancelled_preserves_applied_writes_across_pre_step_and_multi_ecu)
{
    // Scenario 1 (real Agent): interrupted before processing starts -> explicit applied_writes == 0.
    {
        bool gate_rx = true;
        Hub hub;
        FakePeer engine("Engine", "e1", hub);
        engine.agent->pre_step_input("ecu.bus.CAN0.rx", &gate_rx);
        engine.connect();

        const auto seq = hub.write(req({{"Engine", "ecu.bus.CAN0.rx", false}, {"Engine", "level", 42.0}}, at(10ms)));
        engine.pump();
        CHECK(counts(target(*hub.operation(seq), "Engine")) == "Queued applied - failed -");

        engine.agent->finish();
        engine.report();
        CHECK(gate_rx);
        CHECK_EQ(engine.level, 0.0);
        CHECK(counts(target(*hub.operation(seq), "Engine")) == "Cancelled applied 0 failed -");
    }

    // Scenario 2 (real Agent): mixed command interrupted after on_pre_step() closed the gate and
    // before on_step_begin() applied regular inputs -> Agent emits nullopt, Hub preserves nullopt
    // (must NOT coerce missing to 0).
    for (const bool pre_step_first : {true, false})
    {
        bool gate_rx = true;
        Hub hub;
        FakePeer engine("Engine", "e2", hub);
        engine.agent->pre_step_input("ecu.bus.CAN0.rx", &gate_rx);
        engine.connect();

        std::vector<PeerWrite> writes;
        writes.reserve(2);
        if (pre_step_first)
        {
            writes.push_back({"Engine", "ecu.bus.CAN0.rx", false});
            writes.push_back({"Engine", "level", 42.0});
        }
        else
        {
            writes.push_back({"Engine", "level", 42.0});
            writes.push_back({"Engine", "ecu.bus.CAN0.rx", false});
        }
        const auto seq = hub.write(req(std::move(writes), at(0ms)));
        engine.pump();
        CHECK(counts(target(*hub.operation(seq), "Engine")) == "Queued applied - failed -");

        engine.agent->on_pre_step(at(0ms));
        CHECK(!gate_rx);
        CHECK_EQ(engine.level, 0.0);
        engine.agent->finish();
        engine.report();
        CHECK(counts(target(*hub.operation(seq), "Engine")) == "Cancelled applied - failed -");
    }

    // Scenario 5 + 6 (real Agent, multi-ECU): Engine cancels after pre_step (applied_writes == nullopt)
    // while Body completes later as Applied (applied_writes == 1). Subsequent Hub::target_changed()
    // triggered by Body must NOT overwrite Engine's settled Cancelled applied_writes.
    {
        bool gate_rx = true;
        Hub hub;
        FakePeer engine("Engine", "e3", hub);
        FakePeer body("Body", "b1", hub);
        engine.agent->pre_step_input("ecu.bus.CAN0.rx", &gate_rx);
        engine.connect();
        body.connect();

        auto sub = hub.subscribe({.values = false, .events = false, .operations = true});
        const auto seq = hub.write(
            req({{"Engine", "ecu.bus.CAN0.rx", false}, {"Engine", "level", 55.0}, {"Body", "lamp", true}}, at(0ms)));
        engine.pump();
        body.pump();

        engine.agent->on_pre_step(at(0ms));
        CHECK(!gate_rx);
        engine.agent->finish();
        engine.report();
        {
            const OperationResult mid = *hub.operation(seq);
            CHECK(!mid.done());
            CHECK(counts(target(mid, "Engine")) == "Cancelled applied - failed -");
            CHECK(counts(target(mid, "Body")) == "Queued applied - failed -");
        }

        body.step(at(0ms));
        CHECK(body.lamp);
        const OperationResult done = *hub.operation(seq);
        CHECK(done.done());
        CHECK(counts(target(done, "Engine")) == "Cancelled applied - failed -");
        CHECK(counts(target(done, "Body")) == "Applied applied 1 failed -");

        // Subscription also observes the final OperationResult without clobbering.
        std::optional<OperationResult> observed;
        for (const auto& u : sub->poll(0, 10ms))
        {
            if (const auto* op_u = std::get_if<OperationUpdate>(&u); op_u != nullptr && op_u->operation.seq == seq)
            {
                observed = op_u->operation;
            }
        }
        CHECK(observed.has_value());
        if (observed)
        {
            CHECK(counts(target(*observed, "Engine")) == "Cancelled applied - failed -");
            CHECK(counts(target(*observed, "Body")) == "Applied applied 1 failed -");
        }
    }
}

// Simulated/mock CommandResult via ScriptedPeer: Scenarios 3, 4, 5, 7 (explicit 0, known positive k,
// impossible >= n, missing/nullopt on multi- and single-write, multi-ECU stability, finality).
TEST_CASE(control_hub_cancelled_applied_writes_contract_and_multi_ecu_stability)
{
    Hub hub;
    ScriptedPeer engine(hub, "Engine");
    ScriptedPeer body(hub, "Body");
    const std::vector<std::string> three{"level", "lamp", "level"};

    // Scenario 3 (mock): explicit 0 -> 0; known positive k < n -> k; impossible >= n -> nullopt.
    {
        auto seq = engine.write(three);
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{0});
        CHECK(counts(engine.target(seq)) == "Cancelled applied 0 failed -");

        seq = engine.write({"level"});
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{0});
        CHECK(counts(engine.target(seq)) == "Cancelled applied 0 failed -");

        seq = engine.write(three);
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{1});
        CHECK(counts(engine.target(seq)) == "Cancelled applied 1 failed -");

        seq = engine.write(three);
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{2});
        CHECK(counts(engine.target(seq)) == "Cancelled applied 2 failed -");

        // Impossible counts (>= n) are not trusted and become nullopt (never 0, never >= n).
        seq = engine.write(three);
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{3});
        CHECK(counts(engine.target(seq)) == "Cancelled applied - failed -");

        seq = engine.write(three);
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{99});
        CHECK(counts(engine.target(seq)) == "Cancelled applied - failed -");

        seq = engine.write({"level"});
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{1});
        CHECK(counts(engine.target(seq)) == "Cancelled applied - failed -");
    }

    // Scenario 4 (mock): missing/nullopt stays nullopt for both multi-write AND single-write commands.
    {
        auto seq = engine.write(three);
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", kNone);
        CHECK(counts(engine.target(seq)) == "Cancelled applied - failed -");

        seq = engine.write({"level"});
        engine.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", kNone);
        CHECK(counts(engine.target(seq)) == "Cancelled applied - failed -");
    }

    // Scenario 5 + 6 + 7 (mock, multi-ECU): Engine settles Cancelled with (1, nullopt, 0) while Body
    // completes later as Applied / Late / Rejected. Later target_changed() must preserve Engine's
    // applied_writes, and a duplicate result for Engine after Cancelled must be ignored.
    const auto multi = [&]() {
        return hub.write(req({{"Engine", "level", 1.0}, {"Engine", "lamp", true}, {"Engine", "level", 2.0},
                              {"Body", "level", 3.0}, {"Body", "lamp", false}}));
    };
    {
        const auto seq = multi();
        engine.queued(seq);
        body.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{1});
        CHECK(counts(engine.target(seq)) == "Cancelled applied 1 failed -");
        // Duplicate late result on an already-final Cancelled target is ignored.
        engine.result(seq, CommandStatus::Cancelled, "late duplicate", Count{0});
        CHECK(counts(engine.target(seq)) == "Cancelled applied 1 failed -");
        body.result(seq, CommandStatus::Applied, "", Count{2});
        CHECK(counts(engine.target(seq)) == "Cancelled applied 1 failed -");
        CHECK(counts(body.target(seq)) == "Applied applied 2 failed -");
    }
    {
        const auto seq = multi();
        engine.queued(seq);
        body.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", kNone);
        body.result(seq, CommandStatus::Late, "its time had passed", Count{0});
        CHECK(counts(engine.target(seq)) == "Cancelled applied - failed -");
        CHECK(counts(body.target(seq)) == "Late applied 0 failed -");
    }
    {
        const auto seq = multi();
        engine.queued(seq);
        body.queued(seq);
        engine.result(seq, CommandStatus::Cancelled, "the simulation ended", Count{0});
        body.result(seq, CommandStatus::Rejected, "lamp: a setter threw: bad", Count{1});
        CHECK(counts(engine.target(seq)) == "Cancelled applied 0 failed -");
        CHECK(counts(body.target(seq)) == "Rejected applied 1 failed 1");
    }
}

TEST_CASE(control_hub_latest_of_connection_id_across_lifecycle_and_run_end)
{
    Hub hub;
    FakePeer engine("Engine", "e1", hub);
    FakePeer body("Body", "b1", hub);
    FakePeer faulted("Faulted", "f1", hub);
    FakePeer pre_drop("PreDrop", "p1", hub);
    FakePeer ephemeral("Ephemeral", "ep1", hub);

    engine.connect();
    body.connect();
    faulted.connect();
    pre_drop.connect();
    ephemeral.connect();
    const ConnectionId engine_c1 = engine.connection;
    const ConnectionId body_c1 = body.connection;
    const ConnectionId faulted_c1 = faulted.connection;
    const ConnectionId pre_drop_c1 = pre_drop.connection;
    const ConnectionId ephemeral_c1 = ephemeral.connection;
    CHECK(engine_c1 != 0 && body_c1 != 0 && faulted_c1 != 0 && pre_drop_c1 != 0 && ephemeral_c1 != 0);
    CHECK(engine_c1 != body_c1);

    engine.step(at(10ms));
    body.step(at(10ms));
    faulted.step(at(10ms));
    pre_drop.step(at(10ms));

    // 1. Live connected peers (both all-peers and explicit with duplicate + unknown peer).
    {
        const auto all = hub.latest_of({});
        CHECK_EQ(all.size(), std::size_t{5});
        // Sorted by participant name: Body, Engine, Ephemeral, Faulted, PreDrop.
        CHECK(all[0].participant == "Body" && all[0].connected && all[0].connection_id == body_c1);
        CHECK(all[1].participant == "Engine" && all[1].connected && all[1].connection_id == engine_c1);
        CHECK(all[2].participant == "Ephemeral" && all[2].connected && all[2].connection_id == ephemeral_c1);
        CHECK(all[3].participant == "Faulted" && all[3].connected && all[3].connection_id == faulted_c1);
        CHECK(all[4].participant == "PreDrop" && all[4].connected && all[4].connection_id == pre_drop_c1);

        const auto named = hub.latest_of({"Engine", "Nobody", "Engine", "Body"});
        CHECK_EQ(named.size(), std::size_t{3});
        CHECK(named[0].participant == "Engine" && named[0].connected && named[0].connection_id == engine_c1);
        CHECK(named[1].participant == "Nobody" && !named[1].connected && named[1].connection_id == ConnectionId{0});
        CHECK(named[2].participant == "Body" && named[2].connected && named[2].connection_id == body_c1);
    }

    // 2. Disconnected peer retains entry.info.connection_id while connected == false and snapshot == nullptr.
    //    Forgetting a disconnected peer resets explicit lookup to unknown (connection_id == 0).
    hub.agent_disconnected(engine_c1);
    hub.agent_disconnected(ephemeral_c1);
    {
        const auto all = hub.latest_of({});
        CHECK(all[1].participant == "Engine" && !all[1].connected && all[1].snapshot == nullptr
              && all[1].connection_id == engine_c1);
        const auto named = hub.latest_of({"Engine", "Ephemeral"});
        CHECK(!named[0].connected && named[0].snapshot == nullptr && named[0].connection_id == engine_c1);
        CHECK(!named[1].connected && named[1].snapshot == nullptr && named[1].connection_id == ephemeral_c1);
    }
    CHECK(hub.forget_peer("Ephemeral"));
    {
        const auto forgotten = hub.latest_of({"Ephemeral"});
        CHECK_EQ(forgotten.size(), std::size_t{1});
        CHECK(forgotten[0].incarnation.empty() && !forgotten[0].connected
              && forgotten[0].connection_id == ConnectionId{0});
    }

    // 3. Same-incarnation reconnect assigns a new non-zero connection_id (both after disconnect and direct replacement).
    engine.connect();
    const ConnectionId engine_c2 = engine.connection;
    CHECK(engine_c2 != 0 && engine_c2 != engine_c1);
    {
        const auto all = hub.latest_of({});
        CHECK(all[1].participant == "Engine" && all[1].incarnation == "e1" && all[1].connected
              && all[1].snapshot == nullptr && all[1].connection_id == engine_c2);
        const auto named = hub.latest_of({"Engine"});
        CHECK(named[0].incarnation == "e1" && named[0].connected && named[0].snapshot == nullptr
              && named[0].connection_id == engine_c2);
    }
    engine.step(at(20ms));
    {
        const auto named = hub.latest_of({"Engine"});
        CHECK(named[0].snapshot != nullptr && named[0].connection_id == engine_c2);
    }
    // Direct replacement without prior disconnect.
    engine.connect();
    const ConnectionId engine_c3 = engine.connection;
    CHECK(engine_c3 != 0 && engine_c3 != engine_c2);
    CHECK_EQ(hub.latest_of({"Engine"})[0].connection_id, engine_c3);

    // 4. New-incarnation reconnect updates both incarnation and connection_id.
    FakePeer engine_v2("Engine", "e2", hub);
    engine_v2.connect();
    const ConnectionId engine_c4 = engine_v2.connection;
    CHECK(engine_c4 != 0 && engine_c4 != engine_c3);
    engine_v2.step(at(30ms));
    {
        const auto all = hub.latest_of({});
        CHECK(all[1].participant == "Engine" && all[1].incarnation == "e2" && all[1].connected
              && all[1].connection_id == engine_c4);
        const auto named = hub.latest_of({"Engine"});
        CHECK(named[0].incarnation == "e2" && named[0].connected && named[0].connection_id == engine_c4);
    }

    // 5. Run-end saved state:
    //    - PreDrop disconnected before mark_run_ending() -> end.connection == 0.
    //    - Body & Engine cleanly end after mark_run_ending() -> end.connection == latched connection.
    //    - Faulted ends with clean=false after mark_run_ending() -> connected_at_run_end == false, snapshot == nullptr,
    //      end.connection == faulted_c1.
    //    - Post-ending reconnects & brand-new LatePeer do not alter include_ended=true connection_id.
    hub.agent_disconnected(pre_drop_c1);
    hub.mark_run_ending();
    hub.agent_ended(body_c1, "normal exit");
    hub.agent_ended(engine_c4, "normal exit");
    hub.agent_ended(faulted_c1, "lifecycle state Error", /*clean=*/false);

    // Post-ending reconnects and a late peer joining after mark_run_ending().
    body.connect();
    const ConnectionId body_c2 = body.connection;
    CHECK(body_c2 != body_c1);
    pre_drop.connect();
    const ConnectionId pre_drop_c2 = pre_drop.connection;
    CHECK(pre_drop_c2 != pre_drop_c1);
    FakePeer late("LatePeer", "l1", hub);
    late.connect();
    const ConnectionId late_c1 = late.connection;
    CHECK(late_c1 != 0);

    // include_ended=true reads latched run-end state (all-peers and explicit).
    {
        const auto ended_all = hub.latest_of({}, /*include_ended=*/true);
        CHECK_EQ(ended_all.size(), std::size_t{4}); // LatePeer omitted
        // Sorted: Body, Engine, Faulted, PreDrop.
        CHECK(ended_all[0].participant == "Body" && ended_all[0].connected_at_run_end
              && ended_all[0].snapshot != nullptr && ended_all[0].connection_id == body_c1);
        CHECK(ended_all[1].participant == "Engine" && ended_all[1].connected_at_run_end
              && ended_all[1].snapshot != nullptr && ended_all[1].connection_id == engine_c4);
        CHECK(ended_all[2].participant == "Faulted" && !ended_all[2].connected_at_run_end
              && ended_all[2].snapshot == nullptr && ended_all[2].connection_id == faulted_c1);
        CHECK(ended_all[3].participant == "PreDrop" && !ended_all[3].connected_at_run_end
              && ended_all[3].snapshot == nullptr && ended_all[3].connection_id == ConnectionId{0});

        const auto ended_named =
            hub.latest_of({"Body", "Faulted", "PreDrop", "LatePeer", "Nobody"}, /*include_ended=*/true);
        CHECK_EQ(ended_named.size(), std::size_t{5});
        CHECK(ended_named[0].connected_at_run_end && ended_named[0].connection_id == body_c1);
        CHECK(!ended_named[1].connected_at_run_end && ended_named[1].connection_id == faulted_c1);
        CHECK(!ended_named[2].connected_at_run_end && ended_named[2].connection_id == ConnectionId{0});
        CHECK(!ended_named[3].connected_at_run_end && ended_named[3].incarnation.empty()
              && ended_named[3].connection_id == ConnectionId{0});
        CHECK(!ended_named[4].connected_at_run_end && ended_named[4].connection_id == ConnectionId{0});
    }

    // Live read (include_ended=false) still sees the live connection_id values.
    {
        const auto live = hub.latest_of({"Body", "PreDrop", "LatePeer", "Nobody"}, /*include_ended=*/false);
        CHECK_EQ(live.size(), std::size_t{4});
        CHECK(live[0].connected && live[0].connection_id == body_c2);
        CHECK(live[1].connected && live[1].connection_id == pre_drop_c2);
        CHECK(live[2].connected && live[2].connection_id == late_c1);
        CHECK(!live[3].connected && live[3].connection_id == ConnectionId{0});
    }
}

TEST_CASE(control_hub_bound_write_prepared_before_restart)
{
    Hub hub;
    FakePeer peer_a("A", "a1", hub);
    FakePeer old_b("B", "b1", hub);
    peer_a.connect();
    old_b.connect();

    // Caller prepared the write while observing A and old B.
    const std::map<std::string, ConnectionId> expected{
        {"A", peer_a.connection},
        {"B", old_b.connection},
    };

    // B restarts under the same participant name before the write reaches the hub.
    FakePeer new_b("B", "b2", hub);
    new_b.level = 12.5;
    new_b.lamp = false;
    new_b.connect();
    CHECK(old_b.link->closed);
    CHECK(new_b.connection != 0 && new_b.connection != old_b.connection);

    const auto seq = hub.write_bound(
        req({{"A", "level", 40.0}, {"B", "level", 75.0}, {"B", "lamp", true}}),
        expected);
    auto op = *hub.operation(seq);
    CHECK(target(op, "A").status == TargetStatus::Sent);
    {
        const auto tb = target(op, "B");
        CHECK(tb.status == TargetStatus::Invalid);
        CHECK(!tb.reason.empty());
        CHECK(tb.applied_writes == std::optional<std::uint32_t>{0});
        CHECK(!tb.failed_write.has_value());
    }
    {
        const std::lock_guard lock(new_b.link->mutex);
        CHECK(new_b.link->queue.empty());
    }
    {
        const std::lock_guard lock(old_b.link->mutex);
        CHECK(old_b.link->queue.empty());
    }

    peer_a.step(at(10ms));
    new_b.step(at(10ms));
    op = *hub.operation(seq);
    CHECK(op.done());
    {
        const auto ta = target(op, "A");
        CHECK(ta.status == TargetStatus::Applied);
        CHECK(ta.applied_writes == std::optional<std::uint32_t>{1});
        CHECK(!ta.failed_write.has_value());
    }
    {
        const auto tb = target(op, "B");
        CHECK(tb.status == TargetStatus::Invalid);
        CHECK(tb.applied_writes == std::optional<std::uint32_t>{0});
        CHECK(!tb.failed_write.has_value());
    }
    CHECK_EQ(peer_a.level, 40.0);
    CHECK_EQ(new_b.level, 12.5);
    CHECK(!new_b.lamp);

    // The next legitimate bound write using new B's connection succeeds.
    const auto next_seq = hub.write_bound(
        req({{"B", "level", 55.0}, {"B", "lamp", true}}),
        {{"B", new_b.connection}});
    CHECK(status_of(hub, next_seq, "B") == TargetStatus::Sent);
    new_b.step(at(20ms));
    const auto next_op = *hub.operation(next_seq);
    CHECK(next_op.done());
    {
        const auto tb = target(next_op, "B");
        CHECK(tb.status == TargetStatus::Applied);
        CHECK(tb.applied_writes == std::optional<std::uint32_t>{2});
        CHECK(!tb.failed_write.has_value());
    }
    CHECK_EQ(new_b.level, 55.0);
    CHECK(new_b.lamp);
}

TEST_CASE(control_hub_bound_write_never_falls_back)
{
    Hub hub;
    FakePeer peer_b("B", "b1", hub);
    peer_b.level = 7.0;
    peer_b.connect();
    const ConnectionId old_conn = peer_b.connection;

    // Reconnect the same incarnation: ConnectionId changes while incarnation remains "b1".
    peer_b.connect();
    const ConnectionId new_conn = peer_b.connection;
    CHECK(new_conn != 0 && new_conn != old_conn);
    CHECK(hub.peers().at(0).incarnation == "b1");

    const auto check_rejected = [&](const std::map<std::string, ConnectionId>& expected) {
        const auto seq = hub.write_bound(req({{"B", "level", 25.0}, {"B", "lamp", true}}), expected);
        const auto op = *hub.operation(seq);
        CHECK(op.done());
        const auto tb = target(op, "B");
        CHECK(tb.status == TargetStatus::Invalid);
        CHECK(!tb.reason.empty());
        CHECK(tb.applied_writes == std::optional<std::uint32_t>{0});
        CHECK(!tb.failed_write.has_value());
        {
            const std::lock_guard lock(peer_b.link->mutex);
            CHECK(peer_b.link->queue.empty());
        }
        CHECK_EQ(peer_b.level, 7.0);
        CHECK(!peer_b.lamp);
    };

    // Stale connection ID, empty map, missing target key, and ConnectionId{0} must all reject
    // without ever falling back to unbound write().
    check_rejected({{"B", old_conn}});
    check_rejected({});
    check_rejected({{"Other", new_conn}});
    check_rejected({{"B", ConnectionId{0}}});

    // A bound write with the current ConnectionId succeeds.
    const auto ok_seq = hub.write_bound(
        req({{"B", "level", 25.0}, {"B", "lamp", true}}),
        {{"B", new_conn}});
    CHECK(status_of(hub, ok_seq, "B") == TargetStatus::Sent);
    peer_b.step(at(10ms));
    const auto ok_op = *hub.operation(ok_seq);
    CHECK(ok_op.done());
    {
        const auto tb = target(ok_op, "B");
        CHECK(tb.status == TargetStatus::Applied);
        CHECK(tb.applied_writes == std::optional<std::uint32_t>{2});
        CHECK(!tb.failed_write.has_value());
    }
    CHECK_EQ(peer_b.level, 25.0);
    CHECK(peer_b.lamp);
}

TEST_CASE(control_hub_bound_write_peer_target_validates_incarnation_and_connection)
{
    Hub hub;
    FakePeer peer_a("A", "a1", hub);
    FakePeer peer_b("B", "b1", hub);
    peer_a.level = 1.0;
    peer_b.level = 7.0;
    peer_a.connect();
    peer_b.connect();
    const ConnectionId conn_a = peer_a.connection;
    const ConnectionId old_conn_b = peer_b.connection;

    // Missing target, zero connection_id, empty incarnation, and wrong incarnation all settle as Invalid.
    const auto check_rejected = [&](const std::map<std::string, PeerTarget>& expected) {
        const auto seq = hub.write_bound_targets(req({{"B", "level", 99.0}}), expected);
        const auto op = *hub.operation(seq);
        CHECK(op.done());
        const auto tb = target(op, "B");
        CHECK(tb.status == TargetStatus::Invalid);
        CHECK(!tb.reason.empty());
        CHECK(tb.applied_writes == std::optional<std::uint32_t>{0});
        CHECK(!tb.failed_write.has_value());
        {
            const std::lock_guard lock(peer_b.link->mutex);
            CHECK(peer_b.link->queue.empty());
        }
        CHECK_EQ(peer_b.level, 7.0);
    };
    check_rejected({});
    check_rejected({{"B", PeerTarget{ConnectionId{0}, "b1"}}});
    check_rejected({{"B", PeerTarget{old_conn_b, ""}}});
    check_rejected({{"B", PeerTarget{old_conn_b, "b-other"}}});

    // Reconnect same incarnation: old connection_id fails even with matching incarnation;
    // sibling peer A in the same write proceeds and applies normally.
    peer_b.connect();
    const ConnectionId new_conn_b = peer_b.connection;
    CHECK(new_conn_b != old_conn_b);
    {
        const auto seq = hub.write_bound_targets(
            req({{"A", "level", 20.0}, {"B", "level", 88.0}}),
            {{"A", PeerTarget{conn_a, "a1"}}, {"B", PeerTarget{old_conn_b, "b1"}}});
        auto op = *hub.operation(seq);
        CHECK(target(op, "A").status == TargetStatus::Sent);
        CHECK(target(op, "B").status == TargetStatus::Invalid);
        CHECK(target(op, "B").applied_writes == std::optional<std::uint32_t>{0});
        CHECK(!target(op, "B").failed_write.has_value());
        {
            const std::lock_guard lock(peer_b.link->mutex);
            CHECK(peer_b.link->queue.empty());
        }
        peer_a.step(at(10ms));
        peer_b.step(at(10ms));
        op = *hub.operation(seq);
        CHECK(op.done());
        CHECK(target(op, "A").status == TargetStatus::Applied);
        CHECK_EQ(peer_a.level, 20.0);
        CHECK_EQ(peer_b.level, 7.0);
    }

    // Matching (incarnation, new_conn_b) succeeds.
    {
        const auto seq = hub.write_bound_targets(
            req({{"B", "level", 33.0}}),
            {{"B", PeerTarget{new_conn_b, "b1"}}});
        CHECK(status_of(hub, seq, "B") == TargetStatus::Sent);
        peer_b.step(at(20ms));
        CHECK(status_of(hub, seq, "B") == TargetStatus::Applied);
        CHECK_EQ(peer_b.level, 33.0);
    }

    // Bound command queued in outbox while an earlier send is in flight must be rejected as Invalid
    // (never sent on the replacement link) if the same incarnation reconnects before flush pops it.
    {
        struct BlockingLink final : AgentLink
        {
            std::mutex m;
            std::condition_variable cv;
            bool entered = false;
            bool release = false;
            std::vector<Command> sent;
            bool send(const Command& c) override
            {
                std::unique_lock lk(m);
                sent.push_back(c);
                entered = true;
                cv.notify_all();
                cv.wait(lk, [&] { return release; });
                return true;
            }
        };
        Hub race_hub;
        Agent agent;
        double level = 5.0;
        agent.input("level", &level);
        auto link1 = std::make_shared<BlockingLink>();
        auto link2 = std::make_shared<BlockingLink>();
        const ConnectionId c1 = race_hub.agent_connected(PeerHello{"B", "b1", agent.schema(), 16}, link1);

        // Thread 1 starts send() on c1 and blocks inside link1->send().
        std::uint64_t seq1 = 0;
        std::thread t1([&] {
            seq1 = race_hub.write_bound_targets(req({{"B", "level", 10.0}}), {{"B", PeerTarget{c1, "b1"}}});
        });
        {
            std::unique_lock lk(link1->m);
            CHECK(link1->cv.wait_for(lk, 5s, [&] { return link1->entered; }));
        }

        // Thread 2 queues a second bound write for c1 while entry.sending == true (stays in outbox).
        const auto seq2 = race_hub.write_bound_targets(req({{"B", "level", 20.0}}), {{"B", PeerTarget{c1, "b1"}}});
        CHECK(status_of(race_hub, seq2, "B") == TargetStatus::Sent);

        // Same incarnation reconnects on link2 (new ConnectionId c2) before seq2 leaves outbox.
        const ConnectionId c2 = race_hub.agent_connected(PeerHello{"B", "b1", agent.schema(), 16}, link2);
        CHECK(c2 != c1);
        {
            const std::lock_guard lk(link1->m);
            link1->release = true;
            link1->cv.notify_all();
        }
        t1.join();
        CHECK(seq1 != 0);

        const auto op2 = *race_hub.operation(seq2);
        CHECK(op2.done());
        CHECK(target(op2, "B").status == TargetStatus::Invalid);
        CHECK(target(op2, "B").applied_writes == std::optional<std::uint32_t>{0});
        CHECK(!target(op2, "B").failed_write.has_value());
        {
            const std::lock_guard lk(link2->m);
            CHECK(link2->sent.empty());
        }
    }
}

TEST_CASE(control_hub_write_bound_empty_braces_unambiguous_in_cpp20)
{
    Hub hub;
    FakePeer peer_a("A", "a1", hub);
    FakePeer peer_b("B", "b1", hub);
    peer_a.level = 3.0;
    peer_b.level = 4.0;
    peer_a.connect();
    peer_b.connect();

    // Passing `{}` directly must compile unambiguously in C++20 for both write_bound and
    // write_bound_targets, rejecting all targets as Invalid with applied_writes = 0 and 0 sends.
    const auto seq1 = hub.write_bound(req({{"A", "level", 11.0}, {"B", "level", 22.0}}), {});
    const auto seq2 = hub.write_bound_targets(req({{"A", "level", 33.0}, {"B", "level", 44.0}}), {});
    CHECK(seq1 < seq2);
    for (const auto seq : {seq1, seq2})
    {
        const auto op = *hub.operation(seq);
        CHECK(op.done());
        for (const char* name : {"A", "B"})
        {
            const auto t = target(op, name);
            CHECK(t.status == TargetStatus::Invalid);
            CHECK(!t.reason.empty());
            CHECK(t.applied_writes == std::optional<std::uint32_t>{0});
            CHECK(!t.failed_write.has_value());
        }
    }
    {
        const std::lock_guard lock_a(peer_a.link->mutex);
        CHECK(peer_a.link->queue.empty());
    }
    {
        const std::lock_guard lock_b(peer_b.link->mutex);
        CHECK(peer_b.link->queue.empty());
    }
    CHECK_EQ(peer_a.level, 3.0);
    CHECK_EQ(peer_b.level, 4.0);
}

TEST_CASE(control_hub_admit_bound_targets_splits_admission_from_flush)
{
    HubOptions opts;
    opts.max_operations = 1;
    Hub hub(opts);
    FakePeer peer_a("A", "a1", hub);
    peer_a.level = 1.0;
    peer_a.connect();

    // admit_bound_targets() allocates seq and captures snapshot without invoking AgentLink::send().
    const auto admitted = hub.admit_bound_targets(
        req({{"A", "level", 42.0}}),
        {{"A", PeerTarget{peer_a.connection, "a1"}}});
    CHECK(admitted.seq != 0);
    CHECK_EQ(admitted.to_flush.size(), std::size_t{1});
    CHECK(admitted.snapshot.has_value());
    CHECK_EQ(admitted.snapshot->seq, admitted.seq);
    CHECK(target(*admitted.snapshot, "A").status == TargetStatus::Sent);
    {
        const std::lock_guard lock(peer_a.link->mutex);
        CHECK(peer_a.link->queue.empty());
    }

    hub.flush_admitted(admitted);
    {
        const std::lock_guard lock(peer_a.link->mutex);
        CHECK_EQ(peer_a.link->queue.size(), std::size_t{1});
    }
    peer_a.step(at(10ms));
    CHECK_EQ(peer_a.level, 42.0);
    CHECK(status_of(hub, admitted.seq, "A") == TargetStatus::Applied);

    // An immediate-invalid admitted write retains its snapshot even if evicted from operations_.
    const auto bad1 = hub.admit_bound_targets(req({{"A", "level", 99.0}}), {});
    const auto bad2 = hub.admit_bound_targets(req({{"A", "level", 98.0}}), {});
    CHECK(!hub.operation(bad1.seq).has_value()); // evicted because max_operations == 1
    CHECK(bad1.snapshot.has_value());
    CHECK(bad1.snapshot->done());
    CHECK(target(*bad1.snapshot, "A").status == TargetStatus::Invalid);
    CHECK(target(*bad1.snapshot, "A").applied_writes == std::optional<std::uint32_t>{0});
    CHECK(bad1.to_flush.empty());
    CHECK(bad2.to_flush.empty());
    hub.flush_admitted(bad1);
    hub.flush_admitted(bad2);
}

TEST_CASE(control_hub_schedules_sample_at_matches_agent_with_actual_first_step)
{
    // Invalid inputs and times before actual first_step never schedule a sample.
    CHECK(!schedules_sample_at(at(-1ms), 10ms, 10ms, at(0ms)));
    CHECK(!schedules_sample_at(at(0ms), 10ms, 10ms, at(-1ms)));
    CHECK(!schedules_sample_at(at(55ms), 0ms, 10ms, at(55ms)));
    CHECK(!schedules_sample_at(at(55ms), -10ms, 10ms, at(55ms)));
    CHECK(!schedules_sample_at(at(50ms), 20ms, 20ms, at(55ms))); // before first_step
    CHECK(!schedules_sample_at(at(60ms), 20ms, 20ms, at(55ms))); // 0-origin multiple, off F + k*step grid
    CHECK(schedules_sample_at(at(55ms), 20ms, 20ms, at(55ms)));
    CHECK(schedules_sample_at(at(75ms), 20ms, 20ms, at(55ms)));

    // 3-arg 0-origin overload matches 4-arg overload with first_step == 0.
    for (int t_ms = 0; t_ms <= 60; ++t_ms)
    {
        for (const auto& [step, sp] : std::vector<std::pair<SimDuration, SimDuration>>{
                 {10ms, 0ms}, {10ms, 10ms}, {5ms, 10ms}, {7ms, 10ms}, {10ms, 30ms}})
        {
            CHECK_EQ(schedules_sample_at(at(std::chrono::milliseconds(t_ms)), step, sp),
                     schedules_sample_at(at(std::chrono::milliseconds(t_ms)), step, sp, at(0ms)));
        }
    }

    // Direct cross-check against real control::Agent::on_step_end() across F = 0, off-grid F > 0,
    // sample_period == 0, sample_period == step, decimated sample_period > step, and non-divisible ratios.
    struct Case
    {
        SimTime first_step;
        SimDuration step;
        SimDuration sample_period;
        int steps;
    };
    const std::vector<Case> cases = {
        {at(0ms), 10ms, 0ms, 20},
        {at(0ms), 10ms, 10ms, 20},
        {at(0ms), 5ms, 10ms, 25},
        {at(0ms), 7ms, 10ms, 25},
        {at(55ms), 20ms, 0ms, 15},
        {at(55ms), 20ms, 20ms, 15},
        {at(55ms), 20ms, 40ms, 15},
        {at(55ms), 25ms, 10ms, 15}, // off-grid step > sample_period > 0
        {at(805ms), 10ms, 0ms, 20},
        {at(805ms), 10ms, 10ms, 20},
        {at(805ms), 10ms, 30ms, 25}, // execution anchored to F=805ms, decimation anchored to absolute multiples of 30ms
        {at(15ms), 7ms, 10ms, 25},
    };
    for (const Case& c : cases)
    {
        AgentOptions opts;
        opts.sample_period = c.sample_period;
        Agent agent(opts);
        double x = 0.0;
        agent.output("x", &x);
        agent.complete_schema();

        std::vector<SimTime> sampled_times;
        std::vector<std::uint64_t> sampled_seqs;
        agent.set_step_sink([&](SimTime now, const Snapshot* sample) {
            if (sample != nullptr)
            {
                sampled_times.push_back(now);
                sampled_seqs.push_back(sample->sequence);
            }
        });

        for (int k = 0; k < c.steps; ++k)
        {
            const SimTime t = c.first_step + c.step * k;
            const std::size_t before = sampled_times.size();
            agent.on_step_begin(t);
            agent.on_step_end(t);
            const bool agent_sampled = sampled_times.size() > before;
            CHECK_EQ(schedules_sample_at(t, c.step, c.sample_period, c.first_step), agent_sampled);
            if (k == 0)
            {
                // Actual first step ALWAYS emits sequence == 1 regardless of sample_period or F.
                CHECK(agent_sampled);
                CHECK_EQ(sampled_seqs.front(), std::uint64_t{1});
                CHECK(sampled_times.front() == c.first_step);
            }
            // Off-grid time between this step and the next step is never scheduled.
            if (c.step > 1ms)
            {
                CHECK(!schedules_sample_at(t + 1ms, c.step, c.sample_period, c.first_step));
            }
        }
    }
}

TEST_CASE(control_hub_generation_first_step_reconnect_restart_and_unobserved)
{
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };

    const auto make_agent = [](SimDuration sample_period) {
        AgentOptions opts;
        opts.sample_period = sample_period;
        auto agent = std::make_unique<Agent>(opts);
        agent->output("x", [] { return 1.0; });
        agent->complete_schema();
        return agent;
    };

    Hub hub;
    const auto peer_first_step = [&](const std::string& name) -> std::optional<SimTime> {
        for (const auto& p : hub.peers())
        {
            if (p.participant == name)
            {
                return p.first_step;
            }
        }
        return std::nullopt;
    };

    // 1. Observed at time 0 is strictly distinct from unobserved (std::nullopt).
    {
        auto agent0 = make_agent(10ms);
        PeerHello h0{"ZeroPeer", "z1", agent0->schema(), 4};
        h0.virtual_time = true;
        h0.step = 10ms;
        h0.sample_period = 10ms;
        const auto c0 = hub.agent_connected(h0, std::make_shared<NoopLink>());

        CHECK(!peer_first_step("ZeroPeer").has_value());
        CHECK(!hub.latest_of({"ZeroPeer"}).front().first_step.has_value());

        agent0->on_step_begin(at(0ms));
        agent0->on_step_end(at(0ms));
        const Snapshot s0 = agent0->latest();
        CHECK_EQ(s0.sequence, std::uint64_t{1});
        hub.agent_values(c0, s0);

        const auto fs_peer = peer_first_step("ZeroPeer");
        const auto fs_latest = hub.latest_of({"ZeroPeer"}).front().first_step;
        CHECK(fs_peer.has_value());
        CHECK(*fs_peer == at(0ms));
        CHECK(fs_latest.has_value());
        CHECK(*fs_latest == at(0ms));
    }

    // 2. First sample received by Hub with sequence > 1 (missed seq == 1) or sequence == 0 MUST stay unobserved.
    {
        auto agent = make_agent(20ms);
        PeerHello h{"MissedSeq1", "m1", agent->schema(), 4};
        h.virtual_time = true;
        h.step = 20ms;
        h.sample_period = 20ms;
        const auto c1 = hub.agent_connected(h, std::make_shared<NoopLink>());

        // sequence == 0 is not a real first step.
        hub.agent_values(c1, Snapshot{at(55ms), 0, {Value{1.0}}});
        CHECK(!peer_first_step("MissedSeq1").has_value());
        CHECK(!hub.latest_of({"MissedSeq1"}).front().first_step.has_value());

        // Real Agent runs step 1 (55ms, seq=1) which is NOT delivered to Hub, then step 2 (75ms, seq=2) IS delivered.
        agent->on_step_begin(at(55ms));
        agent->on_step_end(at(55ms));
        CHECK_EQ(agent->latest().sequence, std::uint64_t{1});
        agent->on_step_begin(at(75ms));
        agent->on_step_end(at(75ms));
        const Snapshot s2 = agent->latest();
        CHECK_EQ(s2.sequence, std::uint64_t{2});
        hub.agent_values(c1, s2);

        CHECK(!peer_first_step("MissedSeq1").has_value());
        CHECK(!hub.latest_of({"MissedSeq1"}).front().first_step.has_value());

        // Same-generation reconnect followed by seq == 3 still stays unobserved (never estimated).
        hub.agent_disconnected(c1);
        const auto c2 = hub.agent_connected(h, std::make_shared<NoopLink>());
        agent->on_step_begin(at(95ms));
        agent->on_step_end(at(95ms));
        hub.agent_values(c2, agent->latest());
        CHECK(!peer_first_step("MissedSeq1").has_value());
        CHECK(!hub.latest_of({"MissedSeq1"}).front().first_step.has_value());
    }

    // 3. Same-generation reconnect preserves first_step; new-generation restart resets to unobserved until new seq == 1.
    {
        auto gen1 = make_agent(20ms);
        PeerHello h1{"LatePeer", "inc1", gen1->schema(), 4};
        h1.virtual_time = true;
        h1.step = 20ms;
        h1.sample_period = 20ms;
        const auto c1 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(!peer_first_step("LatePeer").has_value());

        gen1->on_step_begin(at(55ms));
        gen1->on_step_end(at(55ms));
        hub.agent_values(c1, gen1->latest());
        CHECK(peer_first_step("LatePeer") == std::optional<SimTime>{at(55ms)});
        CHECK(hub.latest_of({"LatePeer"}).front().first_step == std::optional<SimTime>{at(55ms)});

        // Disconnect preserves first_step alongside incarnation/connection_id.
        hub.agent_disconnected(c1);
        CHECK(peer_first_step("LatePeer") == std::optional<SimTime>{at(55ms)});
        CHECK(hub.latest_of({"LatePeer"}).front().first_step == std::optional<SimTime>{at(55ms)});

        // Same-generation reconnect (inc1, new conn c2) preserves first_step == 55ms and does not overwrite on seq == 2.
        const auto c2 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(c2 != c1);
        CHECK(peer_first_step("LatePeer") == std::optional<SimTime>{at(55ms)});
        CHECK(hub.latest_of({"LatePeer"}).front().first_step == std::optional<SimTime>{at(55ms)});

        gen1->on_step_begin(at(75ms));
        gen1->on_step_end(at(75ms));
        hub.agent_values(c2, gen1->latest());
        CHECK(peer_first_step("LatePeer") == std::optional<SimTime>{at(55ms)});
        CHECK(hub.latest_of({"LatePeer"}).front().first_step == std::optional<SimTime>{at(55ms)});

        // New-generation restart (inc2, conn c3) resets first_step to unobserved immediately.
        auto gen2 = make_agent(20ms);
        PeerHello h2{"LatePeer", "inc2", gen2->schema(), 4};
        h2.virtual_time = true;
        h2.step = 20ms;
        h2.sample_period = 20ms;
        const auto c3 = hub.agent_connected(h2, std::make_shared<NoopLink>());
        CHECK(!peer_first_step("LatePeer").has_value());
        CHECK(!hub.latest_of({"LatePeer"}).front().first_step.has_value());
        {
            const auto all_live = hub.latest_of({});
            const auto it = std::find_if(all_live.begin(), all_live.end(),
                                         [](const LatestValues& v) { return v.participant == "LatePeer"; });
            CHECK(it != all_live.end());
            CHECK(!it->first_step.has_value());
        }

        // If gen2 misses seq == 1 and delivers seq == 2, first_step stays unobserved.
        gen2->on_step_begin(at(520ms));
        gen2->on_step_end(at(520ms));
        gen2->on_step_begin(at(540ms));
        gen2->on_step_end(at(540ms));
        hub.agent_values(c3, gen2->latest());
        CHECK(!peer_first_step("LatePeer").has_value());
        CHECK(!hub.latest_of({"LatePeer"}).front().first_step.has_value());

        // New-generation restart (inc3, conn c4) delivering real seq == 1 at 805ms latches 805ms.
        auto gen3 = make_agent(20ms);
        PeerHello h3{"LatePeer", "inc3", gen3->schema(), 4};
        h3.virtual_time = true;
        h3.step = 20ms;
        h3.sample_period = 20ms;
        const auto c4 = hub.agent_connected(h3, std::make_shared<NoopLink>());
        CHECK(!peer_first_step("LatePeer").has_value());
        gen3->on_step_begin(at(805ms));
        gen3->on_step_end(at(805ms));
        hub.agent_values(c4, gen3->latest());
        CHECK(peer_first_step("LatePeer") == std::optional<SimTime>{at(805ms)});
        CHECK(hub.latest_of({"LatePeer"}).front().first_step == std::optional<SimTime>{at(805ms)});

        // Replacing inc3 with inc4 (no sample) and reconnecting inc3 does NOT carry over stale 805ms.
        PeerHello h4{"LatePeer", "inc4", gen3->schema(), 4};
        static_cast<void>(hub.agent_connected(h4, std::make_shared<NoopLink>()));
        CHECK(!peer_first_step("LatePeer").has_value());
        CHECK(!hub.latest_of({"LatePeer"}).front().first_step.has_value());
        static_cast<void>(hub.agent_connected(h3, std::make_shared<NoopLink>()));
        CHECK(!peer_first_step("LatePeer").has_value());
        CHECK(!hub.latest_of({"LatePeer"}).front().first_step.has_value());
    }

    // 4. No-sample incarnation switch, ABA incarnation reuse (direct replacement and explicit disconnect),
    //    and Hub::forget_peer() + same-incarnation re-registration all reset first_step cleanly.
    {
        auto schema_agent = make_agent(20ms);
        PeerHello h1{"CyclePeer", "inc1", schema_agent->schema(), 4};
        h1.virtual_time = true;
        h1.step = 20ms;
        h1.sample_period = 20ms;
        PeerHello h2 = h1;
        h2.incarnation = "inc2";

        const auto check_unobserved = [&](Hub& h, const std::string& name) {
            bool found_peer = false;
            for (const auto& p : h.peers())
            {
                if (p.participant == name)
                {
                    found_peer = true;
                    CHECK(!p.first_step.has_value());
                }
            }
            CHECK(found_peer);
            CHECK(!h.latest_of({name}).front().first_step.has_value());
            const auto all_live = h.latest_of({});
            const auto it = std::find_if(all_live.begin(), all_live.end(),
                                         [&](const LatestValues& v) { return v.participant == name; });
            CHECK(it != all_live.end());
            CHECK(!it->first_step.has_value());
        };
        const auto check_observed = [&](Hub& h, const std::string& name, SimTime expected) {
            bool found_peer = false;
            for (const auto& p : h.peers())
            {
                if (p.participant == name)
                {
                    found_peer = true;
                    CHECK(p.first_step == std::optional<SimTime>{expected});
                }
            }
            CHECK(found_peer);
            CHECK(h.latest_of({name}).front().first_step == std::optional<SimTime>{expected});
            const auto all_live = h.latest_of({});
            const auto it = std::find_if(all_live.begin(), all_live.end(),
                                         [&](const LatestValues& v) { return v.participant == name; });
            CHECK(it != all_live.end());
            CHECK(it->first_step == std::optional<SimTime>{expected});
        };

        // 4a. No-sample incarnation switch: inc1(seq=1 @ 55ms) -> inc2(no sample) -> unobserved.
        {
            Hub h;
            const auto c1 = h.agent_connected(h1, std::make_shared<NoopLink>());
            h.agent_values(c1, Snapshot{at(55ms), 1, {Value{1.0}}});
            check_observed(h, "CyclePeer", at(55ms));

            static_cast<void>(h.agent_connected(h2, std::make_shared<NoopLink>()));
            check_unobserved(h, "CyclePeer");
        }

        // 4b. ABA direct replacement: inc1(55ms) -> inc2(no sample) -> inc1:
        //     unobserved before sample, stays unobserved on seq=2 @ 75ms, latches 900ms on seq=1 @ 900ms.
        {
            Hub h;
            const auto c1 = h.agent_connected(h1, std::make_shared<NoopLink>());
            h.agent_values(c1, Snapshot{at(55ms), 1, {Value{1.0}}});
            check_observed(h, "CyclePeer", at(55ms));

            static_cast<void>(h.agent_connected(h2, std::make_shared<NoopLink>()));
            check_unobserved(h, "CyclePeer");

            const auto c3 = h.agent_connected(h1, std::make_shared<NoopLink>());
            check_unobserved(h, "CyclePeer");
            h.agent_values(c3, Snapshot{at(75ms), 2, {Value{2.0}}});
            check_unobserved(h, "CyclePeer");

            static_cast<void>(h.agent_connected(h2, std::make_shared<NoopLink>()));
            check_unobserved(h, "CyclePeer");

            const auto c4 = h.agent_connected(h1, std::make_shared<NoopLink>());
            check_unobserved(h, "CyclePeer");
            h.agent_values(c4, Snapshot{at(900ms), 1, {Value{3.0}}});
            check_observed(h, "CyclePeer", at(900ms));
        }

        // 4c. ABA via explicit disconnects: inc1(55ms) -> disc -> inc2(no sample) -> disc -> inc1:
        //     unobserved before sample, stays unobserved on seq=2 @ 75ms, latches 900ms on seq=1 @ 900ms.
        {
            Hub h;
            const auto c1 = h.agent_connected(h1, std::make_shared<NoopLink>());
            h.agent_values(c1, Snapshot{at(55ms), 1, {Value{1.0}}});
            h.agent_disconnected(c1);
            check_observed(h, "CyclePeer", at(55ms));

            const auto c2 = h.agent_connected(h2, std::make_shared<NoopLink>());
            check_unobserved(h, "CyclePeer");
            h.agent_disconnected(c2);
            check_unobserved(h, "CyclePeer");

            const auto c3 = h.agent_connected(h1, std::make_shared<NoopLink>());
            check_unobserved(h, "CyclePeer");
            h.agent_values(c3, Snapshot{at(75ms), 2, {Value{2.0}}});
            check_unobserved(h, "CyclePeer");
            h.agent_disconnected(c3);

            const auto c4 = h.agent_connected(h2, std::make_shared<NoopLink>());
            h.agent_disconnected(c4);

            const auto c5 = h.agent_connected(h1, std::make_shared<NoopLink>());
            check_unobserved(h, "CyclePeer");
            h.agent_values(c5, Snapshot{at(900ms), 1, {Value{3.0}}});
            check_observed(h, "CyclePeer", at(900ms));
        }

        // 4d. Hub::forget_peer() + re-registration with same incarnation inc1:
        //     unobserved before sample, stays unobserved on seq=2 @ 75ms, latches 900ms on seq=1 @ 900ms.
        {
            Hub h;
            const auto c1 = h.agent_connected(h1, std::make_shared<NoopLink>());
            h.agent_values(c1, Snapshot{at(55ms), 1, {Value{1.0}}});
            check_observed(h, "CyclePeer", at(55ms));
            CHECK(!h.forget_peer("CyclePeer")); // still connected: rejected, preserves first_step
            check_observed(h, "CyclePeer", at(55ms));

            h.agent_disconnected(c1);
            CHECK(h.forget_peer("CyclePeer"));
            CHECK(h.peers().empty());
            CHECK(!h.latest_of({"CyclePeer"}).front().first_step.has_value());

            const auto c2 = h.agent_connected(h1, std::make_shared<NoopLink>());
            check_unobserved(h, "CyclePeer");
            h.agent_values(c2, Snapshot{at(75ms), 2, {Value{2.0}}});
            check_unobserved(h, "CyclePeer");

            h.agent_disconnected(c2);
            CHECK(h.forget_peer("CyclePeer"));
            const auto c3 = h.agent_connected(h1, std::make_shared<NoopLink>());
            check_unobserved(h, "CyclePeer");
            h.agent_values(c3, Snapshot{at(900ms), 1, {Value{3.0}}});
            check_observed(h, "CyclePeer", at(900ms));
        }
    }

    // 5. mark_run_ending() latches first_step for include_ended reads and clears it on fault end.
    {
        Hub end_hub;
        auto a1 = make_agent(10ms);
        auto a2 = make_agent(10ms);
        PeerHello h1{"CleanEnd", "ce1", a1->schema(), 4};
        PeerHello h2{"FaultEnd", "fe1", a2->schema(), 4};
        const auto c1 = end_hub.agent_connected(h1, std::make_shared<NoopLink>());
        const auto c2 = end_hub.agent_connected(h2, std::make_shared<NoopLink>());
        a1->on_step_begin(at(35ms));
        a1->on_step_end(at(35ms));
        a2->on_step_begin(at(45ms));
        a2->on_step_end(at(45ms));
        end_hub.agent_values(c1, a1->latest());
        end_hub.agent_values(c2, a2->latest());

        end_hub.mark_run_ending();
        // In-flight seq == 1 arriving after mark_run_ending() on a connected latched peer also latches run_end.first_step.
        auto a3 = make_agent(10ms);
        // Connect before mark_run_ending in a fresh hub to verify post-mark_run_ending in-flight seq == 1 latching.
        {
            Hub inflight_hub;
            PeerHello h3{"InflightEnd", "ie1", a3->schema(), 4};
            const auto c3 = inflight_hub.agent_connected(h3, std::make_shared<NoopLink>());
            inflight_hub.mark_run_ending();
            CHECK(!inflight_hub.latest_of({"InflightEnd"}, /*include_ended=*/true).front().first_step.has_value());
            a3->on_step_begin(at(65ms));
            a3->on_step_end(at(65ms));
            inflight_hub.agent_values(c3, a3->latest());
            inflight_hub.agent_ended(c3, "done", /*clean=*/true);
            CHECK(inflight_hub.latest_of({"InflightEnd"}, /*include_ended=*/true).front().first_step ==
                  std::optional<SimTime>{at(65ms)});
        }
        end_hub.agent_ended(c1, "done", /*clean=*/true);
        end_hub.agent_ended(c2, "fault", /*clean=*/false);

        const auto ended_named = end_hub.latest_of({"CleanEnd", "FaultEnd"}, /*include_ended=*/true);
        CHECK(ended_named[0].first_step == std::optional<SimTime>{at(35ms)});
        CHECK(!ended_named[1].first_step.has_value());
        const auto ended_all = end_hub.latest_of({}, /*include_ended=*/true);
        CHECK_EQ(ended_all.size(), std::size_t{2});
        CHECK(ended_all[0].participant == "CleanEnd" && ended_all[0].first_step == std::optional<SimTime>{at(35ms)});
        CHECK(ended_all[1].participant == "FaultEnd" && !ended_all[1].first_step.has_value());
    }
}

TEST_CASE(control_hub_wait_settled_uses_observed_first_step_and_preserves_unobserved_wait)
{
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };

    Hub hub;

    // 1. Off-grid late-joiner (step=20ms, sample_period=20ms, F=55ms):
    //    - While unobserved (first_step == nullopt), wait_settled preserves existing waiting guarantees.
    //    - Once seq == 1 arrives at 55ms, 60ms settles immediately (off F + 20k grid) while 75ms waits.
    {
        AgentOptions opts;
        opts.sample_period = 20ms;
        Agent agent(opts);
        agent.output("x", [] { return 1.0; });
        agent.complete_schema();

        PeerHello h{"Late", "l1", agent.schema(), 4};
        h.virtual_time = true;
        h.step = 20ms;
        h.sample_period = 20ms;
        const auto c1 = hub.agent_connected(h, std::make_shared<NoopLink>());

        // Unobserved: existing waiting guarantees remain intact (0ms and 20ms are unsettled).
        CHECK(!hub.latest_of({"Late"}).front().first_step.has_value());
        CHECK(!hub.wait_settled({"Late"}, at(0ms), 0ms));
        CHECK(!hub.wait_settled({"Late"}, at(20ms), 0ms));

        // Actual first step at 55ms (seq == 1).
        agent.on_step_begin(at(55ms));
        agent.on_step_end(at(55ms));
        hub.agent_values(c1, agent.latest());
        CHECK(hub.latest_of({"Late"}).front().first_step == std::optional<SimTime>{at(55ms)});

        // 50ms (< F) and 60ms (0-origin multiple, NOT on 55 + 20k) settle immediately without hanging.
        CHECK(hub.wait_settled({"Late"}, at(50ms), 0ms));
        CHECK(hub.wait_settled({"Late"}, at(60ms), 0ms));
        CHECK(all_settled_at(hub.latest_of({"Late"}), at(60ms)));
        CHECK(all_settled_at(hub.latest_of({}), at(60ms)));

        // 75ms IS on 55 + 20k: unsettled until real Agent publishes seq == 2 at 75ms.
        CHECK(!hub.wait_settled({"Late"}, at(75ms), 0ms));
        CHECK(!all_settled_at(hub.latest_of({"Late"}), at(75ms)));
        CHECK(!all_settled_at(hub.latest_of({}), at(75ms)));
        agent.on_step_begin(at(75ms));
        agent.on_step_end(at(75ms));
        const Snapshot s2 = agent.latest();
        std::thread pub([&] {
            std::this_thread::sleep_for(10ms);
            hub.agent_values(c1, s2);
        });
        CHECK(hub.wait_settled({"Late"}, at(75ms), scaled_timeout(2000ms)));
        pub.join();
        CHECK(hub.wait_settled({"Late"}, at(75ms), 0ms));
        CHECK(all_settled_at(hub.latest_of({"Late"}), at(75ms)));
        CHECK(all_settled_at(hub.latest_of({}), at(75ms)));

        // Same-generation reconnect preserves first_step == 55ms while clearing has_live_sample:
        // 80ms (off 55 + 20k) settles immediately; 95ms (on 55 + 20k) waits for live sample on c2.
        hub.agent_disconnected(c1);
        const auto c2 = hub.agent_connected(h, std::make_shared<NoopLink>());
        CHECK(hub.wait_settled({"Late"}, at(80ms), 0ms));
        CHECK(!hub.wait_settled({"Late"}, at(95ms), 0ms));
        agent.on_step_begin(at(95ms));
        agent.on_step_end(at(95ms));
        hub.agent_values(c2, agent.latest());
        CHECK(hub.wait_settled({"Late"}, at(95ms), 0ms));
    }

    // 2. Decimated off-grid late-joiner (step=10ms, sample_period=30ms, F=805ms):
    //    real Agent samples at 805ms, 815ms, skips 825ms and 835ms, then samples at 845ms.
    {
        AgentOptions opts;
        opts.sample_period = 30ms;
        Agent agent(opts);
        agent.output("x", [] { return 2.0; });
        agent.complete_schema();

        PeerHello h{"Decim", "d1", agent.schema(), 4};
        h.virtual_time = true;
        h.step = 10ms;
        h.sample_period = 30ms;
        const auto conn = hub.agent_connected(h, std::make_shared<NoopLink>());

        agent.on_step_begin(at(805ms));
        agent.on_step_end(at(805ms));
        hub.agent_values(conn, agent.latest());
        CHECK(hub.latest_of({"Decim"}).front().first_step == std::optional<SimTime>{at(805ms)});

        // 815ms crosses absolute multiple 810ms -> Agent WILL sample -> unsettled until delivered.
        CHECK(!hub.wait_settled({"Decim"}, at(815ms), 0ms));
        agent.on_step_begin(at(815ms));
        agent.on_step_end(at(815ms));
        hub.agent_values(conn, agent.latest());
        CHECK(hub.wait_settled({"Decim"}, at(815ms), 0ms));

        // 825ms and 835ms do NOT cross 840ms -> Agent skips -> settled immediately.
        agent.on_step_begin(at(825ms));
        agent.on_step_end(at(825ms));
        CHECK(hub.wait_settled({"Decim"}, at(825ms), 0ms));
        agent.on_step_begin(at(835ms));
        agent.on_step_end(at(835ms));
        CHECK(hub.wait_settled({"Decim"}, at(835ms), 0ms));

        // 845ms crosses 840ms -> Agent samples -> unsettled until delivered.
        CHECK(!hub.wait_settled({"Decim"}, at(845ms), 0ms));
        agent.on_step_begin(at(845ms));
        agent.on_step_end(at(845ms));
        hub.agent_values(conn, agent.latest());
        CHECK(hub.wait_settled({"Decim"}, at(845ms), 0ms));
    }

    // 3. Missing seq == 1 leaves first_step unobserved and does not weaken wait_settled().
    {
        AgentOptions opts;
        opts.sample_period = 20ms;
        Agent agent(opts);
        agent.output("x", [] { return 3.0; });
        agent.complete_schema();

        PeerHello h{"NoSeq1", "n1", agent.schema(), 4};
        h.virtual_time = true;
        h.step = 20ms;
        h.sample_period = 20ms;
        const auto conn = hub.agent_connected(h, std::make_shared<NoopLink>());

        hub.agent_values(conn, Snapshot{at(55ms), 2, {Value{3.0}}});
        CHECK(!hub.latest_of({"NoSeq1"}).front().first_step.has_value());
        CHECK(!hub.wait_settled({"NoSeq1"}, at(60ms), 0ms));
    }
}

TEST_CASE(control_hub_with_connected_peer_binds_connection_and_optional_incarnation)
{
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };

    Hub hub;
    hub.retain_incarnation_history("");
    hub.retain_incarnation_history("Ecu");
    hub.retain_incarnation_history("Ecu");
    Agent schema_agent;
    schema_agent.output("x", [] { return 1.0; });
    schema_agent.complete_schema();
    const auto make_hello = [&](std::string inc) {
        PeerHello h;
        h.participant = "Ecu";
        h.incarnation = std::move(inc);
        h.schema = schema_agent.schema();
        h.max_pending = 4;
        return h;
    };

    // 1. Before any live sample arrives: with_connected_peer matches both explicit incarnation and
    //    empty incarnation (connection_id-only), reports incarnation_generation == 1, while
    //    with_live_connection still requires a live sample and non-empty incarnation.
    const ConnectionId c1 = hub.agent_connected(make_hello("inc-1"), std::make_shared<NoopLink>());
    CHECK(c1 != 0);
    {
        ConnectionId seen_conn = 0;
        std::string seen_inc;
        std::uint64_t seen_gen = 0;
        CHECK(hub.with_connected_peer("Ecu", c1, "inc-1",
                                      [&](ConnectionId conn, std::string_view inc, std::uint64_t gen) {
                                          seen_conn = conn;
                                          seen_inc.assign(inc);
                                          seen_gen = gen;
                                      }));
        CHECK_EQ(seen_conn, c1);
        CHECK(seen_inc == "inc-1");
        CHECK_EQ(seen_gen, std::uint64_t{1});

        seen_conn = 0;
        seen_inc.clear();
        seen_gen = 0;
        CHECK(hub.with_connected_peer("Ecu", c1, "", [&](ConnectionId conn, std::string_view inc, std::uint64_t gen) {
            seen_conn = conn;
            seen_inc.assign(inc);
            seen_gen = gen;
        }));
        CHECK_EQ(seen_conn, c1);
        CHECK(seen_inc == "inc-1");
        CHECK_EQ(seen_gen, std::uint64_t{1});

        bool live_called = false;
        CHECK(!hub.with_live_connection("Ecu", c1, "inc-1", [&] { live_called = true; }));
        CHECK(!live_called);
    }

    // Reject controls: empty participant, unknown participant, connection_id == 0, stale
    // connection_id, and mismatched non-empty incarnation.
    {
        bool called = false;
        const auto mark = [&](ConnectionId, std::string_view, std::uint64_t) { called = true; };
        CHECK(!hub.with_connected_peer("", c1, "", mark));
        CHECK(!hub.with_connected_peer("Other", c1, "", mark));
        CHECK(!hub.with_connected_peer("Ecu", 0, "", mark));
        CHECK(!hub.with_connected_peer("Ecu", c1 + 1, "", mark));
        CHECK(!hub.with_connected_peer("Ecu", c1, "inc-other", mark));
        CHECK(!called);
    }

    // Once a live sample arrives, with_live_connection matches non-empty incarnation only.
    hub.agent_values(c1, Snapshot{at(0ms), 1, {Value{1.0}}});
    CHECK(hub.with_live_connection("Ecu", c1, "inc-1", [] {}));
    CHECK(!hub.with_live_connection("Ecu", c1, "", [] {}));

    // 2. Same-generation reconnect (both after disconnect and direct): old connection rejected,
    //    new connection accepted even before a post-reconnect sample arrives, and
    //    incarnation_generation stays 1, while with_live_connection still rejects until a sample.
    hub.agent_disconnected(c1);
    CHECK(!hub.with_connected_peer("Ecu", c1, "", [](ConnectionId, std::string_view, std::uint64_t) {}));
    CHECK(!hub.with_connected_peer("Ecu", c1, "inc-1", [](ConnectionId, std::string_view, std::uint64_t) {}));

    const ConnectionId c2 = hub.agent_connected(make_hello("inc-1"), std::make_shared<NoopLink>());
    CHECK(c2 != 0 && c2 != c1);
    CHECK(!hub.with_connected_peer("Ecu", c1, "", [](ConnectionId, std::string_view, std::uint64_t) {}));
    CHECK(!hub.with_connected_peer("Ecu", c1, "inc-1", [](ConnectionId, std::string_view, std::uint64_t) {}));
    {
        ConnectionId seen_conn = 0;
        std::string seen_inc;
        std::uint64_t seen_gen = 0;
        CHECK(hub.with_connected_peer("Ecu", c2, "", [&](ConnectionId conn, std::string_view inc, std::uint64_t gen) {
            seen_conn = conn;
            seen_inc.assign(inc);
            seen_gen = gen;
        }));
        CHECK_EQ(seen_conn, c2);
        CHECK(seen_inc == "inc-1");
        CHECK_EQ(seen_gen, std::uint64_t{1});
        CHECK(hub.with_connected_peer("Ecu", c2, "inc-1", [](ConnectionId, std::string_view, std::uint64_t) {}));
        CHECK(!hub.with_live_connection("Ecu", c2, "inc-1", [] {}));
    }

    const ConnectionId c2b = hub.agent_connected(make_hello("inc-1"), std::make_shared<NoopLink>());
    CHECK(c2b != 0 && c2b != c2);
    CHECK(!hub.with_connected_peer("Ecu", c2, "", [](ConnectionId, std::string_view, std::uint64_t) {}));
    {
        std::uint64_t seen_gen = 0;
        CHECK(hub.with_connected_peer("Ecu", c2b, "inc-1",
                                      [&](ConnectionId, std::string_view, std::uint64_t gen) { seen_gen = gen; }));
        CHECK_EQ(seen_gen, std::uint64_t{1});
    }

    // 3. Different-generation replacement and ABA: stale connection and old incarnation rejected;
    //    new incarnation increments generation to 2, same-generation reconnect keeps 2, and ABA
    //    back to "inc-1" increments generation to 3.
    const ConnectionId c3 = hub.agent_connected(make_hello("inc-2"), std::make_shared<NoopLink>());
    CHECK(c3 != 0 && c3 != c2b);
    CHECK(!hub.with_connected_peer("Ecu", c2b, "", [](ConnectionId, std::string_view, std::uint64_t) {}));
    CHECK(!hub.with_connected_peer("Ecu", c3, "inc-1", [](ConnectionId, std::string_view, std::uint64_t) {}));
    {
        ConnectionId seen_conn = 0;
        std::string seen_inc;
        std::uint64_t seen_gen = 0;
        CHECK(hub.with_connected_peer("Ecu", c3, "", [&](ConnectionId conn, std::string_view inc, std::uint64_t gen) {
            seen_conn = conn;
            seen_inc.assign(inc);
            seen_gen = gen;
        }));
        CHECK_EQ(seen_conn, c3);
        CHECK(seen_inc == "inc-2");
        CHECK_EQ(seen_gen, std::uint64_t{2});
        CHECK(hub.with_connected_peer("Ecu", c3, "inc-2", [](ConnectionId, std::string_view, std::uint64_t) {}));
    }

    const ConnectionId c3b = hub.agent_connected(make_hello("inc-2"), std::make_shared<NoopLink>());
    CHECK(c3b != 0 && c3b != c3);
    {
        std::uint64_t seen_gen = 0;
        CHECK(hub.with_connected_peer("Ecu", c3b, "inc-2",
                                      [&](ConnectionId, std::string_view, std::uint64_t gen) { seen_gen = gen; }));
        CHECK_EQ(seen_gen, std::uint64_t{2});
    }

    const ConnectionId c4 = hub.agent_connected(make_hello("inc-1"), std::make_shared<NoopLink>());
    CHECK(c4 != 0 && c4 != c3b);
    {
        ConnectionId seen_conn = 0;
        std::string seen_inc;
        std::uint64_t seen_gen = 0;
        CHECK(hub.with_connected_peer("Ecu", c4, "", [&](ConnectionId conn, std::string_view inc, std::uint64_t gen) {
            seen_conn = conn;
            seen_inc.assign(inc);
            seen_gen = gen;
        }));
        CHECK_EQ(seen_conn, c4);
        CHECK(seen_inc == "inc-1");
        CHECK_EQ(seen_gen, std::uint64_t{3});
    }

    // 4. Mutual exclusion under Hub::mutex_: a concurrent agent_disconnected(c4) blocks until
    //    with_connected_peer returns, then invalidates subsequent calls immediately.
    std::promise<void> in_cb;
    auto in_cb_fut = in_cb.get_future();
    std::promise<void> disc_started;
    auto disc_started_fut = disc_started.get_future();
    std::atomic<bool> disconnect_finished{false};
    std::thread disc_thread;
    CHECK(hub.with_connected_peer("Ecu", c4, "", [&](ConnectionId conn, std::string_view inc, std::uint64_t gen) {
        CHECK_EQ(conn, c4);
        CHECK(inc == "inc-1");
        CHECK_EQ(gen, std::uint64_t{3});
        disc_thread = std::thread([&] {
            in_cb_fut.wait();
            disc_started.set_value();
            hub.agent_disconnected(c4);
            disconnect_finished.store(true, std::memory_order_release);
        });
        in_cb.set_value();
        CHECK(disc_started_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        CHECK(!disconnect_finished.load(std::memory_order_acquire));
    }));
    disc_thread.join();
    CHECK(disconnect_finished.load(std::memory_order_acquire));
    CHECK(!hub.with_connected_peer("Ecu", c4, "", [](ConnectionId, std::string_view, std::uint64_t) {}));
}

TEST_CASE(control_hub_incarnation_generation_persists_across_forget_peer)
{
    Hub hub;
    hub.retain_incarnation_history("B");
    hub.retain_incarnation_history("C");
    hub.retain_incarnation_history("D");
    hub.retain_incarnation_history("E");
    auto sub = hub.subscribe(SubscriptionOptions{.values = false, .events = false, .operations = false});

    const auto read_gen = [&](std::string_view peer, ConnectionId conn, std::string_view expected_inc = "") {
        std::uint64_t seen_gen = 0;
        std::string seen_inc;
        const bool ok =
            hub.with_connected_peer(peer, conn, expected_inc, [&](ConnectionId c, std::string_view inc, std::uint64_t gen) {
                CHECK_EQ(c, conn);
                seen_inc.assign(inc);
                seen_gen = gen;
            });
        CHECK(ok);
        return std::pair{seen_gen, seen_inc};
    };

    // 1. First connect "inc-opt-1" -> gen == 1; sequence == 1 sample latches PeerInfo::first_step.
    FakePeer b1("B", "inc-opt-1", hub);
    b1.connect();
    const ConnectionId c1 = b1.connection;
    static_cast<void>(sub->poll(0, 0ms));
    CHECK_EQ(read_gen("B", c1).first, std::uint64_t{1});
    CHECK_EQ(read_gen("B", c1, "inc-opt-1").first, std::uint64_t{1});
    b1.step(at(20ms));
    CHECK(hub.peers().front().first_step == std::optional<SimTime>(at(20ms)));
    CHECK(!hub.forget_peer("B")); // connected peer cannot be forgotten

    // 2. Disconnect + forget_peer("B") + same-incarnation reconnect "inc-opt-1":
    //    incarnation_generation stays 1, PeerEntry removal notifies subscribers and resets
    //    PeerInfo::first_step to std::nullopt, and writes on the reconnected peer still succeed.
    hub.agent_disconnected(c1);
    CHECK(hub.forget_peer("B"));
    CHECK(hub.peers().empty());
    {
        const auto updates = sub->poll(0, 0ms);
        CHECK_EQ(updates.size(), std::size_t{1});
        const auto& pu = std::get<PeerUpdate>(updates.front());
        CHECK(pu.removed);
        CHECK(pu.peer.participant == "B");
    }

    b1.connect();
    const ConnectionId c2 = b1.connection;
    CHECK(c2 != c1);
    CHECK_EQ(read_gen("B", c2).first, std::uint64_t{1});
    CHECK_EQ(read_gen("B", c2, "inc-opt-1").first, std::uint64_t{1});
    CHECK(!hub.peers().front().first_step.has_value());
    CHECK(!hub.latest_of({"B"}).front().first_step.has_value());

    const auto write_seq = hub.write(req({{"B", "level", 42.0}}, at(40ms)));
    // b1's Agent already sent sequence == 1 before forget_peer(), so its next step sends
    // sequence == 2: the write is applied while first_step stays empty (never guessed from seq > 1).
    b1.step(at(40ms));
    CHECK(status_of(hub, write_seq, "B") == TargetStatus::Applied);
    CHECK_EQ(b1.level, 42.0);
    CHECK(!hub.peers().front().first_step.has_value());

    // Disconnect + forget_peer("B") + same-incarnation reconnect erases entry.latest too, so a new
    // sequence == 1 sample latches first_step = 45ms while generation still stays 1; then
    // agent_ended + forget_peer("B") + different-incarnation replacement "inc-opt-2" advances
    // generation to 2 and clears first_step again.
    hub.agent_disconnected(c2);
    CHECK(hub.forget_peer("B"));
    b1.connect();
    const ConnectionId c2b = b1.connection;
    CHECK_EQ(read_gen("B", c2b).first, std::uint64_t{1});
    hub.agent_values(c2b, Snapshot{at(45ms), 1, {Value{42.0}, Value{false}, Value{2.0}}});
    CHECK(hub.peers().front().first_step == std::optional<SimTime>(at(45ms)));
    hub.agent_ended(c2b, "link ended");
    CHECK(hub.forget_peer("B"));
    CHECK(hub.peers().empty());

    FakePeer b2("B", "inc-opt-2", hub);
    b2.connect();
    const ConnectionId c3 = b2.connection;
    CHECK_EQ(read_gen("B", c3).first, std::uint64_t{2});
    CHECK_EQ(read_gen("B", c3, "inc-opt-2").first, std::uint64_t{2});
    CHECK(!hub.peers().front().first_step.has_value());

    // 4. Multi-generation transitions across forget_peer():
    //    - C: inc-opt-1 (1) -> inc-opt-2 (2) -> disconnect -> forget_peer -> inc-opt-3 (3)
    //    - D: inc-opt-1 (1) -> inc-opt-2 (2) -> disconnect -> forget_peer -> ABA inc-opt-1 (3)
    //    - E: "" (1) -> disconnect -> forget_peer -> "" (1) -> disconnect -> forget_peer -> "inc-e" (2)
    {
        FakePeer c_p1("C", "inc-opt-1", hub);
        c_p1.connect();
        CHECK_EQ(read_gen("C", c_p1.connection).first, std::uint64_t{1});
        FakePeer c_p2("C", "inc-opt-2", hub);
        c_p2.connect();
        CHECK_EQ(read_gen("C", c_p2.connection).first, std::uint64_t{2});
        hub.agent_disconnected(c_p2.connection);
        CHECK(hub.forget_peer("C"));
        FakePeer c_p3("C", "inc-opt-3", hub);
        c_p3.connect();
        CHECK_EQ(read_gen("C", c_p3.connection).first, std::uint64_t{3});
    }
    {
        FakePeer d_p1("D", "inc-opt-1", hub);
        d_p1.connect();
        CHECK_EQ(read_gen("D", d_p1.connection).first, std::uint64_t{1});
        FakePeer d_p2("D", "inc-opt-2", hub);
        d_p2.connect();
        CHECK_EQ(read_gen("D", d_p2.connection).first, std::uint64_t{2});
        hub.agent_disconnected(d_p2.connection);
        CHECK(hub.forget_peer("D"));
        FakePeer d_aba("D", "inc-opt-1", hub);
        d_aba.connect();
        CHECK_EQ(read_gen("D", d_aba.connection).first, std::uint64_t{3});
    }
    {
        FakePeer e_empty1("E", "", hub);
        e_empty1.connect();
        CHECK_EQ(read_gen("E", e_empty1.connection).first, std::uint64_t{1});
        hub.agent_disconnected(e_empty1.connection);
        CHECK(hub.forget_peer("E"));
        FakePeer e_empty2("E", "", hub);
        e_empty2.connect();
        CHECK_EQ(read_gen("E", e_empty2.connection).first, std::uint64_t{1});
        hub.agent_disconnected(e_empty2.connection);
        CHECK(hub.forget_peer("E"));
        FakePeer e_named("E", "inc-e", hub);
        e_named.connect();
        CHECK_EQ(read_gen("E", e_named.connection).first, std::uint64_t{2});
    }
}

TEST_CASE(control_hub_unregistered_peers_report_unknown_generation_and_retain_no_history)
{
    Hub hub;
    hub.retain_incarnation_history("");
    hub.retain_incarnation_history("Managed");
    auto sub = hub.subscribe(SubscriptionOptions{.values = false, .events = false, .operations = false});

    const auto read_gen = [&](std::string_view peer, ConnectionId conn, std::string_view expected_inc = "") {
        std::uint64_t seen_gen = 99;
        std::string seen_inc;
        const bool ok =
            hub.with_connected_peer(peer, conn, expected_inc, [&](ConnectionId c, std::string_view inc, std::uint64_t gen) {
                CHECK_EQ(c, conn);
                seen_inc.assign(inc);
                seen_gen = gen;
            });
        CHECK(ok);
        return std::pair{seen_gen, seen_inc};
    };

    FakePeer managed1("Managed", "inc-m-1", hub);
    managed1.connect();
    CHECK_EQ(read_gen("Managed", managed1.connection).first, std::uint64_t{1});
    // Idempotent duplicate registration after connect does not alter existing generation state.
    hub.retain_incarnation_history("Managed");
    CHECK_EQ(read_gen("Managed", managed1.connection).first, std::uint64_t{1});
    static_cast<void>(sub->poll(0, 0ms));

    // Unregistered transient peer names report generation 0 (unknown, never mistaken for 1) across
    // first connect, same-incarnation reconnect, different-incarnation replacement, and forget_peer(),
    // retaining zero persistent history.
    for (int i = 0; i < 8; ++i)
    {
        const std::string name = "Transient-" + std::to_string(i);
        FakePeer p1(name, "inc-1", hub);
        p1.connect();
        CHECK_EQ(read_gen(name, p1.connection).first, std::uint64_t{0});
        CHECK_EQ(read_gen(name, p1.connection, "inc-1").first, std::uint64_t{0});

        // Same-incarnation reconnect and different-incarnation replacement both stay 0.
        hub.agent_disconnected(p1.connection);
        p1.connect();
        CHECK_EQ(read_gen(name, p1.connection).first, std::uint64_t{0});

        FakePeer p2(name, "inc-2", hub);
        p2.connect();
        CHECK_EQ(read_gen(name, p2.connection).first, std::uint64_t{0});
        static_cast<void>(sub->poll(0, 0ms));

        hub.agent_disconnected(p2.connection);
        CHECK(hub.forget_peer(name));
        {
            const auto updates = sub->poll(0, 0ms);
            CHECK_EQ(updates.size(), std::size_t{1});
            const auto& pu = std::get<PeerUpdate>(updates.front());
            CHECK(pu.removed);
            CHECK(pu.peer.participant == name);
        }

        // Reconnecting the same unregistered name after forget_peer() still reports 0.
        FakePeer p3(name, "inc-3", hub);
        p3.connect();
        CHECK_EQ(read_gen(name, p3.connection).first, std::uint64_t{0});
        hub.agent_disconnected(p3.connection);
        CHECK(hub.forget_peer(name));
        static_cast<void>(sub->poll(0, 0ms));
    }

    // Registered peer stays tracked cleanly while only Managed remains in peers().
    const auto peers = hub.peers();
    CHECK_EQ(peers.size(), std::size_t{1});
    CHECK(peers.front().participant == "Managed");
    FakePeer managed2("Managed", "inc-m-2", hub);
    managed2.connect();
    CHECK_EQ(read_gen("Managed", managed2.connection).first, std::uint64_t{2});
}

TEST_CASE(control_hub_expect_late_join_and_first_step_origin_lifecycle)
{
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };

    Agent schema_agent;
    schema_agent.output("x", [] { return 1.0; });
    schema_agent.complete_schema();
    const auto make_hello = [&](std::string name, std::string inc, SimDuration step = 100ms, SimDuration sp = 100ms) {
        PeerHello h;
        h.participant = std::move(name);
        h.incarnation = std::move(inc);
        h.schema = schema_agent.schema();
        h.max_pending = 4;
        h.virtual_time = true;
        h.step = step;
        h.sample_period = sp;
        return h;
    };

    Hub hub;
    auto sub = hub.subscribe(SubscriptionOptions{.values = false, .events = false, .operations = false});

    const auto find_peer_info = [&](std::string_view name) -> PeerInfo {
        for (const auto& info : hub.peers())
        {
            if (info.participant == name)
            {
                return info;
            }
        }
        throw vehicle_sil::unit::Failure("peer not found: " + std::string(name));
    };

    // 1. Unregistered participant: expect_late_join returns false and allocates zero history.
    CHECK(!hub.expect_late_join(""));
    CHECK(!hub.expect_late_join("Unreg"));
    {
        const auto c1 = hub.agent_connected(make_hello("Unreg", "u1"), std::make_shared<NoopLink>());
        std::uint64_t gen = 99;
        CHECK(hub.with_connected_peer("Unreg", c1, "u1", [&](ConnectionId, std::string_view, std::uint64_t g) { gen = g; }));
        CHECK_EQ(gen, std::uint64_t{0});
        CHECK(find_peer_info("Unreg").first_step_origin == FirstStepOrigin::Zero);
        CHECK(hub.latest_of({"Unreg"}).front().first_step_origin == FirstStepOrigin::Zero);
        hub.agent_disconnected(c1);
        CHECK(hub.forget_peer("Unreg"));
        const auto c2 = hub.agent_connected(make_hello("Unreg", "u2"), std::make_shared<NoopLink>());
        CHECK(hub.with_connected_peer("Unreg", c2, "u2", [&](ConnectionId, std::string_view, std::uint64_t g) { gen = g; }));
        CHECK_EQ(gen, std::uint64_t{0});
        CHECK(find_peer_info("Unreg").first_step_origin == FirstStepOrigin::Zero);
        hub.agent_disconnected(c2);
        CHECK(hub.forget_peer("Unreg"));
    }

    // 2. Standby registered participant (gen == 0): expect_late_join latches after == 0 once.
    hub.retain_incarnation_history("Standby");
    CHECK(hub.expect_late_join("Standby"));
    CHECK(hub.expect_late_join("Standby")); // idempotent before first connect
    {
        const auto c1 = hub.agent_connected(make_hello("Standby", "s1"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Standby").first_step_origin == FirstStepOrigin::Unknown);
        CHECK(hub.latest_of({"Standby"}).front().first_step_origin == FirstStepOrigin::Unknown);

        // Same-gen reconnect without forget_peer keeps Unknown.
        hub.agent_disconnected(c1);
        const auto c2 = hub.agent_connected(make_hello("Standby", "s1"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Standby").first_step_origin == FirstStepOrigin::Unknown);
        static_cast<void>(sub->poll(0, 0ms));

        // Disconnect + forget_peer + same-gen reconnect preserves PeerUpdate{removed=true}, clears
        // first_step, and keeps Unknown.
        hub.agent_values(c2, Snapshot{at(805ms), 1, {Value{1.0}}});
        CHECK(find_peer_info("Standby").first_step == std::optional<SimTime>(at(805ms)));
        hub.agent_disconnected(c2);
        CHECK(hub.forget_peer("Standby"));
        {
            const auto updates = sub->poll(0, 0ms);
            bool saw_removed = false;
            for (const auto& u : updates)
            {
                if (const auto* pu = std::get_if<PeerUpdate>(&u); pu != nullptr && pu->peer.participant == "Standby")
                {
                    saw_removed = pu->removed;
                }
            }
            CHECK(saw_removed);
        }
        const auto c3 = hub.agent_connected(make_hello("Standby", "s1"), std::make_shared<NoopLink>());
        CHECK(!find_peer_info("Standby").first_step.has_value());
        CHECK(find_peer_info("Standby").first_step_origin == FirstStepOrigin::Unknown);

        // New incarnation s2 (gen == 2) and ABA back to s1 (gen == 3) both stay Unknown.
        const auto c4 = hub.agent_connected(make_hello("Standby", "s2"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Standby").first_step_origin == FirstStepOrigin::Unknown);
        const auto c5 = hub.agent_connected(make_hello("Standby", "s1"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Standby").first_step_origin == FirstStepOrigin::Unknown);
        static_cast<void>(c3);
        static_cast<void>(c4);
        hub.agent_disconnected(c5);
        CHECK(hub.forget_peer("Standby"));
    }

    // 3. Active initial peer A_old (gen == 1) -> expect_late_join -> A_old stays Zero across
    //    same-gen reconnect & forget_peer; A_new (gen == 2), retries, and ABA (gen == 3) are Unknown.
    hub.retain_incarnation_history("Alpha");
    {
        const auto old1 = hub.agent_connected(make_hello("Alpha", "a1"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Zero);

        // Latches boundary = 1; does NOT alter live A_old.
        CHECK(hub.expect_late_join("Alpha"));
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Zero);
        CHECK(hub.latest_of({"Alpha"}).front().first_step_origin == FirstStepOrigin::Zero);

        // Failed retry before A_new connects is idempotent (boundary stays 1).
        CHECK(hub.expect_late_join("Alpha"));

        // A_old same-gen reconnect without forget_peer stays Zero.
        hub.agent_disconnected(old1);
        const auto old2 = hub.agent_connected(make_hello("Alpha", "a1"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Zero);

        // A_old same-gen reconnect WITH forget_peer stays Zero.
        hub.agent_disconnected(old2);
        CHECK(hub.forget_peer("Alpha"));
        const auto old3 = hub.agent_connected(make_hello("Alpha", "a1"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Zero);

        // A_new (gen == 2 > 1) gets Unknown.
        hub.agent_disconnected(old3);
        const auto new1 = hub.agent_connected(make_hello("Alpha", "a2"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Unknown);
        CHECK(hub.latest_of({"Alpha"}).front().first_step_origin == FirstStepOrigin::Unknown);

        // Failed retry after A_new connects is idempotent (boundary stays 1, does not bump to 2).
        CHECK(hub.expect_late_join("Alpha"));

        // Same-gen reconnect of A_new (without and with forget_peer) stays Unknown.
        hub.agent_disconnected(new1);
        const auto new2 = hub.agent_connected(make_hello("Alpha", "a2"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Unknown);
        hub.agent_disconnected(new2);
        CHECK(hub.forget_peer("Alpha"));
        const auto new3 = hub.agent_connected(make_hello("Alpha", "a2"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Unknown);

        // ABA back to "a1" (gen == 3 > 1) stays Unknown.
        hub.agent_disconnected(new3);
        const auto aba = hub.agent_connected(make_hello("Alpha", "a1"), std::make_shared<NoopLink>());
        std::uint64_t gen = 0;
        CHECK(hub.with_connected_peer("Alpha", aba, "a1", [&](ConnectionId, std::string_view, std::uint64_t g) { gen = g; }));
        CHECK_EQ(gen, std::uint64_t{3});
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Unknown);

        // Subsequent restart "a3" (gen == 4 > 1) also stays Unknown.
        const auto v3 = hub.agent_connected(make_hello("Alpha", "a3"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Alpha").first_step_origin == FirstStepOrigin::Unknown);
        hub.agent_disconnected(v3);
        CHECK(hub.forget_peer("Alpha"));
    }

    // 4. Stopped initial peer (disconnected before expect_late_join): same-gen stays Zero, new gen is Unknown.
    hub.retain_incarnation_history("Stopped");
    {
        const auto c1 = hub.agent_connected(make_hello("Stopped", "p1"), std::make_shared<NoopLink>());
        hub.agent_disconnected(c1);
        CHECK(hub.expect_late_join("Stopped"));
        const auto c2 = hub.agent_connected(make_hello("Stopped", "p1"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Stopped").first_step_origin == FirstStepOrigin::Zero);
        const auto c3 = hub.agent_connected(make_hello("Stopped", "p2"), std::make_shared<NoopLink>());
        CHECK(find_peer_info("Stopped").first_step_origin == FirstStepOrigin::Unknown);
        static_cast<void>(c2);
        hub.agent_disconnected(c3);
        CHECK(hub.forget_peer("Stopped"));
    }

    // 5. Missing seq == 1 never flips a Zero-origin peer to Unknown, and leaves Unknown-origin
    //    unobserved; observed seq == 1 overrides Unknown; same-gen reconnect clears has_live_sample
    //    while preserving first_step and first_step_origin.
    hub.retain_incarnation_history("ZeroMissed");
    hub.retain_incarnation_history("LateObs");
    hub.retain_incarnation_history("LateMissed");
    CHECK(hub.expect_late_join("LateObs"));
    CHECK(hub.expect_late_join("LateMissed"));
    {
        const auto zc = hub.agent_connected(make_hello("ZeroMissed", "z1"), std::make_shared<NoopLink>());
        hub.agent_values(zc, Snapshot{at(905ms), 2, {Value{1.0}}});
        {
            const auto v = hub.latest_of({"ZeroMissed"}).front();
            CHECK(!v.first_step.has_value());
            CHECK(v.first_step_origin == FirstStepOrigin::Zero);
            CHECK(peer_settle_state(v, at(1000ms)) == SettleState::Waiting);
            CHECK(peer_settle_state(v, at(1005ms)) == SettleState::Settled);
        }

        const auto lmc = hub.agent_connected(make_hello("LateMissed", "lm1"), std::make_shared<NoopLink>());
        hub.agent_values(lmc, Snapshot{at(905ms), 2, {Value{2.0}}});
        {
            const auto v = hub.latest_of({"LateMissed"}).front();
            CHECK(!v.first_step.has_value());
            CHECK(v.first_step_origin == FirstStepOrigin::Unknown);
            CHECK(peer_settle_state(v, at(905ms)) == SettleState::Settled);
            CHECK(peer_settle_state(v, at(1000ms)) == SettleState::Undetermined);
            CHECK(peer_settle_state(v, at(1005ms)) == SettleState::Undetermined);
        }
        // Same-gen reconnect clears has_live_sample so stale 905ms sample is NOT treated as live.
        hub.agent_disconnected(lmc);
        const auto lmc2 = hub.agent_connected(make_hello("LateMissed", "lm1"), std::make_shared<NoopLink>());
        {
            const auto v = hub.latest_of({"LateMissed"}).front();
            CHECK(v.snapshot == nullptr);
            CHECK(!v.first_step.has_value());
            CHECK(v.first_step_origin == FirstStepOrigin::Unknown);
            CHECK(peer_settle_state(v, at(905ms)) == SettleState::Undetermined);
            CHECK(!hub.wait_settled({"LateMissed"}, at(905ms), 0ms));
        }

        const auto loc = hub.agent_connected(make_hello("LateObs", "lo1"), std::make_shared<NoopLink>());
        CHECK(peer_settle_state(hub.latest_of({"LateObs"}).front(), at(805ms)) == SettleState::Undetermined);
        hub.agent_values(loc, Snapshot{at(805ms), 1, {Value{3.0}}});
        {
            const auto v = hub.latest_of({"LateObs"}).front();
            CHECK(v.first_step == std::optional<SimTime>(at(805ms)));
            CHECK(v.first_step_origin == FirstStepOrigin::Unknown);
            // Observed first_step takes precedence over Unknown.
            CHECK(peer_settle_state(v, at(900ms)) == SettleState::Settled);
            CHECK(peer_settle_state(v, at(905ms)) == SettleState::Waiting);
        }
        hub.agent_values(loc, Snapshot{at(905ms), 2, {Value{4.0}}});
        CHECK(peer_settle_state(hub.latest_of({"LateObs"}).front(), at(905ms)) == SettleState::Settled);

        // Same-gen reconnect clears has_live_sample while keeping first_step (805ms) and Unknown origin.
        hub.agent_disconnected(loc);
        const auto loc2 = hub.agent_connected(make_hello("LateObs", "lo1"), std::make_shared<NoopLink>());
        {
            const auto v = hub.latest_of({"LateObs"}).front();
            CHECK(v.snapshot == nullptr);
            CHECK(v.first_step == std::optional<SimTime>(at(805ms)));
            CHECK(v.first_step_origin == FirstStepOrigin::Unknown);
            CHECK(peer_settle_state(v, at(900ms)) == SettleState::Settled);
            CHECK(peer_settle_state(v, at(905ms)) == SettleState::Waiting);
            // Stale entry.latest (905ms) must not make wait_settled treat 905ms as live.
            CHECK(!hub.wait_settled({"LateObs"}, at(905ms), 0ms));
            CHECK(hub.wait_settled({"LateObs"}, at(900ms), 0ms));
        }

        // 6. RunEndState latches first_step_origin on mark_run_ending() and clears on fault disconnect.
        hub.retain_incarnation_history("LateFault");
        CHECK(hub.expect_late_join("LateFault"));
        const auto lfc = hub.agent_connected(make_hello("LateFault", "lf1"), std::make_shared<NoopLink>());
        hub.retain_incarnation_history("LatePreDrop");
        CHECK(hub.expect_late_join("LatePreDrop"));
        const auto lpdc = hub.agent_connected(make_hello("LatePreDrop", "lp1"), std::make_shared<NoopLink>());
        hub.agent_disconnected(lpdc);

        hub.mark_run_ending();
        hub.agent_ended(zc, "normal exit");
        hub.agent_ended(lmc2, "normal exit");
        hub.agent_ended(loc2, "normal exit");
        hub.agent_ended(lfc, "lifecycle Error", /*clean=*/false);

        const auto ended_named =
            hub.latest_of({"ZeroMissed", "LateMissed", "LateObs", "LateFault", "LatePreDrop"}, /*include_ended=*/true);
        CHECK_EQ(ended_named.size(), std::size_t{5});
        CHECK(ended_named[0].first_step_origin == FirstStepOrigin::Zero);
        CHECK(ended_named[1].first_step_origin == FirstStepOrigin::Unknown);
        CHECK(ended_named[2].first_step_origin == FirstStepOrigin::Unknown);
        CHECK(ended_named[2].first_step == std::optional<SimTime>(at(805ms)));
        CHECK(ended_named[3].first_step_origin == FirstStepOrigin::Zero);
        CHECK(!ended_named[3].first_step.has_value());
        CHECK(ended_named[4].first_step_origin == FirstStepOrigin::Zero);

        const auto ended_all = hub.latest_of({}, /*include_ended=*/true);
        for (const auto& v : ended_all)
        {
            if (v.participant == "LateMissed" || v.participant == "LateObs")
            {
                CHECK(v.first_step_origin == FirstStepOrigin::Unknown);
            }
            else
            {
                CHECK(v.first_step_origin == FirstStepOrigin::Zero);
            }
        }
    }
}

TEST_CASE(control_hub_settle_state_classifier_and_wait_settled_mixed_orderings)
{
    struct NoopLink final : AgentLink
    {
        bool send(const Command&) override { return true; }
    };

    // 1. Direct unit checks for peer_settle_state / peer_settled_at / all_settled_at / any_waiting_at.
    {
        auto base = [&] {
            LatestValues v;
            v.participant = "P";
            v.connected = true;
            v.virtual_time = true;
            v.step = 100ms;
            v.sample_period = 100ms;
            v.first_step_origin = FirstStepOrigin::Unknown;
            return v;
        };

        // Branch 1: disconnected / real-time / step <= 0 / now < 0 -> Settled even with Unknown.
        {
            auto v = base();
            v.connected = false;
            CHECK(peer_settle_state(v, at(900ms)) == SettleState::Settled);
        }
        {
            auto v = base();
            v.virtual_time = false;
            CHECK(peer_settle_state(v, at(900ms)) == SettleState::Settled);
        }
        {
            auto v = base();
            v.step = 0ms;
            CHECK(peer_settle_state(v, at(900ms)) == SettleState::Settled);
        }
        {
            auto v = base();
            CHECK(peer_settle_state(v, SimTime{} - 1ms) == SettleState::Settled);
        }

        // Branch 2: live snapshot >= now -> Settled even with Unknown and unobserved first_step.
        {
            auto v = base();
            v.snapshot = std::make_shared<const Snapshot>(Snapshot{at(905ms), 2, {}});
            CHECK(peer_settle_state(v, at(905ms)) == SettleState::Settled);
            CHECK(peer_settle_state(v, at(900ms)) == SettleState::Settled);
            CHECK(peer_settle_state(v, at(1000ms)) == SettleState::Undetermined);
        }

        // Branch 3: observed first_step takes precedence over Unknown.
        {
            auto v = base();
            v.first_step = at(805ms);
            CHECK(peer_settle_state(v, at(900ms)) == SettleState::Settled);
            CHECK(peer_settle_state(v, at(905ms)) == SettleState::Waiting);
        }

        // Branch 4 & 5: unobserved Unknown -> Undetermined; unobserved Zero -> Waiting/Settled.
        {
            const auto u = base();
            auto z = base();
            z.first_step_origin = FirstStepOrigin::Zero;
            CHECK(peer_settle_state(u, at(900ms)) == SettleState::Undetermined);
            CHECK(!peer_settled_at(u, at(900ms)));
            CHECK(peer_settle_state(z, at(900ms)) == SettleState::Waiting);
            CHECK(!peer_settled_at(z, at(900ms)));
            CHECK(peer_settle_state(z, at(905ms)) == SettleState::Settled);
            CHECK(peer_settled_at(z, at(905ms)));

            CHECK(!all_settled_at({u}, at(900ms)));
            CHECK(!any_waiting_at({u}, at(900ms)));
            CHECK(!all_settled_at({u, z}, at(900ms)));
            CHECK(any_waiting_at({u, z}, at(900ms)));
            CHECK(any_waiting_at({z, u}, at(900ms)));
            CHECK(!all_settled_at({u, z}, at(905ms)));
            CHECK(!any_waiting_at({u, z}, at(905ms)));
        }
    }

    // 2. Hub::wait_settled with Unknown-only, Waiting-only, Settled-only, and mixed peers in BOTH orderings.
    Agent schema_agent;
    schema_agent.output("x", [] { return 1.0; });
    schema_agent.complete_schema();
    const auto make_hello = [&](std::string name, std::string inc) {
        PeerHello h;
        h.participant = std::move(name);
        h.incarnation = std::move(inc);
        h.schema = schema_agent.schema();
        h.max_pending = 4;
        h.virtual_time = true;
        h.step = 100ms;
        h.sample_period = 100ms;
        return h;
    };

    Hub hub;
    hub.retain_incarnation_history("U");
    CHECK(hub.expect_late_join("U"));
    const auto uc = hub.agent_connected(make_hello("U", "u1"), std::make_shared<NoopLink>());
    const auto wc = hub.agent_connected(make_hello("W", "w1"), std::make_shared<NoopLink>());
    const auto sc = hub.agent_connected(make_hello("S", "s1"), std::make_shared<NoopLink>());
    hub.agent_values(sc, Snapshot{at(1200ms), 1, {Value{1.0}}});

    // Unknown-only returns false without blocking; Settled-only returns true.
    CHECK(!hub.wait_settled({"U"}, at(900ms), 200ms));
    CHECK(hub.wait_settled({"S"}, at(900ms), 200ms));
    CHECK(!hub.wait_settled({"U", "S"}, at(900ms), 200ms));
    CHECK(!hub.wait_settled({"S", "U"}, at(900ms), 200ms));

    // Mixed {U, W}, {W, U}, and {} (all): waits ONLY for W, wakes immediately when W arrives,
    // and returns false because U remains Undetermined.
    const std::vector<std::pair<std::vector<std::string>, SimTime>> mixed_cases{
        {{"U", "W"}, at(900ms)},
        {{"W", "U"}, at(1000ms)},
        {{}, at(1100ms)},
    };
    std::uint64_t w_seq = 0;
    for (const auto& [order, target] : mixed_cases)
    {
        CHECK(!hub.wait_settled(order, target, 0ms));
        CHECK(any_waiting_at(hub.latest_of(order), target));
        CHECK(!all_settled_at(hub.latest_of(order), target));

        std::thread deliver([&, seq = ++w_seq, target] {
            std::this_thread::sleep_for(15ms);
            hub.agent_values(wc, Snapshot{target, seq, {Value{2.0}}});
        });
        const bool settled = hub.wait_settled(order, target, scaled_timeout(2000ms));
        deliver.join();
        CHECK(!settled);
        const auto after = hub.latest_of(order);
        CHECK(!any_waiting_at(after, target));
        CHECK(!all_settled_at(after, target));
        CHECK(peer_settled_at(hub.latest_of({"W"}).front(), target));
        CHECK(peer_settle_state(hub.latest_of({"U"}).front(), target) == SettleState::Undetermined);
    }

    // If U observes seq == 1 at 805ms (so U is Settled at 1200ms) while W is still Waiting at 1200ms,
    // wait_settled keeps waiting for W and then returns true once W arrives.
    {
        std::thread deliver([&, seq = ++w_seq] {
            std::this_thread::sleep_for(10ms);
            hub.agent_values(uc, Snapshot{at(805ms), 1, {Value{3.0}}});
            std::this_thread::sleep_for(15ms);
            hub.agent_values(wc, Snapshot{at(1200ms), seq, {Value{4.0}}});
        });
        CHECK(hub.wait_settled({"U", "W"}, at(1200ms), scaled_timeout(2000ms)));
        deliver.join();
        CHECK(all_settled_at(hub.latest_of({"U", "W"}), at(1200ms)));
    }
}
