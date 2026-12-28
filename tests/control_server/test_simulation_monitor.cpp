// SPDX-License-Identifier: MIT
//
// SimulationMonitor (one reader of the simulation for the whole server) with a scripted
// TimeControl, and what Watch and ListPeers take from it.
#include "control_service.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/server.hpp"
#include "vehicle_sil/control_grpc/simulation_monitor.hpp"

#include <grpcpp/grpcpp.h>

#include <atomic>
#include <map>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <type_traits>
#include <utility>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
namespace v1 = vehicle_sil::control::v1;
using control_grpc::SimulationMonitor;
using control_grpc::SimulationMonitorOptions;
using control_grpc::SimulationSnapshot;

control_grpc::TimeView available()
{
    control_grpc::TimeView v;
    v.available = true;
    return v;
}

/// A time control whose answers the test sets; counts how often it is read.
class ScriptedTime final : public control_grpc::TimeControl
{
public:
    mutable std::mutex mutex;
    control_grpc::TimeView view = available();
    std::vector<std::pair<std::string, std::string>> members{{"Engine", ""}, {"Body", ""}};
    std::optional<LeftParticipant> left;
    std::optional<SimTime> wait_paused_result;
    std::optional<std::pair<std::string, std::string>> wait_paused_refused;
    std::function<void(ScriptedTime&)> after_wait_paused_once;
    std::string participants_fail; ///< not empty: participants() throws this
    mutable std::atomic<int> state_reads{0};
    mutable std::atomic<int> participant_reads{0};

    template <typename F>
    void change(F&& f)
    {
        const std::lock_guard lock(mutex);
        f(*this);
    }

    [[nodiscard]] control_grpc::TimeView state() const override
    {
        ++state_reads;
        const std::lock_guard lock(mutex);
        return view;
    }
    void pause(std::optional<SimTime>) override {}
    void resume() override {}
    void run_until(SimTime) override {}
    void step(SimDuration) override {}
    void set_speed(std::optional<double>) override {}
    std::optional<SimTime> wait_paused(std::chrono::milliseconds) override
    {
        const std::lock_guard lock(mutex);
        if (wait_paused_refused)
        {
            throw control_grpc::Refused(wait_paused_refused->first, wait_paused_refused->second);
        }
        const auto result = wait_paused_result;
        if (after_wait_paused_once)
        {
            auto hook = std::move(after_wait_paused_once);
            after_wait_paused_once = nullptr;
            hook(*this);
        }
        return result;
    }
    void stop(const std::string&) override {}
    [[nodiscard]] std::vector<std::pair<std::string, std::string>> participants() const override
    {
        ++participant_reads;
        const std::lock_guard lock(mutex);
        if (!participants_fail.empty())
        {
            throw std::runtime_error(participants_fail);
        }
        return members;
    }
    [[nodiscard]] std::optional<LeftParticipant> left_participant() const override
    {
        const std::lock_guard lock(mutex);
        return left;
    }
};

/// What a subscriber was told.
struct Seen
{
    std::mutex mutex;
    std::vector<SimulationSnapshot> snapshots;

    SimulationMonitor::Callback callback()
    {
        return [this](const SimulationSnapshot& s) {
            const std::lock_guard lock(mutex);
            snapshots.push_back(s);
        };
    }
    std::size_t size()
    {
        const std::lock_guard lock(mutex);
        return snapshots.size();
    }
    SimulationSnapshot last()
    {
        const std::lock_guard lock(mutex);
        return snapshots.back();
    }
};

/// A monitor without a thread, on a clock the test moves.
struct ManualMonitor
{
    std::chrono::steady_clock::time_point now{};
    SimulationMonitor monitor;

    SimulationMonitorOptions options()
    {
        SimulationMonitorOptions o;
        o.period = 0ms;
        o.leave_grace = 5s;
        o.clock = [this] { return now; };
        return o;
    }

    explicit ManualMonitor(ScriptedTime& time) :
      monitor(time, options())
    {
    }
};

std::shared_ptr<grpc::Channel> channel(const control_grpc::ControlServer& server)
{
    return grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
}

/// A Watch stream read by the test.
struct WatchStream
{
    grpc::ClientContext context;
    std::unique_ptr<grpc::ClientReader<v1::Update>> reader;

    WatchStream(v1::ControlService::Stub& stub, bool time, bool simulation)
    {
        context.set_deadline(std::chrono::system_clock::now() + 30s);
        v1::WatchRequest request;
        request.set_time(time);
        request.set_simulation(simulation);
        reader = stub.Watch(&context, request);
    }

    /// The updates up to and including initial_done.
    std::vector<v1::Update> initial()
    {
        std::vector<v1::Update> out;
        v1::Update u;
        while (reader->Read(&u))
        {
            out.push_back(u);
            if (u.kind_case() == v1::Update::kInitialDone)
            {
                break;
            }
        }
        return out;
    }

    /// The next update of `kind`.
    std::optional<v1::Update> next(v1::Update::KindCase kind)
    {
        v1::Update u;
        while (reader->Read(&u))
        {
            if (u.kind_case() == kind)
            {
                return u;
            }
        }
        return std::nullopt;
    }
};

/// A link of an agent the test connects to the hub directly.
struct NullLink final : control::AgentLink
{
    bool send(const control::Command&) override { return true; }
};

/// The peers by name, as ListPeers reports them.
std::map<std::string, std::string> listed(v1::ControlService::Stub& stub)
{
    grpc::ClientContext context;
    v1::ListPeersReply reply;
    CHECK(stub.ListPeers(&context, v1::ListPeersRequest{}, &reply).ok());
    std::map<std::string, std::string> out;
    for (const auto& p : reply.peers())
    {
        out[p.participant()] = p.SerializeAsString();
    }
    return out;
}

std::size_t count(const std::vector<v1::Update>& updates, v1::Update::KindCase kind)
{
    std::size_t n = 0;
    for (const auto& u : updates)
    {
        n += u.kind_case() == kind ? 1 : 0;
    }
    return n;
}

} // namespace

TEST_CASE(simulation_monitor_tells_nothing_while_nothing_changes)
{
    ScriptedTime time;
    ManualMonitor m(time);
    Seen seen;
    auto sub = m.monitor.subscribe(seen.callback());
    const auto first = m.monitor.snapshot();
    CHECK_EQ(first.version, 1U);
    CHECK(first.participants.size() == 2);
    for (int i = 0; i < 5; ++i)
    {
        m.now += 1s;
        m.monitor.poll();
    }
    CHECK_EQ(seen.size(), 0U);
    CHECK_EQ(m.monitor.snapshot().version, 1U);
}

TEST_CASE(simulation_monitor_tells_each_change_once)
{
    ScriptedTime time;
    ManualMonitor m(time);
    Seen seen;
    auto sub = m.monitor.subscribe(seen.callback());

    // The time.
    time.change([](ScriptedTime& t) { t.view.paused = true; });
    m.monitor.poll();
    m.monitor.poll();
    CHECK_EQ(seen.size(), 1U);
    CHECK(seen.last().time.paused);

    // A participant's state.
    time.change([](ScriptedTime& t) { t.members[0].second = "Running"; });
    m.monitor.poll();
    m.monitor.poll();
    CHECK_EQ(seen.size(), 2U);
    CHECK(seen.last().state_of("Engine") == "Running");

    // A failure: Error at once, with the name, the state and the reason; it stays.
    time.change([](ScriptedTime& t) {
        t.members[1].second = "Error";
        t.left = LeftParticipant{"Body", "Error", true};
    });
    m.monitor.poll();
    CHECK_EQ(seen.size(), 3U);
    CHECK(seen.last().failure.has_value());
    CHECK(seen.last().failure->participant == "Body");
    CHECK(seen.last().failure->reason.find("state Error") != std::string::npos);
    time.change([](ScriptedTime& t) { t.left.reset(); }); // aborted: nobody is "left" any more
    m.monitor.poll();
    CHECK_EQ(seen.size(), 3U);
    CHECK(m.monitor.snapshot().failure.has_value());

    // The end.
    time.change([](ScriptedTime& t) {
        t.view.paused = false;
        t.view.ended = true;
    });
    m.monitor.poll();
    m.monitor.poll();
    CHECK_EQ(seen.size(), 4U);
    CHECK(seen.last().ended);
    CHECK_EQ(seen.last().version, 5U);
}

TEST_CASE(simulation_monitor_fails_a_stopped_participant_only_after_the_grace)
{
    ScriptedTime time;
    ManualMonitor m(time);
    Seen seen;
    auto sub = m.monitor.subscribe(seen.callback());
    time.change([](ScriptedTime& t) { t.left = LeftParticipant{"Body", "Stopped", false}; });
    m.monitor.poll();
    m.now += 4s;
    m.monitor.poll();
    CHECK_EQ(seen.size(), 0U);
    m.now += 1s;
    m.monitor.poll();
    CHECK_EQ(seen.size(), 1U);
    CHECK(seen.last().failure.has_value());
    CHECK(seen.last().failure->state == "Stopped");
}

TEST_CASE(simulation_monitor_keeps_counting_the_grace_while_reads_fail_now_and_then)
{
    // Every other read fails: the participant that left still fails the simulation after the
    // grace, counted from when it was first seen gone.
    ScriptedTime time;
    ManualMonitor m(time);
    time.change([](ScriptedTime& t) { t.left = LeftParticipant{"Body", "Stopped", false}; });
    m.monitor.poll();
    for (int i = 1; i <= 6; ++i)
    {
        m.now += 1s;
        time.change([i](ScriptedTime& t) { t.participants_fail = i % 2 == 1 ? "the registry did not answer" : ""; });
        m.monitor.poll();
    }
    const auto s = m.monitor.snapshot();
    CHECK(s.failure.has_value());
    CHECK(s.failure.has_value() && s.failure->participant == "Body");
}

TEST_CASE(simulation_monitor_needs_every_time_control_to_tell_who_left)
{
    // A time control without left_participant() does not compile, instead of never failing.
    struct WithoutLeft : control_grpc::TimeControl
    {
        [[nodiscard]] control_grpc::TimeView state() const override { return {}; }
        void pause(std::optional<SimTime>) override {}
        void resume() override {}
        void run_until(SimTime) override {}
        void step(SimDuration) override {}
        void set_speed(std::optional<double>) override {}
        std::optional<SimTime> wait_paused(std::chrono::milliseconds) override { return std::nullopt; }
        void stop(const std::string&) override {}
        [[nodiscard]] std::vector<std::pair<std::string, std::string>> participants() const override { return {}; }
    };
    CHECK(std::is_abstract_v<WithoutLeft>);
}

TEST_CASE(control_server_watch_counts_the_simulation_states_it_could_not_hold)
{
    // The queue of a slow watch keeps the newest; what it drops is counted for Update.dropped.
    control_grpc::detail::SnapshotQueue queue(64);
    for (std::uint64_t v = 1; v <= 70; ++v)
    {
        SimulationSnapshot s;
        s.version = v;
        queue.push(s);
    }
    CHECK_EQ(queue.dropped(), std::uint64_t{6});
    const auto taken = queue.take();
    CHECK_EQ(taken.size(), std::size_t{64});
    CHECK_EQ(taken.front().version, std::uint64_t{7});
    CHECK_EQ(taken.back().version, std::uint64_t{70});
    CHECK(queue.take().empty());
    CHECK_EQ(queue.dropped(), std::uint64_t{6});
}

TEST_CASE(simulation_monitor_keeps_the_last_participants_when_it_cannot_read_them)
{
    ScriptedTime time;
    time.change([](ScriptedTime& t) { t.members[0].second = "Running"; });
    ManualMonitor m(time);
    Seen seen;
    auto sub = m.monitor.subscribe(seen.callback());
    time.change([](ScriptedTime& t) { t.participants_fail = "the registry is gone"; });
    m.monitor.poll();
    CHECK_EQ(seen.size(), 1U);
    CHECK(seen.last().participants_error == "the registry is gone");
    CHECK(seen.last().state_of("Engine") == "Running");
    time.change([](ScriptedTime& t) { t.participants_fail.clear(); });
    m.monitor.poll();
    CHECK_EQ(seen.size(), 2U);
    CHECK(seen.last().participants_error.empty());
}

TEST_CASE(simulation_monitor_stops_calling_a_subscriber_once_it_is_reset)
{
    ScriptedTime time;
    ManualMonitor m(time);
    Seen a;
    Seen b;
    auto sub_a = m.monitor.subscribe(a.callback());
    auto sub_b = m.monitor.subscribe(b.callback());
    time.change([](ScriptedTime& t) { t.view.now = SimTime{} + 10ms; });
    m.monitor.poll();
    sub_a.reset();
    time.change([](ScriptedTime& t) { t.view.now = SimTime{} + 20ms; });
    m.monitor.poll();
    CHECK_EQ(a.size(), 1U);
    CHECK_EQ(b.size(), 2U);
    SimulationMonitor::Subscription moved = std::move(sub_b);
    moved.reset();
    time.change([](ScriptedTime& t) { t.view.now = SimTime{} + 30ms; });
    m.monitor.poll();
    CHECK_EQ(b.size(), 2U);
}

TEST_CASE(simulation_monitor_thread_reads_on_its_own_and_unsubscribes_while_it_runs)
{
    ScriptedTime time;
    SimulationMonitorOptions options;
    options.period = 1ms;
    SimulationMonitor monitor(time, options);
    const auto wait_for = [](auto pred) {
        const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(10s);
        while (!pred() && std::chrono::steady_clock::now() < deadline)
        {
            std::this_thread::sleep_for(1ms);
        }
        return pred();
    };
    // The thread reads without poll(): a new time arrives.
    time.change([](ScriptedTime& t) { t.view.now = SimTime{} + 5ms; });
    CHECK(wait_for([&] { return monitor.snapshot().time.now == SimTime{} + 5ms; }));

    // Unsubscribed while the monitor's thread is in the subscriber: reset() returns only after
    // the call did. The call holds on until reset() returned, or for 2 s.
    std::atomic<int> calls{0};
    std::atomic<bool> inside{false};
    std::mutex reset_mutex;
    std::condition_variable reset_cv;
    bool resetting = false;      // guarded by reset_mutex
    bool reset_returned = false; // guarded by reset_mutex
    std::atomic<bool> returned_while_inside{false};
    auto sub = monitor.subscribe([&](const SimulationSnapshot&) {
        ++calls;
        if (inside.exchange(true))
        {
            return;
        }
        std::unique_lock lock(reset_mutex);
        reset_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] { return resetting; });
        // reset() must not return while this call runs: the wait runs out (2 s) unless it does.
        reset_cv.wait_for(lock, 2s, [&] { return reset_returned; });
        returned_while_inside = reset_returned;
    });
    time.change([](ScriptedTime& t) { t.view.now = SimTime{} + 6ms; });
    CHECK(wait_for([&] { return inside.load(); }));
    std::thread resetter([&] {
        {
            const std::lock_guard lock(reset_mutex);
            resetting = true;
        }
        reset_cv.notify_all();
        sub.reset();
        {
            const std::lock_guard lock(reset_mutex);
            reset_returned = true;
        }
        reset_cv.notify_all();
    });
    resetter.join();
    CHECK(!returned_while_inside);
    // And it is not called again.
    const int before = calls.load();
    time.change([](ScriptedTime& t) { t.view.now = SimTime{} + 7ms; });
    monitor.poll();
    CHECK_EQ(calls.load(), before);
}

TEST_CASE(control_server_watches_share_one_reader_of_the_time)
{
    ScriptedTime time;
    control_grpc::ServerOptions options;
    options.time = &time;
    options.monitor_period = 0ms; // only poll() reads
    control_grpc::ControlServer server(options);
    const int reads = time.state_reads.load();
    auto stub = v1::ControlService::NewStub(channel(server));
    WatchStream a(*stub, true, true);
    WatchStream b(*stub, true, true);
    const auto initial_a = a.initial();
    const auto initial_b = b.initial();
    CHECK_EQ(count(initial_a, v1::Update::kTime), 1U);
    CHECK_EQ(count(initial_a, v1::Update::kSimulation), 1U);
    CHECK_EQ(count(initial_b, v1::Update::kSimulation), 1U);
    // Two changes of the hub wake both watches twice: they read the monitor, not the time control.
    for (const char* name : {"Spare1", "Spare2"})
    {
        control::PeerHello hello;
        hello.participant = name;
        hello.incarnation = "1";
        hello.max_pending = 4;
        static_cast<void>(server.hub().agent_connected(hello, std::make_shared<NullLink>()));
    }
    for (auto* w : {&a, &b})
    {
        bool spare2 = false;
        while (!spare2)
        {
            const auto u = w->next(v1::Update::kPeer);
            CHECK(u.has_value());
            spare2 = u->peer().participant() == "Spare2";
        }
    }
    CHECK_EQ(time.state_reads.load(), reads);

    // One read of the monitor reaches both watches.
    time.change([](ScriptedTime& t) {
        t.members[0].second = "Error";
        t.left = LeftParticipant{"Engine", "Error", true};
    });
    server.simulation()->poll();
    CHECK_EQ(time.state_reads.load(), reads + 1);
    for (auto* w : {&a, &b})
    {
        const auto u = w->next(v1::Update::kSimulation);
        CHECK(u.has_value());
        CHECK(u->simulation().available());
        CHECK(u->simulation().failed_participant() == "Engine");
        CHECK(u->simulation().failed_state() == "Error");
        CHECK(u->simulation().failure_reason().find("left the simulation (state Error)") == 0);
        CHECK(u->simulation().participants_size() == 2);
        CHECK(u->simulation().participants(0).state() == "Error");
    }
    a.context.TryCancel();
    b.context.TryCancel();
}

TEST_CASE(control_server_watch_says_when_it_coordinates_no_simulation)
{
    control_grpc::ControlServer server(control_grpc::ServerOptions{});
    CHECK(server.simulation() == nullptr);
    auto stub = v1::ControlService::NewStub(channel(server));
    WatchStream w(*stub, true, true);
    const auto initial = w.initial();
    CHECK_EQ(count(initial, v1::Update::kTime), 0U);
    CHECK_EQ(count(initial, v1::Update::kSimulation), 1U);
    for (const auto& u : initial)
    {
        if (u.kind_case() == v1::Update::kSimulation)
        {
            CHECK(!u.simulation().available());
        }
    }
    w.context.TryCancel();
}

TEST_CASE(control_server_list_peers_says_when_it_cannot_read_the_participants)
{
    ScriptedTime time;
    time.change([](ScriptedTime& t) { t.members[0].second = "Running"; });
    control_grpc::ServerOptions options;
    options.time = &time;
    options.monitor_period = 0ms;
    control_grpc::ControlServer server(options);
    auto stub = v1::ControlService::NewStub(channel(server));
    {
        grpc::ClientContext context;
        v1::ListPeersReply reply;
        CHECK(stub->ListPeers(&context, v1::ListPeersRequest{}, &reply).ok());
        CHECK(reply.simulation_error().empty());
        CHECK_EQ(reply.peers_size(), 2);
    }
    time.change([](ScriptedTime& t) { t.participants_fail = "the registry is gone"; });
    server.simulation()->poll();
    grpc::ClientContext context;
    v1::ListPeersReply reply;
    CHECK(stub->ListPeers(&context, v1::ListPeersRequest{}, &reply).ok());
    CHECK(reply.simulation_error().find("the registry is gone") != std::string::npos);
    CHECK_EQ(reply.peers_size(), 2); // the last known participants, not an empty list
    CHECK(reply.peers(0).simulation_state() == "Running");
}

TEST_CASE(control_server_shuts_down_with_a_watch_of_the_simulation_open)
{
    ScriptedTime time;
    control_grpc::ServerOptions options;
    options.time = &time;
    options.monitor_period = 1ms;
    auto server = std::make_unique<control_grpc::ControlServer>(options);
    auto stub = v1::ControlService::NewStub(channel(*server));
    WatchStream w(*stub, true, true);
    CHECK(!w.initial().empty());
    std::atomic<bool> stop{false};
    std::thread changer([&] {
        for (int i = 0; !stop.load(); ++i)
        {
            time.change([i](ScriptedTime& t) { t.view.now = SimTime{} + std::chrono::milliseconds(i); });
            std::this_thread::sleep_for(1ms);
        }
    });
    CHECK(w.next(v1::Update::kTime).has_value());
    server->shutdown(); // the watch is still open
    server.reset();
    stop = true;
    changer.join();
    v1::Update u;
    while (w.reader->Read(&u))
    {
    }
    CHECK(true);
}

TEST_CASE(control_server_watch_and_list_peers_report_a_peer_alike)
{
    ScriptedTime time;
    time.change([](ScriptedTime& t) {
        t.members[0].second = "Running";
        t.members[1].second = "ReadyToRun";
    });
    control_grpc::ServerOptions options;
    options.time = &time;
    options.monitor_period = 0ms;
    control_grpc::ControlServer server(options);
    control::PeerHello hello;
    hello.participant = "Engine";
    hello.incarnation = "1";
    hello.max_pending = 4;
    static_cast<void>(server.hub().agent_connected(hello, std::make_shared<NullLink>()));
    auto stub = v1::ControlService::NewStub(channel(server));

    // Engine has an agent, Body is known from SIL Kit only; both with their SIL Kit state.
    const auto list = listed(*stub);
    CHECK_EQ(list.size(), 2U);
    WatchStream w(*stub, false, false);
    std::map<std::string, std::string> watched;
    for (const auto& u : w.initial())
    {
        if (u.kind_case() == v1::Update::kPeer)
        {
            watched[u.peer().participant()] = u.peer().SerializeAsString();
        }
    }
    CHECK(watched == list);
    v1::PeerInfo engine;
    CHECK(engine.ParseFromString(list.at("Engine")));
    CHECK(engine.has_agent() && engine.simulation_state() == "Running");
    v1::PeerInfo body;
    CHECK(body.ParseFromString(list.at("Body")));
    CHECK(!body.has_agent() && body.simulation_state() == "ReadyToRun");
    CHECK(!body.has_first_step_ns());
    CHECK(body.first_step_origin() == v1::FIRST_STEP_ORIGIN_UNSPECIFIED);

    // A change of a SIL Kit state reaches the watch as the peer ListPeers then reports.
    time.change([](ScriptedTime& t) { t.members[1].second = "Running"; });
    server.simulation()->poll();
    const auto u = w.next(v1::Update::kPeer);
    CHECK(u.has_value());
    CHECK(u->peer().participant() == "Body");
    CHECK(!u->peer().has_first_step_ns());
    CHECK(u->peer().first_step_origin() == v1::FIRST_STEP_ORIGIN_UNSPECIFIED);
    CHECK(u->peer().SerializeAsString() == listed(*stub).at("Body"));
    w.context.TryCancel();
}

TEST_CASE(control_server_watch_simulation_state_carries_latched_first_step)
{
    ScriptedTime time;
    time.change([](ScriptedTime& t) {
        t.members[0].second = "Running";
        t.members[1].second = "Running";
    });
    control_grpc::ServerOptions options;
    options.time = &time;
    options.monitor_period = 0ms;
    control_grpc::ControlServer server(options);

    server.hub().retain_incarnation_history("Engine");
    CHECK(server.hub().expect_late_join("Engine"));
    control::VariableInfo rpm;
    rpm.name = "rpm";
    rpm.type = control::ValueType::Real;
    rpm.causality = control::Causality::Output;

    control::PeerHello engine_hello;
    engine_hello.participant = "Engine";
    engine_hello.incarnation = "eng-1";
    engine_hello.schema = {rpm};
    engine_hello.virtual_time = true;
    engine_hello.step = 10ms;
    engine_hello.max_pending = 4;
    const auto c_eng = server.hub().agent_connected(engine_hello, std::make_shared<NullLink>());
    CHECK(c_eng != 0);

    control::PeerHello body_hello;
    body_hello.participant = "Body";
    body_hello.incarnation = "body-1";
    body_hello.schema = {rpm};
    body_hello.virtual_time = true;
    body_hello.step = 10ms;
    body_hello.max_pending = 4;
    const auto c_body = server.hub().agent_connected(body_hello, std::make_shared<NullLink>());
    CHECK(c_body != 0);

    auto stub = v1::ControlService::NewStub(channel(server));
    WatchStream w(*stub, false, false);
    for (const auto& u : w.initial())
    {
        if (u.kind_case() == v1::Update::kPeer)
        {
            CHECK(!u.peer().has_first_step_ns());
        }
    }

    // Latch first_step (805 ms on Engine, observed 0 ns on Body). No extra Watch PeerInfo push occurs;
    // when SIL Kit simulation_state transitions next, Watch carries the latched first_step_ns matching ListPeers.
    server.hub().agent_values(c_eng, control::Snapshot{SimTime{} + 805ms, 1, {control::Value{100.0}}});
    server.hub().agent_values(c_body, control::Snapshot{SimTime{}, 1, {control::Value{10.0}}});

    time.change([](ScriptedTime& t) {
        t.members[0].second = "Paused";
        t.members[1].second = "Paused";
    });
    server.simulation()->poll();

    const auto list = listed(*stub);
    std::map<std::string, v1::PeerInfo> seen;
    for (int i = 0; i < 2; ++i)
    {
        const auto u = w.next(v1::Update::kPeer);
        CHECK(u.has_value());
        seen[u->peer().participant()] = u->peer();
        CHECK(u->peer().SerializeAsString() == list.at(u->peer().participant()));
    }
    CHECK(seen.at("Engine").simulation_state() == "Paused");
    CHECK(seen.at("Engine").has_first_step_ns());
    CHECK_EQ(seen.at("Engine").first_step_ns(), std::int64_t{805'000'000});
    CHECK(seen.at("Engine").first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);

    CHECK(seen.at("Body").simulation_state() == "Paused");
    CHECK(seen.at("Body").has_first_step_ns());
    CHECK_EQ(seen.at("Body").first_step_ns(), std::int64_t{0});
    CHECK(seen.at("Body").first_step_origin() == v1::FIRST_STEP_ORIGIN_ZERO);
    w.context.TryCancel();
}

TEST_CASE(control_server_watch_does_not_leak_first_step_across_forget_peer_aba)
{
    // Unregistered peer disconnect -> forget_peer -> reconnect with same participant & incarnation
    // resets Hub generation back to 1, while connection_id is globally monotonic (c2 != c1).
    // Queued PeerInfo for old connection c1 must never inherit c2's latched 805 ms first_step_ns;
    // the new connection c2 must observe 805 ms cleanly.
    ScriptedTime time;
    time.change([](ScriptedTime& t) {
        t.members[0].second = "Running";
        t.members[1].second = "Running";
    });
    control_grpc::ServerOptions options;
    options.time = &time;
    options.monitor_period = 0ms;
    control_grpc::ControlServer server(options);

    control::VariableInfo rpm;
    rpm.name = "rpm";
    rpm.type = control::ValueType::Real;
    rpm.causality = control::Causality::Output;

    control::PeerHello hello;
    hello.participant = "Engine";
    hello.incarnation = "same-inc";
    hello.schema = {rpm};
    hello.virtual_time = true;
    hello.step = 10ms;
    hello.max_pending = 4;

    const auto c1 = server.hub().agent_connected(hello, std::make_shared<NullLink>());
    CHECK(c1 != 0);
    // Capture the cached Watch PeerInfo for c1 before disconnect/forget_peer.
    const auto peers_c1 = server.hub().peers();
    CHECK_EQ(peers_c1.size(), 1U);
    control::PeerInfo cached_c1 = peers_c1[0];
    CHECK_EQ(cached_c1.connection_id, c1);
    CHECK_EQ(cached_c1.generation, std::uint64_t{1});
    CHECK(!cached_c1.first_step.has_value());

    auto stub = v1::ControlService::NewStub(channel(server));
    WatchStream w(*stub, false, false);
    for (const auto& u : w.initial())
    {
        if (u.kind_case() == v1::Update::kPeer && u.peer().participant() == "Engine")
        {
            CHECK_EQ(u.peer().connection_id(), c1);
            CHECK(!u.peer().has_first_step_ns());
        }
    }

    // Disconnect c1, forget_peer (unregistered -> generation resets to 1), reconnect c2 with
    // identical incarnation, and capture unobserved c2 snapshot before latching seq == 1.
    server.hub().agent_disconnected(c1);
    CHECK(server.hub().forget_peer("Engine"));
    const auto c2 = server.hub().agent_connected(hello, std::make_shared<NullLink>());
    CHECK(c2 != 0 && c2 != c1);
    const auto peers_c2 = server.hub().peers();
    CHECK_EQ(peers_c2.size(), 1U);
    control::PeerInfo cached_c2 = peers_c2[0];
    CHECK_EQ(cached_c2.connection_id, c2);
    CHECK_EQ(cached_c2.generation, std::uint64_t{1}); // ABA: same generation and incarnation as c1
    CHECK(!cached_c2.first_step.has_value());

    // Synchronize Watch before injecting seq == 1: observe c2 connected as unobserved (and verify
    // any emitted c1 disconnect is also unobserved) so the test order is deterministic.
    bool saw_c2_connect = false;
    while (!saw_c2_connect)
    {
        const auto u = w.next(v1::Update::kPeer);
        CHECK(u.has_value());
        if (u->peer().participant() != "Engine")
        {
            continue;
        }
        if (u->peer().connection_id() == c1)
        {
            CHECK(!u->peer().connected());
            CHECK(!u->peer().has_first_step_ns());
        }
        else if (u->peer().connection_id() == c2)
        {
            CHECK(u->peer().connected());
            CHECK(u->peer().incarnation() == "same-inc");
            CHECK(!u->peer().has_first_step_ns());
            CHECK(u->peer().first_step_origin() == v1::FIRST_STEP_ORIGIN_ZERO);
            saw_c2_connect = true;
        }
    }
    CHECK(saw_c2_connect);

    // Latch seq == 1 (805 ms) on c2 (no extra Watch PeerInfo push).
    server.hub().agent_values(c2, control::Snapshot{SimTime{} + 805ms, 1, {control::Value{100.0}}});

    // Direct deterministic ABA proof: old c1 (same generation=1 and incarnation="same-inc",
    // different connection_id) must NOT inherit c2's 805 ms; new c2 MUST refresh to 805 ms.
    control_grpc::detail::refresh_unobserved_first_step(server.hub(), cached_c1);
    CHECK(!cached_c1.first_step.has_value());
    control_grpc::detail::refresh_unobserved_first_step(server.hub(), cached_c2);
    CHECK(cached_c2.first_step.has_value());
    CHECK_EQ(cached_c2.first_step->time_since_epoch().count(), std::int64_t{805'000'000});

    // Subsequent SIL Kit simulation_state transition delivers c2 with latched 805 ms matching ListPeers.
    time.change([](ScriptedTime& t) { t.members[0].second = "Paused"; });
    server.simulation()->poll();
    const auto u_paused = w.next(v1::Update::kPeer);
    CHECK(u_paused.has_value());
    CHECK(u_paused->peer().participant() == "Engine");
    CHECK_EQ(u_paused->peer().connection_id(), c2);
    CHECK(u_paused->peer().simulation_state() == "Paused");
    CHECK(u_paused->peer().has_first_step_ns());
    CHECK_EQ(u_paused->peer().first_step_ns(), std::int64_t{805'000'000});
    CHECK(u_paused->peer().SerializeAsString() == listed(*stub).at("Engine"));
    w.context.TryCancel();
}

TEST_CASE(simulation_monitor_stop_joins_thread_and_stops_reading_time_control)
{
    auto time = std::make_unique<ScriptedTime>();
    SimulationMonitorOptions options;
    options.period = 1ms;
    SimulationMonitor monitor(*time, options);
    const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(10s);
    while (time->state_reads.load() < 2 && std::chrono::steady_clock::now() < deadline)
    {
        std::this_thread::sleep_for(1ms);
    }
    CHECK(time->state_reads.load() >= 2);

    monitor.stop();
    monitor.stop(); // idempotent
    // Destroy TimeControl before SimulationMonitor: stop() joined the thread, so nothing reads it.
    time.reset();
    std::this_thread::sleep_for(50ms);
    monitor.poll(); // no-op after stop()
    CHECK(monitor.snapshot().version >= 1U);
}

TEST_CASE(control_server_shutdown_stops_monitor_before_time_control_is_destroyed)
{
    auto time = std::make_unique<ScriptedTime>();
    control_grpc::ServerOptions options;
    options.time = time.get();
    options.monitor_period = 1ms;
    control_grpc::ControlServer server(options);
    auto stub = v1::ControlService::NewStub(channel(server));
    WatchStream w(*stub, true, true);
    CHECK(!w.initial().empty());

    const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(10s);
    while (time->state_reads.load() < 2 && std::chrono::steady_clock::now() < deadline)
    {
        std::this_thread::sleep_for(1ms);
    }
    CHECK(time->state_reads.load() >= 2);

    server.shutdown();
    v1::Update u;
    while (w.reader->Read(&u))
    {
    }
    // Destroy TimeControl while ControlServer is still alive: shutdown() already stopped SimulationMonitor.
    time.reset();
    std::this_thread::sleep_for(50ms);
    CHECK(server.simulation() != nullptr);
    server.simulation()->poll(); // no-op after stop()
    CHECK(server.simulation()->snapshot().version >= 1U);
    server.shutdown(); // idempotent
}

TEST_CASE(control_server_get_time_and_waiting_slices_do_not_poll_monitor)
{
    ScriptedTime time;
    control_grpc::ServerOptions options;
    options.time = &time;
    options.monitor_period = 0ms; // only explicit poll(), mutating time RPCs, or WaitPaused completion poll
    control_grpc::ControlServer server(options);
    auto stub = v1::ControlService::NewStub(channel(server));

    const int initial_participant_reads = time.participant_reads.load();
    const int initial_state_reads = time.state_reads.load();
    const std::uint64_t initial_version = server.simulation()->snapshot().version;

    // Update TimeView directly: GetTime reads state() directly without triggering monitor_->poll().
    time.change([](ScriptedTime& t) {
        t.view.now = SimTime{} + 25ms;
        t.view.paused = false;
        t.wait_paused_result.reset();
    });
    {
        grpc::ClientContext context;
        v1::TimeState reply;
        CHECK(stub->GetTime(&context, v1::GetTimeRequest{}, &reply).ok());
        CHECK(reply.available() && !reply.paused() && reply.now_ns() == 25'000'000);
    }
    CHECK_EQ(time.state_reads.load(), initial_state_reads + 1);
    CHECK_EQ(time.participant_reads.load(), initial_participant_reads);
    CHECK_EQ(server.simulation()->snapshot().version, initial_version);

    // WaitPaused (not paused, times out) does not trigger monitor_->poll() on wait slices.
    {
        grpc::ClientContext context;
        v1::WaitPausedRequest request;
        request.set_timeout_ms(10);
        v1::TimeState reply;
        CHECK(stub->WaitPaused(&context, request, &reply).error_code() == grpc::StatusCode::DEADLINE_EXCEEDED);
    }
    CHECK_EQ(time.participant_reads.load(), initial_participant_reads);
    CHECK_EQ(server.simulation()->snapshot().version, initial_version);

    // WaitPaused (pause reached) polls the monitor once so ListPeers and Watch reflect the pause point.
    time.change([](ScriptedTime& t) {
        t.view.paused = true;
        t.members[0].second = "Running";
        t.wait_paused_result = SimTime{} + 25ms;
    });
    {
        grpc::ClientContext context;
        v1::WaitPausedRequest request;
        request.set_timeout_ms(500);
        v1::TimeState reply;
        CHECK(stub->WaitPaused(&context, request, &reply).ok());
        CHECK(reply.available() && reply.paused() && reply.now_ns() == 25'000'000);
    }
    CHECK_EQ(time.participant_reads.load(), initial_participant_reads + 1);
    const std::uint64_t after_wait_version = server.simulation()->snapshot().version;
    CHECK(after_wait_version > initial_version);
    CHECK(server.simulation()->snapshot().state_of("Engine") == "Running");

    // A mutating time RPC (Pause) still polls the monitor so Watch streams see the change promptly.
    time.change([](ScriptedTime& t) { t.view.now = SimTime{} + 35ms; });
    {
        grpc::ClientContext context;
        v1::TimeState reply;
        CHECK(stub->Pause(&context, v1::PauseRequest{}, &reply).ok());
    }
    CHECK_EQ(time.participant_reads.load(), initial_participant_reads + 2);
    CHECK(server.simulation()->snapshot().version > after_wait_version);

    // WaitPaused refused (simulation ended): polls the monitor and surfaces FAILED_PRECONDITION + reason + message.
    const std::string ended_msg =
        "the simulation is not running: it was aborted because participant 'Engine' failed: its process exited with code 1; "
        "wait_paused works from the start of the run until the simulation ends";
    time.change([&](ScriptedTime& t) {
        t.view.ended = true;
        t.members[0].second = "Error";
        t.wait_paused_refused = std::make_pair(std::string("not-running"), ended_msg);
    });
    {
        grpc::ClientContext context;
        v1::WaitPausedRequest request;
        request.set_timeout_ms(500);
        v1::TimeState reply;
        const grpc::Status status = stub->WaitPaused(&context, request, &reply);
        CHECK(status.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(status.error_message() == ended_msg);
        const auto& trailing = context.GetServerTrailingMetadata();
        const auto it = trailing.find("vehicle-sil-reason");
        CHECK(it != trailing.end() && std::string(it->second.data(), it->second.size()) == "not-running");
    }
    CHECK_EQ(time.participant_reads.load(), initial_participant_reads + 3);
    CHECK(server.simulation()->snapshot().state_of("Engine") == "Error");

    // Slice-boundary TOCTOU: wait_paused(slice) returns nullopt right before detach() sets ended=true
    // and Refused(not-running). ControlServiceImpl::WaitPaused sees state.ended, re-checks wait_paused(0),
    // and surfaces FAILED_PRECONDITION + vehicle-sil-reason=not-running + end cause.
    const std::string slice_ended_msg =
        "the simulation is not running: it reached stop_at_ms (60 ms) and ended; "
        "wait_paused works from the start of the run until the simulation ends";
    time.change([&](ScriptedTime& t) {
        t.view.ended = false;
        t.view.paused = false;
        t.wait_paused_result.reset();
        t.wait_paused_refused.reset();
        t.after_wait_paused_once = [slice_ended_msg](ScriptedTime& s) {
            s.view.ended = true;
            s.wait_paused_refused = std::make_pair(std::string("not-running"), slice_ended_msg);
        };
    });
    {
        grpc::ClientContext context;
        v1::WaitPausedRequest request;
        request.set_timeout_ms(500);
        v1::TimeState reply;
        const grpc::Status status = stub->WaitPaused(&context, request, &reply);
        CHECK(status.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(status.error_message() == slice_ended_msg);
        const auto& trailing = context.GetServerTrailingMetadata();
        const auto it = trailing.find("vehicle-sil-reason");
        CHECK(it != trailing.end() && std::string(it->second.data(), it->second.size()) == "not-running");
    }
    CHECK_EQ(time.participant_reads.load(), initial_participant_reads + 4);

    // Standalone TimeControl (e.g. time_control_of): wait_paused(0) returns nullopt without throwing
    // Refused, so WaitPaused preserves its generic "the simulation has ended" message.
    time.change([](ScriptedTime& t) {
        t.view.ended = true;
        t.view.paused = false;
        t.wait_paused_result.reset();
        t.wait_paused_refused.reset();
        t.after_wait_paused_once = nullptr;
    });
    {
        grpc::ClientContext context;
        v1::WaitPausedRequest request;
        request.set_timeout_ms(500);
        v1::TimeState reply;
        const grpc::Status status = stub->WaitPaused(&context, request, &reply);
        CHECK(status.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(status.error_message() == "the simulation has ended");
        const auto& trailing = context.GetServerTrailingMetadata();
        CHECK(trailing.find("vehicle-sil-reason") == trailing.end());
    }
    CHECK_EQ(time.participant_reads.load(), initial_participant_reads + 5);
}
