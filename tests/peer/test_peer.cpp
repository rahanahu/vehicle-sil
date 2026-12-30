// SPDX-License-Identifier: MIT
//
// vehicle_sil::Peer on real SIL Kit participants (in-process registry): J1939 ECUs, LIN master
// and slave, J1939 and LIN in one participant, the same results as the local virtual bus,
// real time with an external port, set-up errors, failures and the order of destruction; the
// ECU application of examples/j1939/ecu_pair on two participants.
#include "ecu_pair.hpp"
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/j1939/toolbox.hpp"
#include "vehicle_sil/local/local_bench.hpp"
#include "vehicle_sil/peer/peer.hpp"
#include "vehicle_sil/step/real_time_clock.hpp"
#include "vehicle_sil/testkit/recorders.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::LifecycleMode;
using vehicle_sil::Peer;
using vehicle_sil::PeerOptions;
using vehicle_sil::SimDuration;
using vehicle_sil::SimTime;
using vehicle_sil::SimulationController;
using vehicle_sil::SimulationControllerOptions;
using vehicle_sil::VirtualTimeOptions;
using vehicle_sil::unit::InProcessRegistry;
using vehicle_sil::unit::throws;
using vehicle_sil::unit::throws_with;
namespace can = vehicle_sil::can;
namespace j1939 = vehicle_sil::j1939;
namespace lin = vehicle_sil::lin;
namespace orch = SilKit::Services::Orchestration;
using j1939::EventKind;

namespace {

constexpr j1939::Pgn kPgnEngineSpeed{0xFF10}; ///< proprietary B: the engine's broadcast
constexpr j1939::Pgn kPgnSoftwareId{0xFEDA};
constexpr lin::LinId kCommandId = 0x10; ///< published by the master: the value from J1939
constexpr lin::LinId kDoorId = 0x20;    ///< published by the slave: the door state

SimTime at(std::chrono::nanoseconds t) { return SimTime{} + t; }
std::int64_t ms(SimTime t) { return (t - SimTime{}) / 1ms; }

PeerOptions coordinated(std::string name, const std::string& uri, SimDuration step)
{
    PeerOptions o;
    o.participant = std::move(name);
    o.registry_uri = uri;
    o.lifecycle = LifecycleMode::Coordinated;
    o.virtual_time = VirtualTimeOptions{step, std::nullopt, std::nullopt};
    return o;
}

/// Starts `body`, whose start fails, and waits until others have seen it in Error. If they do not,
/// the failure says what they saw and what the start and the participant said.
void start_and_wait_for_the_error(SimulationController& controller, Peer& body, const vehicle_sil::unit::StateLog& log)
{
    std::string start = "returned";
    std::exception_ptr bodyError;
    std::thread starter([&] {
        try
        {
            body.start(scaled_timeout(30s));
        }
        catch (...)
        {
            bodyError = std::current_exception();
        }
    });
    struct Joiner
    {
        std::thread& thread;
        ~Joiner()
        {
            if (thread.joinable())
            {
                thread.join();
            }
        }
    } joiner{starter};
    const auto give_up = [&] {
        return log.reached(orch::ParticipantState::Error) ? std::string("peer errored") : std::string{};
    };
    try
    {
        controller.start(scaled_timeout(30s), give_up);
    }
    catch (const std::exception& e)
    {
        // The start fails with the participant; what is checked is how the failure is reported.
        start = std::string("threw \"") + e.what() + "\"";
    }
    starter.join();
    if (start == "returned" && bodyError)
    {
        try
        {
            std::rethrow_exception(bodyError);
        }
        catch (const std::exception& e)
        {
            start = std::string("threw \"") + e.what() + "\"";
        }
    }
    if (!vehicle_sil::unit::eventually([&] { return log.reached(orch::ParticipantState::Error); }, 20s))
    {
        throw vehicle_sil::unit::Failure(
            "others did not see the participant in Error; the states they saw: " + log.text() + "; start " + start +
            "; the participant's own state: " + orch::to_string(body.runtime().state()));
    }
}

/// What a receiver saw before 500 ms, as text.
struct Seen
{
    std::vector<std::string> lines;
    void add(const j1939::Message& m)
    {
        if (m.time >= at(500ms))
        {
            return; // the runs end at slightly different steps
        }
        lines.push_back(std::to_string(m.pgn.value()) + " " + std::to_string(m.source) + " " + std::to_string(ms(m.time)) + " " +
                        std::to_string(m.data.empty() ? -1 : m.data[0]));
    }
};

} // namespace

TEST_CASE(peer_runs_j1939_and_lin_nodes_in_three_participants)
{
    InProcessRegistry registry;
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Engine", "Body", "Door"};
    control.stop_at = 1s;
    SimulationController controller(control);

    // Models first: they outlive the peers whose handlers use them.
    std::uint8_t engineCounter = 0;
    std::uint8_t lastSpeed = 0;
    std::vector<lin::LinScheduleResult> bodyResults;
    std::vector<std::uint8_t> doorCommands;

    // Engine: one J1939 ECU.
    Peer engine(coordinated("Engine", registry.uri, 10ms));
    auto& engineEcu = engine.j1939("J1939_CAN").add_node(
        {0x00, j1939::Name{}.set_identity_number(0x2345).set_manufacturer_code(0x7F0)});
    engine.every(50ms, [&](SimTime) {
        const std::uint8_t data[2]{++engineCounter, 0};
        static_cast<void>(engineEcu.send(kPgnEngineSpeed, data));
    });

    // Body: a J1939 node and the LIN master; forwards the engine's value on LIN.
    Peer body(coordinated("Body", registry.uri, 5ms));
    auto& bodyEcu = body.j1939("J1939_CAN").add_node({0x21});
    bodyEcu.on_message(kPgnEngineSpeed, [&](const j1939::Message& m) { lastSpeed = m.data[0]; });
    auto& master = body.lin_master("BODY_LIN",
                                   {{kCommandId, 2, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Master},
                                    {kDoorId, 1, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Slave}});
    master.on_result([&](const lin::LinScheduleResult& r) { bodyResults.push_back(r); });
    body.on_step([&](SimTime now) {
        // The step's time in byte 1: the header sent in this step carries it (the application
        // runs before the LIN step).
        const std::uint8_t data[2]{lastSpeed, static_cast<std::uint8_t>(ms(now) / 5)};
        master.set_frame_data(kCommandId, data);
    });
    vehicle_sil::testkit::J1939Events bodyEvents(body.network("J1939_CAN"));

    // Door: a LIN slave.
    Peer door(coordinated("Door", registry.uri, 5ms));
    lin::LinSlaveOptions slaveOptions;
    slaveOptions.subscriptions = {kCommandId};
    auto& slave = door.lin_slave("BODY_LIN", slaveOptions);
    slave.on_frame([&](const lin::LinReceivedFrame& f) { doorCommands.push_back(f.data[0]); });
    door.every(10ms, [&](SimTime now) {
        const std::uint8_t state[1]{static_cast<std::uint8_t>(ms(now) >= 500 ? 1 : 0)};
        slave.set_response(now, kDoorId, state);
    });

    start_together(controller, {&engine, &body, &door});
    for (Peer* p : {&engine, &body, &door})
    {
        const auto state = p->wait(scaled_timeout(60s));
        CHECK(state.has_value() && *state == orch::ParticipantState::Shutdown);
        CHECK(!p->failed());
    }

    CHECK(engineEcu.address_state() == j1939::AddressState::Claimed);
    // The body received the engine's broadcasts (sent at 0, 50, ..., 950 ms; the claim first).
    const auto speeds = bodyEvents.of(EventKind::MessageReceived, [](const auto& r) { return r.event.pgn == kPgnEngineSpeed; });
    CHECK(speeds.size() >= 19u);
    CHECK_EQ(speeds.front().data[0], 1u);
    CHECK(speeds.front().event.time == at(0ms));
    // LIN: the door answered, and saw the engine's value forwarded by the body.
    std::size_t doorOk = 0;
    bool doorOpenSeen = false;
    for (const auto& r : bodyResults)
    {
        if (r.id == kDoorId && r.status == lin::LinResultStatus::Ok)
        {
            ++doorOk;
            doorOpenSeen = doorOpenSeen || r.data[0] == 1;
        }
    }
    CHECK(doorOk >= 20u);
    CHECK(doorOpenSeen);
    std::size_t commands = 0;
    for (const auto& r : bodyResults)
    {
        if (r.id == kCommandId)
        {
            ++commands;
            CHECK_EQ(static_cast<int>(r.data[1]), static_cast<int>((ms(r.header_time) / 5) & 0xFF));
        }
    }
    CHECK(commands >= 20u); // every 40 ms
    CHECK(!doorCommands.empty());
    CHECK(doorCommands.back() >= 15u);
}

namespace {

/// Brake and engine on J1939: the engine claims, broadcasts and answers a request with a
/// long message (RTS/CTS); the brake records what it receives. On the local virtual bus or on
/// SIL Kit through Peer, with the same steps.
struct BrakeModel
{
    Seen seen;
};

void install_engine_ecu(j1939::Network& can)
{
    auto& ecu = can.add_node({0x00, j1939::Name{}.set_identity_number(0x2345).set_manufacturer_code(0x7F0)});
    ecu.on_request(kPgnSoftwareId, [](j1939::RequestContext& r) {
        std::vector<std::uint8_t> id(40, 0x41);
        static_cast<void>(r.respond(id));
    });
}

void engine_step(j1939::Network& can, int& sent, SimTime now)
{
    if (ms(now) % 20 == 0)
    {
        const std::uint8_t data[2]{static_cast<std::uint8_t>(++sent), 0};
        static_cast<void>(can.node(0).send(kPgnEngineSpeed, data));
    }
}

void install_brake_ecu(j1939::Network& can, BrakeModel& model)
{
    auto& ecu = can.add_node({0x0B});
    ecu.on_any_message([&model](const j1939::Message& m) { model.seen.add(m); });
}

void brake_step(j1939::Network& can, SimTime now)
{
    if (now == at(200ms))
    {
        static_cast<void>(can.node(0).request(kPgnSoftwareId, 0x00));
    }
}

std::vector<std::string> on_local_bus()
{
    BrakeModel model;
    int sent = 0;
    vehicle_sil::LocalBench bus;
    auto& engineCan = bus.add_j1939("engine", 10ms);
    install_engine_ecu(engineCan);
    bus.on_step("engine", [&](SimTime now) { engine_step(engineCan, sent, now); });
    auto& brakeCan = bus.add_j1939("brake", 5ms);
    install_brake_ecu(brakeCan, model);
    bus.on_step("brake", [&](SimTime now) { brake_step(brakeCan, now); });
    bus.run_until(at(600ms));
    return model.seen.lines;
}

std::vector<std::string> on_silkit()
{
    BrakeModel model;
    int sent = 0;
    InProcessRegistry registry;
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Engine", "Brake"};
    control.stop_at = 600ms;
    SimulationController controller(control);
    Peer engine(coordinated("Engine", registry.uri, 10ms));
    auto& engineCan = engine.j1939("J1939_CAN");
    install_engine_ecu(engineCan);
    engine.on_step([&](SimTime now) { engine_step(engineCan, sent, now); });
    Peer brake(coordinated("Brake", registry.uri, 5ms));
    auto& brakeCan = brake.j1939("J1939_CAN");
    install_brake_ecu(brakeCan, model);
    brake.on_step([&](SimTime now) { brake_step(brakeCan, now); });
    start_together(controller, {&engine, &brake});
    CHECK(engine.wait(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK(brake.wait(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK(!engine.failed());
    CHECK(!brake.failed());
    return model.seen.lines;
}

} // namespace

TEST_CASE(peer_gives_the_same_results_as_the_local_virtual_bus)
{
    const auto local = on_local_bus();
    const auto silkit = on_silkit();
    CHECK(local.size() > 25u);
    bool longMessage = false;
    for (const auto& line : local)
    {
        longMessage = longMessage || line.rfind(std::to_string(kPgnSoftwareId.value()) + " ", 0) == 0;
    }
    CHECK(longMessage);
    CHECK(silkit == local);
}

TEST_CASE(peer_runs_alone_until_the_end_of_its_virtual_time)
{
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Alone";
    o.registry_uri = registry.uri;
    o.virtual_time = VirtualTimeOptions{10ms, std::nullopt, at(200ms)};
    std::vector<std::int64_t> steps;
    std::vector<std::int64_t> periodic;
    Peer peer(o);
    peer.on_step([&](SimTime now) { steps.push_back(ms(now)); });
    peer.every(30ms, [&](SimTime now) { periodic.push_back(ms(now)); });
    peer.every(25ms, [&](SimTime now) { periodic.push_back(1000 + ms(now)); }); // not a multiple of the step
    std::vector<std::int64_t> once;
    peer.at(at(25ms), [&](SimTime now) { once.push_back(ms(now)); }); // not on the step grid: 30
    peer.at(at(0ms), [&](SimTime now) { once.push_back(100 + ms(now)); });
    CHECK(peer.run(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK((once == std::vector<std::int64_t>{100, 30}));
    CHECK(!steps.empty());
    CHECK_EQ(steps.front(), 0);
    CHECK(steps.back() <= 200);
    std::vector<std::int64_t> expected;
    for (const std::int64_t t : steps)
    {
        if (t % 30 == 0)
        {
            expected.push_back(t);
        }
        // 25 ms: the first step at or after 0, 25, 50, ...: 0, 30, 50, 80, 100, 130, 150, ...
        if (t % 50 == 0 || t % 50 == 30)
        {
            expected.push_back(1000 + t);
        }
    }
    CHECK(periodic == expected);
}

TEST_CASE(peer_stops_from_a_step_and_reports_failures)
{
    InProcessRegistry registry;
    {
        PeerOptions o;
        o.participant = "Stopper";
        o.registry_uri = registry.uri;
        o.virtual_time = VirtualTimeOptions{10ms, std::nullopt, std::nullopt};
        Peer peer(o);
        std::int64_t last = 0;
        peer.on_step([&](SimTime now) {
            last = ms(now);
            if (now == at(100ms))
            {
                peer.request_stop("done");
            }
        });
        CHECK(peer.run(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
        CHECK(last >= 100);
        CHECK(!peer.failed());
    }
    {
        PeerOptions o;
        o.participant = "Failing";
        o.registry_uri = registry.uri;
        o.virtual_time = VirtualTimeOptions{10ms, std::nullopt, std::nullopt};
        Peer peer(o);
        peer.on_step([&](SimTime now) {
            if (now == at(50ms))
            {
                throw std::runtime_error("model failed");
            }
        });
        peer.start();
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (!peer.failed() && std::chrono::steady_clock::now() < deadline)
        {
            std::this_thread::sleep_for(5ms);
        }
        CHECK(peer.failed());
        CHECK(peer.error().find("model failed") != std::string::npos);
        peer.stop();
    }
}

TEST_CASE(peer_setup_errors)
{
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Setup";
    o.registry_uri = registry.uri;
    o.virtual_time = VirtualTimeOptions{10ms, std::nullopt, at(50ms)};
    Peer peer(o);
    peer.j1939("CAN1");
    CHECK(throws<std::invalid_argument>([&] { peer.j1939("CAN1"); }));
    CHECK(throws<std::invalid_argument>([&] { peer.j1939(""); }));
    CHECK(throws<std::out_of_range>([&] { static_cast<void>(peer.network("CAN2")); }));
    CHECK(throws<std::invalid_argument>([&] { peer.every(0ms, [](SimTime) {}); }));
    CHECK(throws<std::invalid_argument>([&] { peer.every(-1ms, [](SimTime) {}); }));
    CHECK(throws<std::invalid_argument>([&] { peer.every(10ms, {}); }));
    CHECK(throws<std::invalid_argument>([&] { peer.on_step({}); }));
    CHECK(throws<std::invalid_argument>([&] { peer.at(at(10ms), {}); }));
    // A real-time port on a peer with virtual time: the host refuses it, nothing is kept.
    class RealTimeOnly final : public can::Port
    {
    public:
        [[nodiscard]] can::TimeDomain time_domain() const noexcept override { return can::TimeDomain::RealTime; }
        std::size_t release_before(SimTime, can::FrameSink) override { return 0; }
        can::SendResult send(const can::TimedFrame&) override { return can::SendResult::Accepted; }
    };
    CHECK(throws<std::logic_error>([&] { peer.j1939("XL", std::make_unique<RealTimeOnly>()); }));
    vehicle_sil::J1939ChannelOptions bad;
    bad.port.transmit_queue_capacity = bad.port.event_capacity + 1; // refused by the SIL Kit port
    CHECK(throws<std::invalid_argument>([&] { peer.j1939("BAD", bad); }));
    CHECK(throws<std::out_of_range>([&] { static_cast<void>(peer.network("BAD")); }));
    CHECK(throws<std::out_of_range>([&] { static_cast<void>(peer.network("XL")); }));
    CHECK(peer.silkit_port("CAN1") != nullptr);
    // LIN: a network name is one kind of network, and one LIN node per LIN network.
    const lin::LinScheduleTable linSchedule{{0x10, 1, lin::LinChecksumModel::Enhanced, 10ms}};
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_slave("")); }));
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_slave("CAN1")); }));
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_master("CAN1", linSchedule)); }));
    auto& linMaster = peer.lin_master("LIN1", linSchedule);
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_slave("LIN1")); }));
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_master("LIN1", linSchedule)); }));
    CHECK(throws<std::invalid_argument>([&] { peer.j1939("LIN1"); }));
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(static_cast<vehicle_sil::Ecu&>(peer).can("LIN1")); }));
    vehicle_sil::J1939ChannelOptions linController;
    linController.controller_name = "LIN1"; // the LIN controller's name
    CHECK(throws<std::invalid_argument>([&] { peer.j1939("CAN4", linController); }));
    // Invalid schedules and options make no SIL Kit controller: the same name works afterwards.
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_master("LIN2", {})); })); // invalid schedule
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_master("LIN2", linSchedule, lin::LinMasterOptions{-1ms})); }));
    auto& linMaster2 = peer.lin_master("LIN2", linSchedule);
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_slave("LIN5", lin::LinSlaveOptions{{0x40}, std::nullopt})); }));
    CHECK(throws<std::invalid_argument>([&] { static_cast<void>(peer.lin_slave("LIN5", lin::LinSlaveOptions{{}, 0ms})); }));
    static_cast<void>(peer.lin_slave("LIN5", lin::LinSlaveOptions{{0x10}, std::nullopt}));
    CHECK(peer.run(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK(throws<std::logic_error>([&] { peer.j1939("CAN3"); }));
    CHECK(throws<std::logic_error>([&] { static_cast<void>(peer.lin_slave("LIN3")); }));
    // The master ran its schedule (nobody answers 0x10).
    CHECK(linMaster.statistics().headers_sent >= 4u);
    CHECK_EQ(linMaster.statistics().no_responses + 1, linMaster.statistics().headers_sent);
    CHECK(linMaster2.statistics().headers_sent >= 4u);
    CHECK(throws<std::logic_error>([&] { peer.on_step([](SimTime) {}); }));
    CHECK(throws<std::logic_error>([&] { peer.every(10ms, [](SimTime) {}); }));
    CHECK(throws<std::logic_error>([&] { peer.at(at(100ms), [](SimTime) {}); }));
    CHECK(throws<std::logic_error>([&] { peer.start(); }));

    PeerOptions zeroEnd = o;
    zeroEnd.participant = "ZeroEnd";
    zeroEnd.virtual_time = VirtualTimeOptions{10ms, std::nullopt, at(0ms)};
    CHECK(throws<std::invalid_argument>([&] { Peer never(zeroEnd); }));

    PeerOptions rt;
    rt.participant = "RealTimeSetup";
    rt.registry_uri = registry.uri;
    rt.virtual_time = std::nullopt;
    Peer realTime(rt);
    CHECK(realTime.real_time_clock() != nullptr);
    CHECK(throws<std::logic_error>([&] { static_cast<void>(realTime.lin_slave("LIN1")); }));
    CHECK(throws<std::logic_error>([&] { static_cast<void>(realTime.lin_master("LIN1", {})); }));
    CHECK(throws_with<std::logic_error>(
        [&] { static_cast<void>(realTime.ethernet("ETH")); },
        "vehicle_sil::Peer: ethernet(\"ETH\") needs virtual time: a peer in real time has no Ethernet. Give the peer "
        "a step (PeerOptions::virtual_time)"));
}

namespace {

/// A port of TimeDomain::RealTime fed by the test (stands for a Vector XL adapter).
class FakeRealTimePort final : public can::Port
{
public:
    [[nodiscard]] can::TimeDomain time_domain() const noexcept override { return can::TimeDomain::RealTime; }
    std::size_t release_before(SimTime now, can::FrameSink sink) override
    {
        std::deque<can::TimedFrame> ready;
        {
            std::lock_guard lock(mutex_);
            while (!inbox_.empty() && inbox_.front().time < now)
            {
                ready.push_back(inbox_.front());
                inbox_.pop_front();
            }
        }
        for (const auto& f : ready)
        {
            sink(f);
        }
        return ready.size();
    }
    can::SendResult send(const can::TimedFrame& frame) override
    {
        std::lock_guard lock(mutex_);
        sent_.push_back(frame);
        cv_.notify_all();
        return can::SendResult::Accepted;
    }
    void set_wakeup(can::Wakeup wakeup) override
    {
        std::lock_guard lock(mutex_);
        wakeup_ = std::move(wakeup);
    }
    void push(const can::TimedFrame& frame)
    {
        std::lock_guard lock(mutex_);
        inbox_.push_back(frame);
        if (wakeup_)
        {
            wakeup_(frame.time);
        }
    }
    /// Waits until a frame with this PGN was sent.
    bool wait_sent(j1939::Pgn pgn, std::chrono::milliseconds timeout)
    {
        std::unique_lock lock(mutex_);
        return cv_.wait_for(lock, timeout, [&] {
            for (const auto& f : sent_)
            {
                const auto id = j1939::Identifier::decode(f.frame);
                if (id && id->pgn == pgn)
                {
                    return true;
                }
            }
            return false;
        });
    }

private:
    std::mutex mutex_;
    std::condition_variable cv_;
    std::deque<can::TimedFrame> inbox_;
    std::vector<can::TimedFrame> sent_;
    can::Wakeup wakeup_;
};

} // namespace

TEST_CASE(peer_runs_in_real_time_with_an_external_port)
{
    InProcessRegistry registry;
    vehicle_sil::step::ManualRealTimeClock clock;
    PeerOptions o;
    o.participant = "RealTime";
    o.registry_uri = registry.uri;
    o.virtual_time = std::nullopt;
    o.real_time_clock = &clock;
    o.max_idle = 5ms;
    Peer peer(o);
    CHECK(peer.real_time_clock() == &clock);
    auto port = std::make_unique<FakeRealTimePort>();
    FakeRealTimePort& fake = *port;
    auto& ecu = peer.j1939("XL1", std::move(port)).add_node({0x30});
    ecu.on_request(kPgnSoftwareId, [](j1939::RequestContext& r) {
        const std::uint8_t id[4]{'V', '1', '*', 0xFF};
        static_cast<void>(r.respond(id));
    });
    // A SIL Kit CAN port in real-time mode next to it.
    peer.j1939("J1939_CAN").add_node({0x31});
    CHECK(peer.silkit_port("XL1") == nullptr);
    CHECK(peer.silkit_port("J1939_CAN")->time_domain() == can::TimeDomain::RealTime);
    std::atomic<int> steps{0};
    peer.on_step([&](SimTime) { ++steps; });
    peer.start();
    can::Frame request;
    request.id = j1939::Identifier{6, j1939::Pgn{0xEA00}, 0x30, 0x44}.encode();
    request.format = can::IdFormat::Extended;
    request.length = 3;
    request.data[0] = 0xDA;
    request.data[1] = 0xFE;
    request.data[2] = 0x00;
    fake.push(can::TimedFrame{clock.now(), request});
    CHECK(fake.wait_sent(kPgnSoftwareId, 20s));
    CHECK(steps.load() > 0);
    peer.stop();
    CHECK(!peer.failed());
}

TEST_CASE(peer_stop_from_two_threads)
{
    InProcessRegistry registry;
    for (const bool realTime : {false, true})
    {
        PeerOptions o;
        o.participant = realTime ? "StopRealTime" : "StopVirtual";
        o.registry_uri = registry.uri;
        if (realTime)
        {
            o.virtual_time = std::nullopt;
        }
        else
        {
            o.virtual_time = VirtualTimeOptions{1ms, 1.0, std::nullopt}; // paced: still running when stopped
        }
        auto peer = std::make_unique<Peer>(o);
        auto& ecu = peer->j1939("J1939_CAN").add_node({0x30});
        std::atomic<int> steps{0};
        Peer* self = peer.get();
        peer->on_step([&steps, &ecu, self](SimTime) {
            ++steps;
            // Allowed in a step, also while another thread is in stop().
            if (self->failed() || !self->error().empty())
            {
                throw std::logic_error("unexpected failure");
            }
            const std::uint8_t data[1]{1};
            static_cast<void>(ecu.send(kPgnEngineSpeed, data));
        });
        peer->start();
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(20s);
        while (steps.load() < 5 && std::chrono::steady_clock::now() < deadline)
        {
            std::this_thread::sleep_for(1ms);
        }
        CHECK(steps.load() >= 5);
        std::thread other([&] { peer->stop("other thread"); });
        peer->stop("main thread");
        other.join();
        const int after = steps.load();
        std::this_thread::sleep_for(20ms);
        CHECK_EQ(steps.load(), after); // no step after stop()
        CHECK(!peer->failed());
        CHECK(peer->error().empty());
        peer.reset();
    }
}

TEST_CASE(peer_wait_returns_when_another_thread_stops)
{
    // wait() on one thread and stop() on another both finish the lifecycle (no data race).
    InProcessRegistry registry;
    for (const bool realTime : {false, true})
    {
        PeerOptions o;
        o.participant = realTime ? "WaitRealTime" : "WaitVirtual";
        o.registry_uri = registry.uri;
        if (realTime)
        {
            o.virtual_time = std::nullopt;
        }
        else
        {
            o.virtual_time = VirtualTimeOptions{1ms, 1.0, std::nullopt}; // paced: still running when stopped
        }
        Peer peer(o);
        static_cast<void>(peer.j1939("J1939_CAN").add_node({0x30}));
        std::atomic<int> steps{0};
        peer.on_step([&steps](SimTime) { ++steps; });
        peer.start();
        std::optional<orch::ParticipantState> waited;
        std::thread waiter([&] { waited = peer.wait(scaled_timeout(30s)); });
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(20s);
        while (steps.load() < 5 && std::chrono::steady_clock::now() < deadline)
        {
            std::this_thread::sleep_for(1ms);
        }
        peer.stop("main thread");
        waiter.join();
        CHECK(waited == std::optional<orch::ParticipantState>{orch::ParticipantState::Shutdown});
        CHECK(peer.wait(scaled_timeout(1s)) == std::optional<orch::ParticipantState>{orch::ParticipantState::Shutdown});
        CHECK(!peer.failed());
    }
}

TEST_CASE(peer_real_time_failure_leaves_through_error)
{
    // A Coordinated peer in real time whose step fails leaves through Error, as with virtual time,
    // also when its owner stops it as soon as it sees the failure: the controller sees a failure,
    // not an ordinary stop of the whole simulation.
    InProcessRegistry registry;
    vehicle_sil::unit::StateLog log(registry.uri, "Driven");
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Driven"};
    SimulationController controller(control);
    PeerOptions o;
    o.participant = "Driven";
    o.registry_uri = registry.uri;
    o.lifecycle = LifecycleMode::Coordinated;
    o.virtual_time = std::nullopt;
    Peer peer(o);
    static_cast<void>(peer.j1939("J1939_CAN").add_node({0x30}));
    std::atomic<int> steps{0};
    peer.on_step([&steps](SimTime) {
        if (++steps == 5)
        {
            throw std::runtime_error("model failed");
        }
    });
    start_together(controller, {&peer}, scaled_timeout(30s));
    CHECK(vehicle_sil::unit::eventually([&] { return peer.failed(); }, 20s));
    peer.stop("the owner saw the failure");
    CHECK(vehicle_sil::unit::eventually([&] { return log.reached(orch::ParticipantState::Shutdown); }, 10s));
    if (log.after_running() != orch::ParticipantState::Error)
    {
        std::fprintf(stderr, "  states of Driven: %s\n", log.text().c_str());
    }
    CHECK(log.after_running() == orch::ParticipantState::Error);
    CHECK(peer.error().find("model failed") != std::string::npos);
    CHECK(vehicle_sil::unit::eventually([&] { return controller.failed_participant() == std::optional<std::string>("Driven"); }, 10s));
    controller.abort();
}

TEST_CASE(peer_real_time_stop_request_right_after_the_failure_leaves_through_error)
{
    // failed() is true from the moment the host fails, before the driver's thread has reported
    // the failure to the lifecycle. A request_stop() in between (someone saw the failure) must
    // not be an ordinary stop. The exception puts the request exactly there: the driver reads
    // what() once more after the host has failed and before it reports.
    struct AsksToStop : std::exception
    {
        Peer* peer = nullptr;
        std::atomic<bool>* asked = nullptr;
        const char* what() const noexcept override
        {
            if (peer->failed() && !asked->exchange(true))
            {
                peer->request_stop("someone saw the failure");
            }
            return "model failed";
        }
    };
    InProcessRegistry registry;
    vehicle_sil::unit::StateLog log(registry.uri, "Driven");
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Driven"};
    SimulationController controller(control);
    PeerOptions o;
    o.participant = "Driven";
    o.registry_uri = registry.uri;
    o.lifecycle = LifecycleMode::Coordinated;
    o.virtual_time = std::nullopt;
    Peer peer(o);
    static_cast<void>(peer.j1939("J1939_CAN").add_node({0x30}));
    std::atomic<int> steps{0};
    std::atomic<bool> asked{false};
    peer.on_step([&](SimTime) {
        if (++steps == 5)
        {
            AsksToStop e;
            e.peer = &peer;
            e.asked = &asked;
            throw e;
        }
    });
    start_together(controller, {&peer}, scaled_timeout(30s));
    CHECK(vehicle_sil::unit::eventually([&] { return log.reached(orch::ParticipantState::Shutdown); }, 20s));
    CHECK(asked.load());
    if (log.after_running() != orch::ParticipantState::Error)
    {
        std::fprintf(stderr, "  states of Driven: %s\n", log.text().c_str());
    }
    CHECK(log.after_running() == orch::ParticipantState::Error);
    CHECK(peer.failed());
    peer.stop("the end of the test");
    controller.abort();
}

TEST_CASE(peer_starts_its_controllers_also_when_the_application_sets_a_communication_ready_handler)
{
    // runtime() is public, and SIL Kit keeps one CommunicationReady handler: one that the
    // application sets must not take the place of the peer's own (CAN start(), LIN init()).
    // Without them, the first step fails ("a step ran before start()").
    InProcessRegistry registry;
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Body"};
    control.stop_at = 500ms; // past the address claim
    SimulationController controller(control);
    std::vector<lin::LinScheduleResult> results;
    std::atomic<int> applicationCalls{0};

    Peer body(coordinated("Body", registry.uri, 5ms));
    auto& ecu = body.j1939("J1939_CAN").add_node(
        {0x21, j1939::Name{}.set_identity_number(0x2346).set_manufacturer_code(0x7F0)});
    auto& master =
        body.lin_master("BODY_LIN", {{kCommandId, 2, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Master}});
    master.on_result([&](const lin::LinScheduleResult& r) { results.push_back(r); });
    body.on_step([&](SimTime) {
        const std::uint8_t data[2]{1, 2};
        master.set_frame_data(kCommandId, data);
    });
    auto& ethernet = body.ethernet("BACKBONE");
    body.every(100ms, [&](SimTime) {
        std::array<std::uint8_t, 60> frame{};
        frame.fill(0xFF);
        static_cast<void>(ethernet.send(frame));
    });
    body.runtime().set_communication_ready_handler([&] { ++applicationCalls; });

    start_together(controller, {&body});
    const auto state = body.wait(scaled_timeout(60s));
    CHECK(state.has_value() && *state == orch::ParticipantState::Shutdown);
    CHECK(!body.failed());
    CHECK_EQ(applicationCalls.load(), 1);
    CHECK(ecu.address_state() == j1939::AddressState::Claimed); // the CAN controller was started
    const bool sent = std::any_of(results.begin(), results.end(),
                                  [](const auto& r) { return r.status == lin::LinResultStatus::Ok; });
    CHECK(sent); // the LIN controller was initialised
    // The Ethernet controller was activated: SIL Kit transmitted every frame (an inactive
    // controller fails them).
    CHECK(ethernet.statistics().frames_sent >= 4u);
    CHECK_EQ(ethernet.statistics().transmit_failed, std::uint64_t{0});
    CHECK(ethernet.statistics().transmit_completed >= 4u);
}

TEST_CASE(peer_reports_a_lin_controller_that_cannot_be_initialised_and_names_the_network)
{
    // SIL Kit refuses a second Init(): the application's own init() here makes the peer's fail.
    // The exception does not leave SIL Kit's handler: the participant fails with the network's name.
    InProcessRegistry registry;
    vehicle_sil::unit::StateLog log(registry.uri, "Body");
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Body"};
    control.stop_at = 200ms;
    control.shutdown_timeout = 2s;
    SimulationController controller(control);
    auto options = coordinated("Body", registry.uri, 5ms);
    Peer body(options);
    auto& master =
        body.lin_master("BODY_LIN", {{kCommandId, 2, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Master}});
    master.init();
    start_and_wait_for_the_error(controller, body, log);
    const std::string reason = log.reason_of(orch::ParticipantState::Error);
    if (reason.find("vehicle_sil::Peer: initialising the LIN controller of the network \"BODY_LIN\" failed: ") ==
        std::string::npos)
    {
        throw vehicle_sil::unit::Failure("the reason of the Error does not name the network: " + reason);
    }
    body.stop("test done");
}

TEST_CASE(peer_start_together_reports_a_failed_start)
{
    InProcessRegistry registry;
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Member"};
    control.stop_at = 1s;
    SimulationController controller(control);
    PeerOptions alone;
    alone.participant = "StartedBefore";
    alone.registry_uri = registry.uri;
    alone.virtual_time = std::nullopt; // not in the time synchronisation of the others
    Peer started(alone);
    started.start(); // a second start() throws std::logic_error
    Peer member(coordinated("Member", registry.uri, 10ms));
    CHECK(throws<std::logic_error>([&] { start_together(controller, {&member, &started}); }));
    CHECK(member.wait(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    started.stop();
}

namespace {

/// What the cab of examples/j1939/ecu_pair shows, at each change before 1 s.
struct DashboardTrace
{
    std::vector<std::string> lines;
    void record(SimTime now, const ecu_pair::Dashboard& dash)
    {
        const std::string line = std::to_string(dash.engine_rpm) + (dash.engine_silent ? " silent " : " ") +
                                 std::to_string(dash.engine_software.size());
        if (now < at(1000ms) && (lines.empty() || lines.back().substr(lines.back().find(' ') + 1) != line))
        {
            lines.push_back(std::to_string(ms(now)) + " " + line);
        }
    }
};

std::vector<std::string> ecu_pair_on_local_bus()
{
    ecu_pair::EngineModel engine;
    ecu_pair::Dashboard dash;
    DashboardTrace trace;
    vehicle_sil::LocalBench bus;
    ecu_pair::install_engine(bus.add_ecu("engine", 10ms), engine);
    ecu_pair::install_cab(bus.add_ecu("cab", 5ms), dash);
    bus.on_step("cab", [&](SimTime now) { trace.record(now, dash); });
    bus.run_until(at(1000ms));
    return trace.lines;
}

std::vector<std::string> ecu_pair_on_silkit()
{
    ecu_pair::EngineModel engine; // what the steps use: declared before the peers
    ecu_pair::Dashboard dash;
    DashboardTrace trace;
    InProcessRegistry registry;
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Engine", "Cab"};
    control.stop_at = 1100ms;
    SimulationController controller(control);
    Peer enginePeer(coordinated("Engine", registry.uri, 10ms));
    ecu_pair::install_engine(enginePeer, engine); // a Peer is an Ecu
    Peer cabPeer(coordinated("Cab", registry.uri, 5ms));
    ecu_pair::install_cab(cabPeer, dash);
    cabPeer.on_step([&](SimTime now) { trace.record(now, dash); });
    start_together(controller, {&enginePeer, &cabPeer});
    CHECK(enginePeer.wait(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK(cabPeer.wait(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK(!enginePeer.failed() && !cabPeer.failed());
    return trace.lines;
}

} // namespace

// P3: the ECU application's install functions on two SIL Kit participants, unchanged, give what
// they give on the local virtual bus.
TEST_CASE(peer_runs_the_ecu_application_as_on_the_local_bus)
{
    const auto local = ecu_pair_on_local_bus();
    const auto silkit = ecu_pair_on_silkit();
    CHECK(local.size() > 10u);
    // The engine's speed reached the cab's request, and the software id (14 bytes) arrived.
    CHECK(!local.empty() && local.back().substr(local.back().find(' ') + 1) == "1500 14");
    CHECK(silkit == local);
}

namespace {

/// Writes its name into `log` when destroyed.
struct Probe
{
    std::vector<std::string>& log;
    std::string name;
    Probe(std::vector<std::string>& l, std::string n) : log(l), name(std::move(n)) {}
    Probe(const Probe&) = delete;
    Probe& operator=(const Probe&) = delete;
    ~Probe() { log.push_back(name); }
};

/// An application written against Ecu& only: a counter it owns, sent every 20 ms.
struct Counter
{
    std::uint8_t value = 0;
    std::vector<std::int64_t> sent;
    explicit Counter(vehicle_sil::Ecu& ecu)
    {
        auto& node = ecu.j1939("CAN").add_node({.address = 0x10});
        ecu.every(20ms, [this, &node](SimTime now) {
            const std::uint8_t data[8]{value++, 0, 0, 0, 0, 0, 0, 0};
            static_cast<void>(node.send(kPgnEngineSpeed, data));
            sent.push_back(ms(now));
        });
    }
};

} // namespace

// Peer is an Ecu: an application written against Ecu& runs on it; what it emplace()s goes after
// everything else of the peer, the object emplaced last first; detail::set_virtual_time_end()
// ends its steps; emplace() after start() makes no object.
TEST_CASE(peer_is_an_ecu_and_destroys_what_it_emplaced_last)
{
    InProcessRegistry registry;
    std::vector<std::string> log;
    const Counter* counter = nullptr;
    {
        PeerOptions o;
        o.participant = "Alone";
        o.registry_uri = registry.uri;
        o.virtual_time = VirtualTimeOptions{10ms, std::nullopt, at(200ms)};
        Peer peer(o);
        vehicle_sil::Ecu& ecu = peer;
        ecu.emplace<Probe>(log, "model");
        counter = &ecu.emplace<Counter>(ecu);
        auto handler = std::make_shared<Probe>(log, "handler");
        peer.network("CAN").node(0).on_message(kPgnEngineSpeed, [handler](const j1939::Message&) {});
        handler.reset();
        ecu.emplace<Probe>(log, "app");
        CHECK(throws<std::invalid_argument>([&] { vehicle_sil::detail::set_virtual_time_end(peer, SimTime{}); }));
        vehicle_sil::detail::set_virtual_time_end(peer, at(95ms));  // earlier than virtual_time.end: it applies
        vehicle_sil::detail::set_virtual_time_end(peer, at(150ms)); // later: the earlier one stays
        CHECK(peer.run(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
        CHECK((counter->sent == std::vector<std::int64_t>{0, 20, 40, 60, 80}));
        CHECK(throws<std::logic_error>([&] { ecu.emplace<Probe>(log, "late"); }));
        CHECK(throws<std::logic_error>([&] { vehicle_sil::detail::set_virtual_time_end(peer, at(50ms)); }));
        CHECK(log.empty()); // no "late" was made
    }
    CHECK((log == std::vector<std::string>{"handler", "app", "model"}));

    // detail::set_virtual_time_end() needs virtual time.
    PeerOptions realTime;
    realTime.participant = "RealTime";
    realTime.registry_uri = registry.uri;
    realTime.virtual_time.reset();
    Peer peer(realTime);
    CHECK(throws<std::logic_error>([&] { vehicle_sil::detail::set_virtual_time_end(peer, at(50ms)); }));
}

// The SIL Kit CAN controllers of one peer have different names: a raw channel's "<network>.raw"
// and a J1939 network's (its name, or J1939ChannelOptions::controller_name) are checked against
// each other before SIL Kit is asked. Empty network names are refused through Ecu& too.
TEST_CASE(peer_refuses_a_controller_name_it_uses)
{
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Names";
    o.registry_uri = registry.uri;
    o.virtual_time = VirtualTimeOptions{10ms, std::nullopt, at(30ms)};
    Peer peer(o);
    vehicle_sil::Ecu& ecu = peer;
    ecu.can("A");                                                         // controller "A.raw"
    CHECK(throws_with<std::invalid_argument>([&] { peer.j1939("A.raw"); }, // its name
                                             "a CAN controller of this peer is named \"A.raw\""));
    vehicle_sil::J1939ChannelOptions named;
    named.controller_name = "A.raw";
    CHECK(throws<std::invalid_argument>([&] { peer.j1939("B", named); })); // its controller_name
    CHECK(throws<std::out_of_range>([&] { static_cast<void>(peer.network("A.raw")); }));
    CHECK(throws<std::out_of_range>([&] { static_cast<void>(peer.network("B")); }));
    named.controller_name = "C.raw";
    peer.j1939("B", named);
    CHECK(throws_with<std::invalid_argument>([&] { ecu.can("C"); }, // "C.raw" is B's
                                             "a CAN controller of this peer is named \"C.raw\""));
    CHECK(throws<std::invalid_argument>([&] { peer.j1939("C.raw"); }));
    named.controller_name = "B2";
    peer.j1939("D", named);
    CHECK(throws<std::invalid_argument>([&] { peer.j1939("B2"); })); // between J1939 networks too
    ecu.j1939("A");  // the controller "A" beside "A.raw": allowed
    ecu.can("D");    // "D.raw"
    CHECK(throws<std::invalid_argument>([&] { ecu.j1939(""); }));
    CHECK(throws<std::invalid_argument>([&] { ecu.can(""); }));
    // An Ethernet controller is named like its network.
    static_cast<void>(ecu.ethernet("E"));
    CHECK(throws_with<std::invalid_argument>([&] { static_cast<void>(ecu.ethernet("B2")); }, // D's controller
                                             "ethernet(\"B2\"): a CAN controller of this peer is named \"B2\" (the "
                                             "Ethernet controller is named like its network); rename that controller "
                                             "(J1939ChannelOptions::controller_name) or the Ethernet network"));
    named.controller_name = "E";
    CHECK(throws_with<std::invalid_argument>([&] { peer.j1939("F", named); },
                                             "the Ethernet controller of the Ethernet network \"E\" has the name \"E\"; "
                                             "give the CAN controller another name"));
    static_cast<void>(ecu.ethernet("G.raw"));
    CHECK(throws_with<std::invalid_argument>([&] { ecu.can("G"); },
                                             "can(\"G\"): the Ethernet network \"G.raw\" has a controller named "
                                             "\"G.raw\", the name of this raw channel's controller; rename one of the "
                                             "networks"));
    CHECK((peer.network_names() == std::vector<std::string>{"B", "D", "A"}));
    CHECK(peer.run(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK(!peer.failed());
}

// raw_channel(name) finds a raw channel (Ecu::can(name)) by the network's name, like network()
// finds a J1939 network; std::out_of_range for an unknown name, also a J1939 network's.
TEST_CASE(peer_finds_a_raw_channel_by_name)
{
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Raw";
    o.registry_uri = registry.uri;
    o.virtual_time = VirtualTimeOptions{10ms, std::nullopt, at(30ms)};
    Peer peer(o);
    vehicle_sil::Ecu& ecu = peer;
    auto& rawA = ecu.can("A");
    auto& rawB = ecu.can("B");
    ecu.j1939("J");
    CHECK(&peer.raw_channel("A") == &rawA);
    CHECK(&peer.raw_channel("B") == &rawB);
    CHECK(throws_with<std::out_of_range>([&] { static_cast<void>(peer.raw_channel("C")); },
                                         "the participant \"Raw\" has no raw CAN channel named \"C\". Its raw CAN channels: \"A\", \"B\""));
    CHECK(throws_with<std::out_of_range>([&] { static_cast<void>(peer.raw_channel("J")); },
                                         "(\"J\" is a J1939 network of it: network(name))"));
    CHECK(throws_with<std::out_of_range>([&] { static_cast<void>(peer.network("A")); },
                                         "has no network named \"A\". Its networks: \"J\" (\"A\" is a raw CAN channel"));
    CHECK(peer.run(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK(!peer.failed());
}

TEST_CASE(peer_passes_on_how_long_it_waits_for_a_name_in_use)
{
    // PeerOptions::name_in_use_wait reaches the runtime: the name stays in use, the second peer
    // gives up after that long and says so.
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Taken";
    o.registry_uri = registry.uri;
    Peer first(o);
    o.name_in_use_wait = 60ms;
    CHECK(throws_with<SilKit::ProtocolError>([&] { Peer second(o); }, "refused the name \"Taken\", name retry budget 60 ms"));
}

TEST_CASE(peer_refuses_network_names_that_cannot_be_applied)
{
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Renamed";
    o.registry_uri = registry.uri;
    const auto with = [&](std::map<std::string, std::string> names, std::string configuration = "{}") {
        PeerOptions made = o;
        made.network_names = std::move(names);
        made.participant_configuration = std::move(configuration);
        return made;
    };
    // The options themselves: before the participant is made.
    CHECK(throws_with<std::invalid_argument>([&] { Peer peer(with({{"", "CAN"}})); },
                                             "vehicle_sil::Peer \"Renamed\": network_names has an entry with an empty name "
                                             "(\"\" -> \"CAN\"): give the network's name in the simulation and the name "
                                             "this ECU's code gives it"));
    CHECK(throws_with<std::invalid_argument>([&] { Peer peer(with({{"VehicleCAN", ""}})); }, "an entry with an empty name"));
    CHECK(throws_with<std::invalid_argument>(
        [&] { Peer peer(with({{"VehicleCAN", "CAN"}, {"BodyCAN", "CAN"}})); },
        "vehicle_sil::Peer \"Renamed\": network_names gives the network \"CAN\" of this ECU's code two names in the "
        "simulation, \"BodyCAN\" and \"VehicleCAN\", but a network of an ECU is on one bus: keep one of the two entries"));
    // A configuration that puts a controller on a network would win over the other name.
    const std::string configured = R"({"CanControllers":[{"Name":"CAN","Network":"PowertrainCAN"}]})";
    CHECK(throws_with<std::invalid_argument>(
        [&] { Peer peer(with({{"VehicleCAN", "CAN"}}, configured)); },
        "vehicle_sil::Peer \"Renamed\": network_names renames networks, and the SIL Kit participant configuration puts a "
        "controller on a network itself (CanControllers[0] (Name \"CAN\"): Network \"PowertrainCAN\"): SIL Kit would use "
        "the configuration's network, whatever network_names says. Remove Network from the controllers of the "
        "configuration, or leave network_names out and name the networks there"));
    CHECK(throws_with<std::invalid_argument>(
        [&] { Peer peer(with({{"BodyLIN", "LIN"}}, R"({"LinControllers":[{"Name":"L","Network":"X"}]})")); },
        "(LinControllers[0] (Name \"L\"): Network \"X\")"));
    CHECK(throws_with<std::invalid_argument>(
        [&] { Peer peer(with({{"Backbone", "ETH"}}, R"({"EthernetControllers":[{"Name":"E","Network":"X"}]})")); },
        "(EthernetControllers[0] (Name \"E\"): Network \"X\")"));
    {
        // Without an entry that changes a name, and with a controller that has no Network: as before.
        Peer same(with({{"CAN", "CAN"}}, configured));
        same.j1939("CAN");
    }
    {
        Peer unnamed(with({{"VehicleCAN", "CAN"}}, R"({"CanControllers":[{"Name":"CAN"}]})"));
        unnamed.j1939("CAN");
    }
    {
        // A network on a port of the caller's is on no SIL Kit network: nothing to rename.
        Peer peer(with({{"VehicleCAN", "XL1"}, {"BodyCAN", "CAN"}}));
        CHECK(throws_with<std::invalid_argument>(
            [&] { peer.j1939("XL1", std::make_unique<FakeRealTimePort>()); },
            "vehicle_sil::Peer \"Renamed\": j1939(\"XL1\") on a port of the caller's: network_names says that \"XL1\" is "
            "\"VehicleCAN\" in the simulation, but a network on a port that the caller made is on no SIL Kit network that "
            "could have another name. Remove the entry \"VehicleCAN\" -> \"XL1\" from network_names (--map-network "
            "VehicleCAN=XL1)"));
        // ... and it counts as a network of the ECU with its own name.
        peer.j1939("CAN");
        CHECK(throws_with<std::invalid_argument>([&] { peer.j1939("BodyCAN", std::make_unique<FakeRealTimePort>()); },
                                                 "so two networks of the ECU would be one bus"));
    }
}

TEST_CASE(peer_names_both_names_of_a_renamed_network_when_its_controller_fails)
{
    // As peer_reports_a_lin_controller_that_cannot_be_initialised_and_names_the_network, with
    // another name in the simulation: whoever reads the failure knows one of the two.
    InProcessRegistry registry;
    vehicle_sil::unit::StateLog log(registry.uri, "Body");
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Body"};
    control.stop_at = 200ms;
    control.shutdown_timeout = 2s;
    SimulationController controller(control);
    auto options = coordinated("Body", registry.uri, 5ms);
    options.network_names = {{"BodyLIN", "BODY_LIN"}};
    Peer body(options);
    auto& master =
        body.lin_master("BODY_LIN", {{kCommandId, 2, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Master}});
    master.init();
    start_and_wait_for_the_error(controller, body, log);
    const std::string reason = log.reason_of(orch::ParticipantState::Error);
    if (reason.find("vehicle_sil::Peer: initialising the LIN controller of the network \"BODY_LIN\" (\"BodyLIN\" in the "
                    "simulation) failed: ") == std::string::npos)
    {
        throw vehicle_sil::unit::Failure("the reason of the Error does not name both names: " + reason);
    }
    body.stop("test done");
}

// --- PeerOptions::j1939_nodes

namespace {

vehicle_sil::ecu_executable::J1939NodeOverride node_entry(std::string network, std::optional<j1939::Address> from,
                                                          std::optional<j1939::Address> address,
                                                          std::optional<std::uint32_t> identity_number = std::nullopt)
{
    vehicle_sil::ecu_executable::J1939NodeOverride out;
    out.network = std::move(network);
    out.node.from = from;
    out.node.address = address;
    out.node.identity_number = identity_number;
    return out;
}

/// A NAME that is not arbitrary address capable, with manufacturer code 0x7F0.
j1939::Name engine_name() { return j1939::Name{}.set_identity_number(0x1234).set_manufacturer_code(0x7F0).set_function(0x82); }

/// what() of the std::invalid_argument that `f` throws; "(nothing thrown)" without one.
template <typename F>
std::string refusal(F&& f)
{
    try
    {
        f();
    }
    catch (const std::invalid_argument& e)
    {
        return e.what();
    }
    return "(nothing thrown)";
}

void same_text(const std::string& actual, const std::string& expected)
{
    if (actual != expected)
    {
        throw vehicle_sil::unit::Failure("texts differ\n  actual:   " + actual + "\n  expected: " + expected);
    }
}

} // namespace

TEST_CASE(peer_gives_its_j1939_nodes_the_values_of_its_options_until_the_start)
{
    InProcessRegistry registry;
    vehicle_sil::step::ManualRealTimeClock clock;
    PeerOptions o;
    o.participant = "Engine2";
    o.registry_uri = registry.uri;
    o.virtual_time = std::nullopt;
    o.real_time_clock = &clock;
    o.max_idle = 5ms;
    // The code says J1939_CAN; an entry names the network as the simulation does.
    o.network_names = {{"VehicleCAN", "J1939_CAN"}};
    o.j1939_nodes = {node_entry("VehicleCAN", 0x00, 0x01, 2), node_entry("XL1", std::nullopt, 0x31),
                     // changes nothing: not looked at, whatever it names
                     node_entry("Nowhere", 0x55, std::nullopt)};
    Peer peer(o);
    j1939::Network& vehicle = peer.j1939("J1939_CAN");
    j1939::Node& engine = vehicle.add_node({0x00, engine_name()});
    j1939::Node& other = vehicle.add_node({0x05});
    CHECK_EQ(engine.address(), 0x01);
    CHECK_EQ(engine.coded_address(), 0x00);
    CHECK(engine.name() == std::optional<j1939::Name>(engine_name().set_identity_number(2)));
    CHECK_EQ(other.address(), 0x05);
    // A network on a port of the caller's takes them as well.
    j1939::Node& tool = peer.j1939("XL1", std::make_unique<FakeRealTimePort>()).add_node({0x30});
    CHECK_EQ(tool.address(), 0x31);
    CHECK(peer.unused_j1939_nodes().empty());
    // What the ECU says about itself now: the values it runs with.
    const auto description = peer.describe();
    CHECK_EQ(description.networks.at(0).nodes.at(0).address, 0x01);
    CHECK(description.networks.at(0).nodes.at(0).name == engine.name());
    CHECK_EQ(description.networks.at(1).nodes.at(0).address, 0x31);

    // The caller's own node_overrides are refused, by each way to a network.
    j1939::NetworkOptions own;
    own.node_overrides.push_back(node_entry("", 0x00, 0x02).node);
    const std::string refused =
        " was given NetworkOptions::node_overrides, which is for a j1939::Network that a program makes itself: an ECU "
        "sets the values of its nodes in add_node(), and a simulation changes them with j1939_nodes "
        "(PeerOptions::j1939_nodes, --j1939-node)";
    same_text(refusal([&] { static_cast<vehicle_sil::Ecu&>(peer).j1939("Body", own); }), "vehicle_sil::Ecu: j1939(\"Body\")" + refused);
    vehicle_sil::J1939ChannelOptions channel;
    channel.network = own;
    same_text(refusal([&] { peer.j1939("Body", channel); }), "vehicle_sil::Ecu: j1939(\"Body\")" + refused);
    same_text(refusal([&] { peer.j1939("XL2", std::make_unique<FakeRealTimePort>(), own); }),
              "vehicle_sil::Ecu: j1939(\"XL2\")" + refused);
    CHECK((peer.network_names() == std::vector<std::string>{"J1939_CAN", "XL1"}));

    // From the start on, a node that is added keeps the values in its code: the entry for 0x00 is
    // not applied again, and it does not refuse a second node at 0x00 either.
    std::atomic<int> lateAddress{-1};
    std::atomic<int> lateCoded{-1};
    peer.on_step([&](SimTime) {
        if (lateAddress.load() < 0)
        {
            j1939::Node& late = vehicle.add_node({0x00, engine_name().set_identity_number(9)});
            lateCoded = late.coded_address();
            lateAddress = late.address();
        }
    });
    peer.start();
    CHECK(vehicle_sil::unit::eventually([&] { return lateAddress.load() >= 0; }, 20s));
    peer.stop();
    CHECK(!peer.failed());
    CHECK_EQ(lateAddress.load(), 0x00);
    CHECK_EQ(lateCoded.load(), 0x00);
    CHECK_EQ(engine.address(), 0x01);
}

TEST_CASE(peer_refuses_to_start_with_j1939_nodes_that_no_node_took)
{
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Engine2";
    o.registry_uri = registry.uri;
    o.network_names = {{"VehicleCAN", "J1939_CAN"}};
    o.j1939_nodes = {node_entry("J1939_CAN", 0x00, 0x01), // the code's name: no network of the simulation
                     node_entry("VehicleCAN", 0x10, 0x11),
                     node_entry("VehicleCAN", 0x00, std::nullopt, 2),
                     node_entry("BodyCAN", std::nullopt, 0x05)};
    Peer peer(o);
    j1939::Network& vehicle = peer.j1939("J1939_CAN");
    vehicle.add_node({0x00, engine_name()});
    vehicle.add_node({0x21});
    peer.j1939("BodyCAN"); // no node
    const auto unused = peer.unused_j1939_nodes();
    using Reason = vehicle_sil::UnusedJ1939Node::Reason;
    CHECK_EQ(unused.size(), 3u);
    CHECK(unused.at(0).entry == o.j1939_nodes[0]);
    CHECK(unused.at(0).reason == Reason::NoNetwork);
    CHECK(unused.at(0).coded_addresses.empty());
    CHECK_EQ(unused.at(0).networks.size(), 2u);
    CHECK(unused.at(0).networks.at(0).simulation == "VehicleCAN");
    CHECK(unused.at(0).networks.at(0).code == "J1939_CAN");
    CHECK(unused.at(0).networks.at(1).simulation == "BodyCAN");
    CHECK(unused.at(0).networks.at(1).code == "BodyCAN");
    CHECK(unused.at(1).entry == o.j1939_nodes[1]);
    CHECK(unused.at(1).reason == Reason::NoNodeAtFrom);
    CHECK((unused.at(1).coded_addresses == std::vector<j1939::Address>{0x00, 0x21}));
    CHECK(unused.at(2).entry == o.j1939_nodes[3]);
    CHECK(unused.at(2).reason == Reason::NoNodes);
    CHECK(unused.at(2).coded_addresses.empty());
    same_text(refusal([&] { peer.start(); }),
              "vehicle_sil::Peer \"Engine2\": PeerOptions::j1939_nodes has entries that no node took "
              "(J1939_CAN=from:0x00,address:0x01: no J1939 network of that name; its J1939 networks: VehicleCAN (J1939_CAN "
              "in the code), BodyCAN; VehicleCAN=from:0x10,address:0x11: no node at 0x10 in the code there; its nodes "
              "there: 0x00, 0x21; BodyCAN=address:0x05: no node on that network): correct or remove them; nodes added "
              "after start() keep the values in their code");
    // Nothing was started: the ECU can still be set up, and a node can still take its entry.
    CHECK_EQ(peer.j1939("BodyCAN2").add_node({0x10}).address(), 0x10);
    CHECK_EQ(peer.network("BodyCAN").add_node({0x07}).address(), 0x05);
    CHECK_EQ(peer.unused_j1939_nodes().size(), 2u);
}

TEST_CASE(peer_says_that_the_node_of_a_j1939_nodes_entry_came_after_the_first_step)
{
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Engine2";
    o.registry_uri = registry.uri;
    vehicle_sil::step::ManualRealTimeClock clock;
    o.virtual_time = std::nullopt;
    o.real_time_clock = &clock;
    o.j1939_nodes = {node_entry("VehicleCAN", 0x00, 0x01), node_entry("BodyCAN", std::nullopt, 0x05),
                     node_entry("VehicleCAN", 0x10, 0x11)};
    Peer peer(o);
    // On ports of the caller's, which a step before start() may use (SIL Kit ports refuse it).
    j1939::Network& vehicle = peer.j1939("VehicleCAN", std::make_unique<FakeRealTimePort>());
    j1939::Network& body = peer.j1939("BodyCAN", std::make_unique<FakeRealTimePort>());
    // The caller steps the peer itself before start(): the first step ends the time of the
    // entries, and the nodes added after it keep the values in their code.
    peer.host().step(SimTime{});
    CHECK_EQ(vehicle.add_node({0x00, engine_name()}).address(), 0x00);
    CHECK_EQ(body.add_node({0x20, engine_name()}).address(), 0x20);
    const auto unused = peer.unused_j1939_nodes();
    using Reason = vehicle_sil::UnusedJ1939Node::Reason;
    CHECK_EQ(unused.size(), 3u);
    CHECK(unused.at(0).reason == Reason::AddedAfterFirstStep);
    CHECK((unused.at(0).coded_addresses == std::vector<j1939::Address>{0x00}));
    CHECK(unused.at(1).reason == Reason::AddedAfterFirstStep);
    CHECK((unused.at(1).coded_addresses == std::vector<j1939::Address>{0x20}));
    CHECK(unused.at(2).reason == Reason::NoNodeAtFrom);
    CHECK((unused.at(2).coded_addresses == std::vector<j1939::Address>{0x00}));
    same_text(refusal([&] { peer.start(); }),
              "vehicle_sil::Peer \"Engine2\": PeerOptions::j1939_nodes has entries that no node took "
              "(VehicleCAN=from:0x00,address:0x01: the node at 0x00 in the code there was added after the network's "
              "first step, so it keeps the values in its code (add it before that step); BodyCAN=address:0x05: the "
              "node there (0x20 in the code) was added after the network's first step, so it keeps the values in its "
              "code (add it before that step); VehicleCAN=from:0x10,address:0x11: no node at 0x10 in the code there; "
              "its nodes there: 0x00): correct or remove them; nodes added after start() keep the values in their code");
}

TEST_CASE(peer_start_together_refuses_j1939_nodes_that_no_node_took_before_it_starts_a_peer)
{
    // Started first, Engine1 and the controller would wait for Engine2 until their timeout, and the
    // controller's timeout would hide why Engine2 did not start.
    InProcessRegistry registry;
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"Engine1", "Engine2"};
    control.stop_at = 1s;
    SimulationController controller(control);
    Peer engine1(coordinated("Engine1", registry.uri, 10ms));
    PeerOptions o = coordinated("Engine2", registry.uri, 10ms);
    o.j1939_nodes = {node_entry("VehicleCAN", 0x10, 0x01)};
    Peer engine2(o);
    engine1.j1939("VehicleCAN").add_node({0x00, engine_name()});
    engine2.j1939("VehicleCAN").add_node({0x00, engine_name()});
    same_text(refusal([&] { start_together(controller, {&engine1, &engine2}, scaled_timeout(5s)); }),
              "vehicle_sil::Peer \"Engine2\": PeerOptions::j1939_nodes has entries that no node took "
              "(VehicleCAN=from:0x10,address:0x01: no node at 0x10 in the code there; its nodes there: 0x00): correct "
              "or remove them; nodes added after start() keep the values in their code");
    // Nothing was started: both can still be set up.
    CHECK_EQ(engine1.j1939("BodyCAN").node_count(), 0u);
    CHECK_EQ(engine2.j1939("BodyCAN").node_count(), 0u);
}

TEST_CASE(peer_refuses_j1939_nodes_that_cannot_stand_and_what_add_node_refuses)
{
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "Engine2";
    o.registry_uri = registry.uri;
    const auto with = [&](std::vector<vehicle_sil::ecu_executable::J1939NodeOverride> entries) {
        PeerOptions made = o;
        made.j1939_nodes = std::move(entries);
        return made;
    };
    const std::string who = "vehicle_sil::Peer \"Engine2\": ";
    same_text(refusal([&] { Peer peer(with({node_entry("", std::nullopt, 0x01)})); }),
              who + "j1939_nodes has an entry with an empty network name (address:0x01): it needs the simulation's name of "
                    "a J1939 network of this ECU");
    same_text(refusal([&] { Peer peer(with({node_entry("VehicleCAN", 0x00, std::nullopt, 2097152)})); }),
              who + "j1939_nodes has an entry for the network \"VehicleCAN\" with identity_number 2097152, which is out of "
                    "its range 0..2097151");
    same_text(refusal([&] { Peer peer(with({node_entry("VehicleCAN", 0x00, 0x01), node_entry("VehicleCAN", 0x00, std::nullopt, 2)})); }),
              who + "j1939_nodes, written as arguments of an ECU executable: --j1939-node VehicleCAN=from:0x00,address:0x01 "
                    "and --j1939-node VehicleCAN=from:0x00,identity_number:2 change the same node (at 0x00 in the ECU's "
                    "code): give its settings in one --j1939-node");
    CHECK(throws_with<std::invalid_argument>(
        [&] { Peer peer(with({node_entry("VehicleCAN", std::nullopt, 0x01), node_entry("VehicleCAN", 0x21, 0x22)})); },
        "give every --j1939-node of a network a from"));
    // The same from on two networks is fine; what the network refuses comes from add_node().
    Peer peer(with({node_entry("VehicleCAN", 0x00, std::nullopt, 2), node_entry("BodyCAN", 0x00, 254)}));
    CHECK(throws_with<std::invalid_argument>([&] { peer.j1939("VehicleCAN").add_node({0x00}); },
                                             "the node override from:0x00,identity_number:2 sets a NAME field, but the node "
                                             "at 0x00 in the code has no NAME"));
    CHECK(throws_with<std::invalid_argument>([&] { peer.j1939("BodyCAN").add_node({0x00, engine_name()}); },
                                             "is not arbitrary address capable: give an address of 0..253"));
}

TEST_CASE(peer_stop_closes_lin_ports_cleanly_while_traffic_runs)
{
    InProcessRegistry registry;
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"LinStopMaster", "LinStopSlave"};
    control.stop_at = 30s;
    SimulationController controller(control);

    constexpr lin::LinId kRespId = 0x15;
    std::atomic<std::size_t> masterOk{0};
    std::atomic<std::size_t> slaveHeaders{0};

    Peer masterPeer(coordinated("LinStopMaster", registry.uri, 5ms));
    auto& master = masterPeer.lin_master(
        "STOP_LIN", {{kRespId, 2, lin::LinChecksumModel::Enhanced, 10ms, lin::LinPublisher::Slave}});
    master.on_result([&](const lin::LinScheduleResult& r) {
        if (r.id == kRespId && r.status == lin::LinResultStatus::Ok)
        {
            masterOk.fetch_add(1, std::memory_order_relaxed);
        }
    });

    Peer slavePeer(coordinated("LinStopSlave", registry.uri, 5ms));
    auto& slave = slavePeer.lin_slave("STOP_LIN");
    slavePeer.on_step([&](SimTime now) {
        const std::uint8_t data[2]{0x12, 0x34};
        slave.set_response(now, kRespId, data);
        slaveHeaders.store(slave.statistics().responses_sent, std::memory_order_relaxed);
    });

    start_together(controller, {&masterPeer, &slavePeer});
    CHECK(vehicle_sil::unit::eventually([&] { return masterOk.load(std::memory_order_relaxed) >= 2u; }, 30s));

    // Stopping peers mid-run closes their LIN ports before destruction; repeated stop() is safe.
    controller.stop("test stop");
    masterPeer.stop("test stop");
    slavePeer.stop("test stop");
    masterPeer.stop("second stop");
    slavePeer.stop("second stop");
    CHECK(!masterPeer.failed());
    CHECK(!slavePeer.failed());
    CHECK(slaveHeaders.load(std::memory_order_relaxed) >= 2u);
}

TEST_CASE(peer_validates_raw_can_and_ethernet_capacities_before_creating_controllers)
{
    namespace eth = vehicle_sil::eth;
    InProcessRegistry registry;
    PeerOptions o;
    o.participant = "CapacityPeer";
    o.registry_uri = registry.uri;
    o.virtual_time = VirtualTimeOptions{10ms, std::nullopt, at(30ms)};
    Peer peer(o);
    vehicle_sil::Ecu& ecu = peer;

    // Invalid RawChannelOptions: port_transmit_queue_capacity > port_event_capacity.
    CHECK(throws<std::invalid_argument>([&] {
        static_cast<void>(ecu.can("CAN_CAP", can::RawChannelOptions{.port_event_capacity = 4,
                                                                    .port_transmit_queue_capacity = 8}));
    }));
    // Invalid SilKitCanPortOptions: port_transmit_queue_capacity > kMaxCorrelatedInFlight (passes RawChannel::validate,
    // must be caught by SilKitCanPort::validate BEFORE CreateCanController).
    CHECK(throws<std::invalid_argument>([&] {
        static_cast<void>(ecu.can(
            "CAN_CAP", can::RawChannelOptions{.port_transmit_queue_capacity = can::SilKitCanPort::kMaxCorrelatedInFlight + 1}));
    }));
    // Invalid send_capacity == 0.
    CHECK(throws<std::invalid_argument>([&] {
        static_cast<void>(ecu.can("CAN_CAP", can::RawChannelOptions{.send_capacity = 0}));
    }));
    // No orphaned CAN controller was created: adding "CAN_CAP" with valid options now succeeds!
    auto& raw = ecu.can("CAN_CAP", can::RawChannelOptions{.send_capacity = 6, .port_transmit_queue_capacity = 2});
    CHECK(raw.transmit_capabilities() == can::TransmitCapabilities::Correlated);

    // Invalid eth::ChannelOptions: port_transmit_queue_capacity > port_event_capacity.
    CHECK(throws<std::invalid_argument>([&] {
        static_cast<void>(ecu.ethernet("ETH_CAP", eth::ChannelOptions{.port_event_capacity = 4,
                                                                      .port_transmit_queue_capacity = 8}));
    }));
    // Invalid SilKitEthPortOptions: port_event_capacity > uint32_t max (caught by SilKitEthPort::validate before controller).
    if constexpr (sizeof(std::size_t) > sizeof(std::uint32_t))
    {
        CHECK(throws<std::invalid_argument>([&] {
            static_cast<void>(
                ecu.ethernet("ETH_CAP", eth::ChannelOptions{.port_event_capacity =
                                                                static_cast<std::size_t>(std::numeric_limits<std::uint32_t>::max()) + 1}));
        }));
    }
    // No orphaned Ethernet controller was created: adding "ETH_CAP" with valid options now succeeds!
    auto& ethernet = ecu.ethernet("ETH_CAP", eth::ChannelOptions{.send_capacity = 6, .port_transmit_queue_capacity = 2});
    CHECK(ethernet.transmit_capabilities() == eth::TransmitCapabilities::Correlated);

    // Verify valid port_transmit_queue_capacity = 2 is enforced at runtime for both CAN and Ethernet,
    // and that stopping with unacknowledged frames leaves outstanding > 0 observable.
    std::vector<can::TransmitEvent> canTx;
    std::vector<eth::TransmitEvent> ethTx;
    raw.on_transmit([&](const can::TransmitEvent& ev) { canTx.push_back(ev); });
    ethernet.on_transmit([&](const eth::TransmitEvent& ev) { ethTx.push_back(ev); });
    peer.on_step([&](SimTime now) {
        std::array<std::uint8_t, 60> ethBytes{};
        ethBytes.fill(0x33);
        const can::Frame frame{0x150, can::IdFormat::Standard, 1, {0x55}};
        if (now == at(0ms))
        {
            for (std::uint64_t tok = 0; tok < 4; ++tok)
            {
                CHECK(raw.send(frame, tok) == can::RawSendStatus::Ok);
                CHECK(ethernet.send(ethBytes, tok) == eth::SendStatus::Ok);
            }
        }
        else if (now == at(20ms))
        {
            // Last step before end=30ms: leave 1 unacknowledged frame on each channel at shutdown.
            CHECK(raw.send(frame, 777) == can::RawSendStatus::Ok);
            CHECK(ethernet.send(ethBytes, 777) == eth::SendStatus::Ok);
        }
    });

    CHECK(peer.run(scaled_timeout(60s)) == orch::ParticipantState::Shutdown);
    CHECK(!peer.failed());
    CHECK_EQ(canTx.size(), 4u);
    CHECK(canTx[0] == (can::TransmitEvent{can::TransmitEvent::Kind::Completed, 0, 0x150, at(0ms), at(0ms)}));
    CHECK(canTx[1] == (can::TransmitEvent{can::TransmitEvent::Kind::Completed, 1, 0x150, at(0ms), at(0ms)}));
    CHECK(canTx[2] == (can::TransmitEvent{can::TransmitEvent::Kind::Failed, 2, 0x150, at(0ms), at(0ms)}));
    CHECK(canTx[3] == (can::TransmitEvent{can::TransmitEvent::Kind::Failed, 3, 0x150, at(0ms), at(0ms)}));
    CHECK_EQ(ethTx.size(), 4u);
    CHECK(ethTx[0] == (eth::TransmitEvent{eth::TransmitEvent::Kind::Completed, 0, at(0ms), at(0ms)}));
    CHECK(ethTx[1] == (eth::TransmitEvent{eth::TransmitEvent::Kind::Completed, 1, at(0ms), at(0ms)}));
    CHECK(ethTx[2] == (eth::TransmitEvent{eth::TransmitEvent::Kind::Failed, 2, at(0ms), at(0ms)}));
    CHECK(ethTx[3] == (eth::TransmitEvent{eth::TransmitEvent::Kind::Failed, 3, at(0ms), at(0ms)}));
    // Outstanding from step 20ms remains observable after stop/shutdown.
    CHECK_EQ(raw.statistics().outstanding, 1u);
    CHECK_EQ(ethernet.statistics().outstanding, 1u);

    // Real-time Peer reports TransmitCapabilities::None on raw CAN.
    PeerOptions rt;
    rt.participant = "RealTimeCap";
    rt.registry_uri = registry.uri;
    rt.virtual_time = std::nullopt;
    Peer rtPeer(rt);
    CHECK(static_cast<vehicle_sil::Ecu&>(rtPeer).can("RT_CAN").transmit_capabilities() == can::TransmitCapabilities::None);
}

TEST_CASE(peer_monitors_raw_can_lin_and_ethernet_counters_deterministically)
{
    namespace eth = vehicle_sil::eth;
    namespace control = vehicle_sil::control;

    const auto find_counter = [](Peer& peer, std::string_view name) -> std::optional<std::int64_t> {
        const auto& schema = peer.agent().schema();
        const auto snap = peer.agent().latest();
        for (std::size_t i = 0; i < schema.size(); ++i)
        {
            if (schema[i].name == name)
            {
                if (i >= snap.values.size())
                {
                    return std::nullopt;
                }
                return std::get<std::int64_t>(snap.values[i]);
            }
        }
        return std::nullopt;
    };

    const auto run_once = [&]() {
        InProcessRegistry registry;
        SimulationControllerOptions cOpts;
        cOpts.registry_uri = registry.uri;
        cOpts.required_participants = {"NodeA", "NodeB"};
        cOpts.stop_at = 130ms;
        SimulationController controller(cOpts);

        PeerOptions aOpts = coordinated("NodeA", registry.uri, 5ms);
        aOpts.network_names = {{"MappedCAN", "RAW_CAN"}, {"MappedLIN", "BODY_LIN"}, {"MappedETH", "ETH_BUS"}};
        PeerOptions bOpts = coordinated("NodeB", registry.uri, 5ms);
        bOpts.network_names = {{"MappedCAN", "RAW_CAN"}, {"MappedLIN", "BODY_LIN"}, {"MappedETH", "ETH_BUS"}};

        Peer a(aOpts);
        Peer b(bOpts);
        // Sample every 5 ms step and cap both peers' active steps strictly before 120 ms so
        // SimulationController's asynchronous stop at 130 ms never races against a peer's final step.
        a.sample_every_step();
        b.sample_every_step();
        vehicle_sil::detail::set_virtual_time_end(a, at(120ms));
        vehicle_sil::detail::set_virtual_time_end(b, at(120ms));

        auto& rawA = static_cast<vehicle_sil::Ecu&>(a).can("RAW_CAN");
        auto& rawB = static_cast<vehicle_sil::Ecu&>(b).can("RAW_CAN");
        static_cast<void>(rawB);

        auto& ethA = static_cast<vehicle_sil::Ecu&>(a).ethernet("ETH_BUS");
        auto& ethB = static_cast<vehicle_sil::Ecu&>(b).ethernet("ETH_BUS");
        static_cast<void>(ethB);

        // LIN schedule: one Master-published slot (0x10) and one Slave-published slot (0x11),
        // slot duration 20 ms > step 5 ms (D < S determinism invariant).
        const std::vector<lin::LinScheduleEntry> schedule{
            {0x10, 2, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Master},
            {0x11, 2, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Slave},
        };
        auto& linMaster = a.lin_master("BODY_LIN", schedule);
        auto& linSlave = b.lin_slave("BODY_LIN", {.subscriptions = {0x10}});

        struct StepSample
        {
            std::int64_t time_ms = -1;
            std::int64_t can_sent = -1;
            std::int64_t can_recv = -1;
            std::int64_t eth_sent = -1;
            std::int64_t eth_recv = -1;
            std::int64_t lin_sent = -1;
            std::int64_t lin_recv = -1;
            bool operator==(const StepSample&) const = default;
        };
        const auto snapshot_of = [&](Peer& peer) {
            return StepSample{
                ms(peer.agent().latest().time),
                find_counter(peer, "can.MappedCAN.frames_sent").value_or(-1),
                find_counter(peer, "can.MappedCAN.frames_received").value_or(-1),
                find_counter(peer, "eth.MappedETH.frames_sent").value_or(-1),
                find_counter(peer, "eth.MappedETH.frames_received").value_or(-1),
                find_counter(peer, "lin.MappedLIN.frames_sent").value_or(-1),
                find_counter(peer, "lin.MappedLIN.frames_received").value_or(-1),
            };
        };

        std::vector<StepSample> traceA;
        std::vector<StepSample> traceB;

        a.on_step([&](SimTime now) {
            if (now > at(0ms))
            {
                traceA.push_back(snapshot_of(a));
            }
            const std::uint8_t mPayload[2]{0x11, 0x22};
            linMaster.set_frame_data(0x10, mPayload);
            if (now == at(10ms) || now == at(30ms))
            {
                const can::Frame frame{0x123, can::IdFormat::Standard, 2, {0xAA, 0xBB}};
                CHECK(rawA.send(frame) == can::RawSendStatus::Ok);
                std::array<std::uint8_t, 60> ethFrame{};
                ethFrame.fill(0x5A);
                CHECK(ethA.send(ethFrame) == eth::SendStatus::Ok);
            }
        });
        b.on_step([&](SimTime now) {
            if (now > at(0ms))
            {
                traceB.push_back(snapshot_of(b));
            }
            const std::uint8_t sPayload[2]{0x33, 0x44};
            linSlave.set_response(now, 0x11, sPayload);
        });

        start_together(controller, {&a, &b});
        const auto stateA = a.wait(scaled_timeout(60s));
        const auto stateB = b.wait(scaled_timeout(60s));
        CHECK(stateA.has_value() && *stateA == orch::ParticipantState::Shutdown);
        CHECK(stateB.has_value() && *stateB == orch::ParticipantState::Shutdown);
        CHECK(!a.failed());
        CHECK(!b.failed());

        traceA.push_back(snapshot_of(a));
        traceB.push_back(snapshot_of(b));

        struct Counts
        {
            std::int64_t a_time_ms = -1;
            std::int64_t b_time_ms = -1;
            std::int64_t can_a_sent = -1;
            std::int64_t can_a_recv = -1;
            std::int64_t can_b_sent = -1;
            std::int64_t can_b_recv = -1;
            std::int64_t eth_a_sent = -1;
            std::int64_t eth_a_recv = -1;
            std::int64_t eth_b_sent = -1;
            std::int64_t eth_b_recv = -1;
            std::int64_t lin_a_sent = -1;
            std::int64_t lin_a_recv = -1;
            std::int64_t lin_b_sent = -1;
            std::int64_t lin_b_recv = -1;
            std::vector<StepSample> trace_a;
            std::vector<StepSample> trace_b;
            bool operator==(const Counts&) const = default;
            std::string str() const
            {
                return "a_t=" + std::to_string(a_time_ms) + " b_t=" + std::to_string(b_time_ms) +
                       " steps=(" + std::to_string(trace_a.size()) + "," + std::to_string(trace_b.size()) + ")" +
                       " can=(" + std::to_string(can_a_sent) + "," + std::to_string(can_a_recv) + "|" +
                       std::to_string(can_b_sent) + "," + std::to_string(can_b_recv) + ")" +
                       " eth=(" + std::to_string(eth_a_sent) + "," + std::to_string(eth_a_recv) + "|" +
                       std::to_string(eth_b_sent) + "," + std::to_string(eth_b_recv) + ")" +
                       " lin=(" + std::to_string(lin_a_sent) + "," + std::to_string(lin_a_recv) + "|" +
                       std::to_string(lin_b_sent) + "," + std::to_string(lin_b_recv) + ")";
            }
        };
        Counts out;
        out.a_time_ms = ms(a.agent().latest().time);
        out.b_time_ms = ms(b.agent().latest().time);
        // Counters are published under the simulation (mapped) network names, never the code names.
        CHECK(!find_counter(a, "can.RAW_CAN.frames_sent").has_value());
        CHECK(!find_counter(a, "lin.BODY_LIN.frames_sent").has_value());
        CHECK(!find_counter(a, "eth.ETH_BUS.frames_sent").has_value());

        out.can_a_sent = find_counter(a, "can.MappedCAN.frames_sent").value_or(-1);
        out.can_a_recv = find_counter(a, "can.MappedCAN.frames_received").value_or(-1);
        out.can_b_sent = find_counter(b, "can.MappedCAN.frames_sent").value_or(-1);
        out.can_b_recv = find_counter(b, "can.MappedCAN.frames_received").value_or(-1);

        out.eth_a_sent = find_counter(a, "eth.MappedETH.frames_sent").value_or(-1);
        out.eth_a_recv = find_counter(a, "eth.MappedETH.frames_received").value_or(-1);
        out.eth_b_sent = find_counter(b, "eth.MappedETH.frames_sent").value_or(-1);
        out.eth_b_recv = find_counter(b, "eth.MappedETH.frames_received").value_or(-1);

        out.lin_a_sent = find_counter(a, "lin.MappedLIN.frames_sent").value_or(-1);
        out.lin_a_recv = find_counter(a, "lin.MappedLIN.frames_received").value_or(-1);
        out.lin_b_sent = find_counter(b, "lin.MappedLIN.frames_sent").value_or(-1);
        out.lin_b_recv = find_counter(b, "lin.MappedLIN.frames_received").value_or(-1);
        out.trace_a = std::move(traceA);
        out.trace_b = std::move(traceB);

        // Once monitored, adding any new bus network is refused by require_unmonitored().
        CHECK(throws<std::logic_error>([&] { static_cast<void>(static_cast<vehicle_sil::Ecu&>(a).can("LATE_CAN")); }));
        CHECK(throws<std::logic_error>([&] { static_cast<void>(a.lin_slave("LATE_LIN")); }));
        CHECK(throws<std::logic_error>([&] { static_cast<void>(static_cast<vehicle_sil::Ecu&>(a).ethernet("LATE_ETH")); }));
        return out;
    };

    const auto run1 = run_once();
    const auto run2 = run_once();
    if (!(run1 == run2))
    {
        throw vehicle_sil::unit::Failure("determinism mismatch:\n  run1: " + run1.str() + "\n  run2: " + run2.str());
    }
    CHECK_EQ(run1.a_time_ms, std::int64_t{115});
    CHECK_EQ(run1.b_time_ms, std::int64_t{115});
    CHECK_EQ(run1.trace_a.size(), std::size_t{24});
    CHECK_EQ(run1.trace_b.size(), std::size_t{24});

    // Raw CAN: A sent 2, B received 2.
    CHECK_EQ(run1.can_a_sent, std::int64_t{2});
    CHECK_EQ(run1.can_a_recv, std::int64_t{0});
    CHECK_EQ(run1.can_b_sent, std::int64_t{0});
    CHECK_EQ(run1.can_b_recv, std::int64_t{2});

    // Ethernet: A sent 2, B received 2.
    CHECK_EQ(run1.eth_a_sent, std::int64_t{2});
    CHECK_EQ(run1.eth_a_recv, std::int64_t{0});
    CHECK_EQ(run1.eth_b_sent, std::int64_t{0});
    CHECK_EQ(run1.eth_b_recv, std::int64_t{2});

    // LIN before 120 ms (last step 115 ms): Master sent 6 headers (0,20,40,60,80,100 ms), received
    // 2 slave responses (slots 20 ms -> completed at 40 ms, 60 ms -> 80 ms; slot 100 ms completes
    // at 120 ms; Master's own 0x10 frames are excluded from frames_received); Slave sent 3
    // responses (committed strictly < now at 25, 65, 105 ms) and received 3 Master frames.
    CHECK_EQ(run1.lin_a_sent, std::int64_t{6});
    CHECK_EQ(run1.lin_a_recv, std::int64_t{2});
    CHECK_EQ(run1.lin_b_sent, std::int64_t{3});
    CHECK_EQ(run1.lin_b_recv, std::int64_t{3});
}

TEST_CASE(peer_virtual_time_every_counts_from_first_step_for_late_join_and_restart)
{
    InProcessRegistry registry;
    SimulationControllerOptions control;
    control.registry_uri = registry.uri;
    control.required_participants = {"PeerA"};
    control.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(control);

    std::vector<std::int64_t> aEvery100;
    std::atomic<std::int64_t> aLastStep{-1};
    Peer peerA(coordinated("PeerA", registry.uri, 10ms));
    peerA.every(100ms, [&](SimTime now) { aEvery100.push_back(ms(now)); });
    peerA.on_step([&](SimTime now) { aLastStep.store(ms(now), std::memory_order_release); });

    struct StopController
    {
        SimulationController& controller;
        Peer& peerA;
        ~StopController()
        {
            controller.stop("test cleanup");
            peerA.stop("test cleanup");
        }
    } cleanup{controller, peerA};

    start_together(controller, {&peerA}, scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(0ms)});
    CHECK(vehicle_sil::unit::eventually([&] { return aLastStep.load(std::memory_order_acquire) >= 0; }, 20s));

    // Advance Peer A to 590 ms and pause; Peer B joins while paused so its first step is 590 ms.
    controller.run_until(at(590ms));
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(590ms)});
    CHECK(vehicle_sil::unit::eventually([&] { return aLastStep.load(std::memory_order_acquire) >= 590; }, 20s));

    std::vector<std::int64_t> bSteps;
    std::vector<std::int64_t> bEvery100;
    std::vector<std::int64_t> bEvery25;
    std::vector<std::int64_t> bEvery5;
    std::vector<std::int64_t> bEveryMax;
    std::vector<std::int64_t> bAt625;
    std::vector<std::int64_t> bPastAt;
    std::vector<std::int64_t> bAgentSamples;
    std::vector<std::string> bOrder590;
    std::vector<std::string> bOrder690;
    std::vector<std::int64_t> bPreStartTimer;
    std::vector<std::int64_t> bFromFirstStepTimer;
    std::atomic<std::int64_t> bLastStep{-1};
    double bOutput = 1.0;

    {
        PeerOptions bOpts;
        bOpts.participant = "PeerB";
        bOpts.registry_uri = registry.uri;
        bOpts.lifecycle = LifecycleMode::Autonomous;
        bOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt, std::nullopt};
        Peer peerB(bOpts);
        peerB.set_agent_options({.sample_period = 25ms});
        peerB.output("b.value", &bOutput);
        peerB.agent().set_step_sink([&](SimTime now, const vehicle_sil::control::Snapshot* snap) {
            if (snap != nullptr)
            {
                bAgentSamples.push_back(ms(now));
            }
        });

        auto& bNode = peerB.j1939("J1939_CAN").add_node({0x42});
        std::optional<j1939::Timer> preStartTimer;
        std::optional<j1939::Timer> fromFirstStepTimer;
        preStartTimer.emplace(bNode, j1939::TimerKind::Scheduled,
                              [&] { bPreStartTimer.push_back(ms(bNode.network().now().value())); });
        fromFirstStepTimer.emplace(bNode, j1939::TimerKind::Scheduled,
                                   [&] { bFromFirstStepTimer.push_back(ms(bNode.network().now().value())); });
        // Pre-start start_after(100 ms) keeps 0-origin (due at 100 ms -> fires at first step 590 ms).
        preStartTimer->start_after(100ms);
        // Stop peerB before preStartTimer/fromFirstStepTimer destruct if a CHECK throws below.
        struct StopPeer
        {
            Peer& peer;
            ~StopPeer() { peer.stop("peerB cleanup"); }
        } stopPeerB{peerB};

        // Register callbacks in a specific order to verify same-step ordering between at() and every().
        peerB.on_step([&](SimTime now) {
            bSteps.push_back(ms(now));
            bLastStep.store(ms(now), std::memory_order_release);
        });
        peerB.at(at(100ms), [&](SimTime now) {
            bPastAt.push_back(ms(now));
            if (now == at(590ms))
            {
                bOrder590.push_back("past_at");
            }
        });
        peerB.at(SimTime{}, [&](SimTime) { fromFirstStepTimer->start_after(100ms); });
        peerB.every(100ms, [&](SimTime now) {
            bEvery100.push_back(ms(now));
            if (now == at(590ms))
            {
                bOrder590.push_back("every100");
            }
            if (now == at(690ms))
            {
                bOrder690.push_back("every100");
            }
        });
        peerB.at(at(590ms), [&](SimTime now) {
            if (now == at(590ms))
            {
                bOrder590.push_back("at590");
            }
        });
        peerB.at(at(690ms), [&](SimTime now) {
            if (now == at(690ms))
            {
                bOrder690.push_back("at690");
            }
        });
        peerB.every(25ms, [&](SimTime now) { bEvery25.push_back(ms(now)); });
        peerB.at(at(625ms), [&](SimTime now) { bAt625.push_back(ms(now)); });
        peerB.every(5ms, [&](SimTime now) {
            bEvery5.push_back(ms(now));
            if (now == at(590ms))
            {
                bOrder590.push_back("every5");
            }
            if (now == at(690ms))
            {
                bOrder690.push_back("every5");
            }
        });
        peerB.every(SimDuration::max(), [&](SimTime now) { bEveryMax.push_back(ms(now)); });

        peerB.start(scaled_timeout(30s));
        // Wait for Peer B's first step at 590 ms while the controller holds 590 ms so advancing
        // cannot race ahead of Peer B's time-sync join under load.
        CHECK(vehicle_sil::unit::eventually([&] { return bLastStep.load(std::memory_order_acquire) >= 590; }, 20s));
        controller.run_until(at(800ms));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(800ms)});
        CHECK(vehicle_sil::unit::eventually([&] { return bLastStep.load(std::memory_order_acquire) >= 800; }, 20s));
        peerB.stop("first run done");
        CHECK(!peerB.failed());
    }

    CHECK(!bSteps.empty());
    CHECK_EQ(bSteps.front(), std::int64_t{590});
    CHECK((bEvery100 == std::vector<std::int64_t>{590, 690, 790}));
    CHECK(bEvery25.size() >= 4u);
    CHECK((std::vector<std::int64_t>(bEvery25.begin(), bEvery25.begin() + 4) ==
           std::vector<std::int64_t>{590, 620, 640, 670}));
    CHECK(bAgentSamples.size() >= 4u);
    CHECK((std::vector<std::int64_t>(bAgentSamples.begin(), bAgentSamples.begin() + 4) ==
           std::vector<std::int64_t>{590, 600, 630, 650}));
    CHECK((bAt625 == std::vector<std::int64_t>{630}));
    CHECK((bPastAt == std::vector<std::int64_t>{590}));
    CHECK((bOrder590 == std::vector<std::string>{"past_at", "every100", "at590", "every5"}));
    CHECK((bOrder690 == std::vector<std::string>{"every100", "at690", "every5"}));
    CHECK(bEvery5 == bSteps); // 5 ms period fires once per 10 ms step
    CHECK((bEveryMax == std::vector<std::int64_t>{590}));
    CHECK((bPreStartTimer == std::vector<std::int64_t>{590}));
    CHECK((bFromFirstStepTimer == std::vector<std::int64_t>{690}));

    // Advance Peer A while Peer B is absent, then restart Peer B under the same name "PeerB" at 850 ms.
    controller.run_until(at(850ms));
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(850ms)});
    CHECK(vehicle_sil::unit::eventually([&] { return aLastStep.load(std::memory_order_acquire) >= 850; }, 20s));

    std::vector<std::int64_t> bRestartSteps;
    std::vector<std::int64_t> bRestartEvery100;
    std::atomic<std::int64_t> bRestartLastStep{-1};
    {
        PeerOptions bOpts;
        bOpts.participant = "PeerB"; // same name
        bOpts.registry_uri = registry.uri;
        bOpts.lifecycle = LifecycleMode::Autonomous;
        bOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt, std::nullopt};
        Peer peerB(bOpts);
        peerB.on_step([&](SimTime now) {
            bRestartSteps.push_back(ms(now));
            bRestartLastStep.store(ms(now), std::memory_order_release);
        });
        peerB.every(100ms, [&](SimTime now) { bRestartEvery100.push_back(ms(now)); });
        peerB.start(scaled_timeout(30s));
        CHECK(vehicle_sil::unit::eventually([&] { return bRestartLastStep.load(std::memory_order_acquire) >= 850; }, 20s));

        controller.run_until(at(1050ms));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional<SimTime>{at(1050ms)});
        CHECK(vehicle_sil::unit::eventually([&] { return bRestartLastStep.load(std::memory_order_acquire) >= 1050; }, 20s));
        CHECK(vehicle_sil::unit::eventually([&] { return aLastStep.load(std::memory_order_acquire) >= 1050; }, 20s));
        peerB.stop("restarted run done");
        CHECK(!peerB.failed());
    }

    controller.stop("test finished");
    CHECK(peerA.wait(scaled_timeout(30s)) == orch::ParticipantState::Shutdown);
    CHECK(!peerA.failed());

    CHECK(!bRestartSteps.empty());
    CHECK_EQ(bRestartSteps.front(), std::int64_t{850});
    CHECK((bRestartEvery100 == std::vector<std::int64_t>{850, 950, 1050}));
    // Peer A kept its 0-origin 100 ms schedule throughout Peer B's join, stop, and restart.
    const std::vector<std::int64_t> expectedA{0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000};
    CHECK(aEvery100.size() >= expectedA.size());
    CHECK((std::vector<std::int64_t>(aEvery100.begin(), aEvery100.begin() + static_cast<std::ptrdiff_t>(expectedA.size())) ==
           expectedA));
}

TEST_CASE(peer_real_time_every_keeps_zero_origin)
{
    InProcessRegistry registry;
    vehicle_sil::step::ManualRealTimeClock clock(at(590ms));
    PeerOptions o;
    o.participant = "RealTimeEvery";
    o.registry_uri = registry.uri;
    o.virtual_time = std::nullopt;
    o.real_time_clock = &clock;
    o.max_idle = 10ms;

    std::mutex mutex;
    std::condition_variable cv;
    std::int64_t lastStep = -1;
    std::vector<std::int64_t> every100;

    Peer peer(o);
    peer.every(100ms, [&](SimTime now) {
        std::lock_guard lock(mutex);
        every100.push_back(ms(now));
    });
    peer.on_step([&](SimTime now) {
        {
            std::lock_guard lock(mutex);
            lastStep = ms(now);
        }
        cv.notify_all();
    });

    peer.start(scaled_timeout(30s));
    const auto wait_step = [&](std::int64_t targetMs) {
        std::unique_lock lock(mutex);
        return cv.wait_for(lock, scaled_timeout(20s), [&] { return lastStep >= targetMs; });
    };
    CHECK(wait_step(590));
    for (std::int64_t t = 600; t <= 700; t += 10)
    {
        clock.advance_to(at(std::chrono::milliseconds(t)));
        CHECK(wait_step(t));
    }
    peer.stop("test finished");
    CHECK(!peer.failed());
    CHECK((every100 == std::vector<std::int64_t>{590, 600, 700}));
}
