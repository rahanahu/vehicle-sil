// SPDX-License-Identifier: MIT
//
// vehicle_sil::Simulation: the same ECUs (classes that take an Ecu&) on the local virtual buses and
// on SIL Kit with a registry of this process give the same records (also of Ecu::at()); a failed
// ECU ends the run with SimulationError on both; the rules of a run; a controller elsewhere; a
// participant made by the caller; a gateway ECU on two networks; raw CAN channels (Ecu::can()),
// also beside a J1939 network on the same network; the same input refused on both; an application
// whose constructor throws; the failures of the SIL Kit run (an ECU that ends it, another
// participant that fails, a start that times out); ECUs added through local().
#include "silkit_test_util.hpp"
#include "simulation_internal.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/core/simulation_watch.hpp"
#include "vehicle_sil/local/local_bench.hpp"
#include "vehicle_sil/peer/peer.hpp"
#include "vehicle_sil/simulation/simulation.hpp"
#ifdef VEHICLE_SIL_HAS_CAN_NETSIM
#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"
#endif

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <tuple>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::Ecu;
using vehicle_sil::Peer;
using vehicle_sil::PeerOptions;
using vehicle_sil::SilKitOptions;
using vehicle_sil::SimDuration;
using vehicle_sil::SimTime;
using vehicle_sil::Simulation;
using vehicle_sil::SimulationError;
using vehicle_sil::unit::throws;
using vehicle_sil::unit::throws_with;
namespace j1939 = vehicle_sil::j1939;
namespace orch = SilKit::Services::Orchestration;

namespace {

constexpr j1939::Pgn kPgnValue{0xFF20}; ///< proprietary B: a counter

SimTime at(std::chrono::nanoseconds t) { return SimTime{} + t; }
long long ms(SimTime t) { return (t - SimTime{}) / 1ms; }

using Records = std::vector<std::pair<long long, int>>;

/// Sends kPgnValue with a counter every `period` on the network `network`.
class Sender
{
public:
    explicit Sender(Ecu& ecu, const std::string& network = "CAN", SimDuration period = 20ms) :
      node_(ecu.j1939(network).add_node({.address = 0x10}))
    {
        ecu.every(period, [this](SimTime) {
            const std::uint8_t data[8]{counter_++, 0, 0, 0, 0, 0, 0, 0};
            static_cast<void>(node_.send(kPgnValue, data));
        });
    }

private:
    j1939::Node& node_;
    std::uint8_t counter_ = 0;
};

/// Records (time, value) of every kPgnValue it receives on the network `network`.
class Receiver
{
public:
    explicit Receiver(Ecu& ecu, const std::string& network = "CAN")
    {
        auto& node = ecu.j1939(network).add_node({.address = 0x30});
        node.on_message(kPgnValue, [this](const j1939::Message& m) { seen.emplace_back(ms(m.time), m.data[0]); });
    }
    Records seen;
};

/// Receives kPgnValue on network "A" and sends it on network "B" from the same step.
class Gateway
{
public:
    explicit Gateway(Ecu& ecu) : out_(ecu.j1939("B").add_node({.address = 0x21}))
    {
        auto& in = ecu.j1939("A").add_node({.address = 0x20});
        in.on_message(kPgnValue, [this](const j1939::Message& m) {
            const std::uint8_t data[8]{static_cast<std::uint8_t>(m.data[0] + 100), 0, 0, 0, 0, 0, 0, 0};
            static_cast<void>(out_.send(kPgnValue, data));
        });
    }

private:
    j1939::Node& out_;
};

/// Throws from its step at `when`.
class Failing
{
public:
    Failing(Ecu& ecu, SimTime when)
    {
        ecu.on_step([when](SimTime now) {
            if (now == when)
            {
                throw std::runtime_error("the model diverged");
            }
        });
    }
};

/// The records before `end` (a run without an end of its own runs a little further).
Records before(const Records& records, long long end)
{
    Records out;
    for (const auto& r : records)
    {
        if (r.first < end)
        {
            out.push_back(r);
        }
    }
    return out;
}

Records sender_and_receiver(Simulation& sim)
{
    sim.add<Sender>("Sender", 10ms);
    auto& receiver = sim.add<Receiver>("Receiver", 5ms);
    sim.run_for(500ms);
    return receiver.seen;
}

Records local_reference()
{
    Simulation sim;
    return sender_and_receiver(sim);
}

} // namespace

// 1, 2: the same ECUs, owned by the simulation (no model declared outside), on the local
// virtual bus and on SIL Kit with a registry of this process.
TEST_CASE(simulation_runs_the_same_ecus_locally_and_on_silkit)
{
    Simulation local;
    CHECK(local.is_local());
    const Records onLocal = sender_and_receiver(local);
    CHECK(local.now() == at(500ms));

    Simulation silkit(SilKitOptions{});
    CHECK(!silkit.is_local());
    CHECK(silkit.registry_uri().rfind("silkit://", 0) == 0);
    const Records onSilKit = sender_and_receiver(silkit);
    CHECK(silkit.now() == at(500ms));
    CHECK(!silkit.peer("Sender").failed());

    // Sent every 20 ms from 0 until 480 ms (the last step before the end that reaches the
    // receiver); no step at or after the end on SIL Kit either.
    CHECK_EQ(onLocal.size(), 25u);
    CHECK(onLocal.front() == std::make_pair(0LL, 0));
    CHECK(onLocal.back() == std::make_pair(480LL, 24));
    CHECK(onSilKit == onLocal);
}

namespace {

/// Records (time, which) of its every() and at() functions. With 7 ms steps no time below but 0
/// is on the step grid.
class Script
{
public:
    explicit Script(Ecu& ecu)
    {
        ecu.at(at(100ms), [this](SimTime now) { calls.emplace_back(ms(now), 1); });
        ecu.every(30ms, [this](SimTime now) { calls.emplace_back(ms(now), 0); });
        ecu.at(at(100ms), [this](SimTime now) { calls.emplace_back(ms(now), 2); });
        ecu.at(at(0ms), [this](SimTime now) { calls.emplace_back(ms(now), 3); });
    }
    Records calls;
};

Records script(Simulation& sim)
{
    auto& s = sim.add<Script>("Script", 7ms);
    sim.run_for(140ms);
    return s.calls;
}

} // namespace

TEST_CASE(simulation_runs_at_once_alike_locally_and_on_silkit)
{
    Simulation local;
    const Records onLocal = script(local);
    Simulation silkit(SilKitOptions{});
    const Records onSilKit = script(silkit);
    // Steps 0, 7, 14, ...: every(30 ms) at 0, 35, 63, 91, 126; both at(100 ms) at 105; in each
    // step in the order added (at 0, every() before at(0 ms)).
    const Records expected{{0, 0}, {0, 3}, {35, 0}, {63, 0}, {91, 0}, {105, 1}, {105, 2}, {126, 0}};
    CHECK(onLocal == expected);
    CHECK(onSilKit == onLocal);
}

// 3: a step that throws ends the run with SimulationError naming the ECU, on both; on SIL Kit
// within seconds (the failed participant stalls virtual time; the run must see it).
TEST_CASE(simulation_reports_a_failed_ecu)
{
    {
        Simulation sim;
        sim.add<Sender>("Sender", 10ms);
        sim.add<Failing>("Faulty", 10ms, at(50ms));
        CHECK(throws_with<SimulationError>([&] { sim.run_for(200ms); }, "Faulty: the model diverged"));
        CHECK(throws_with<SimulationError>([&] { sim.run_for(200ms); }, "Faulty: the model diverged"));
        CHECK(sim.local().host("Faulty").failed());
        CHECK(!sim.local().host("Sender").failed());
    }
    {
        Simulation sim(SilKitOptions{});
        sim.add<Sender>("Sender", 10ms);
        sim.add<Failing>("Faulty", 10ms, at(50ms));
        const auto start = std::chrono::steady_clock::now();
        std::string what;
        try
        {
            sim.run_for(10s);
        }
        catch (const SimulationError& e)
        {
            what = e.what();
        }
        const auto took = std::chrono::steady_clock::now() - start;
        CHECK(what.find("Faulty: ") == 0);
        CHECK(what.find("the model diverged") != std::string::npos);
        CHECK(what.find("Sender") == std::string::npos);
        CHECK(took < 20s);
        CHECK(sim.now() == SimTime{});
        CHECK(sim.peer("Faulty").failed());
        CHECK(!sim.peer("Sender").failed());
    }
}

// 4: the rules of a run.
TEST_CASE(simulation_rules)
{
    {
        Simulation sim(SilKitOptions{});
        auto& ecu = sim.add_ecu("A", 10ms);
        std::vector<long long> steps;
        ecu.on_step([&steps](SimTime now) { steps.push_back(ms(now)); });
        CHECK(&sim.peer("A") == &ecu);
        CHECK(throws<std::invalid_argument>([&] { sim.add_ecu("A", 10ms); }));
        CHECK(throws<std::invalid_argument>([&] { sim.add_ecu("", 10ms); }));
        CHECK(throws<std::invalid_argument>([&] { sim.add_ecu("SimulationController", 10ms); }));
        CHECK(throws<std::invalid_argument>([&] { sim.add_ecu("B", 0ms); }));
        CHECK(throws<std::logic_error>([&] { static_cast<void>(sim.local()); }));
        CHECK(throws<std::out_of_range>([&] { static_cast<void>(sim.peer("missing")); }));
        CHECK(throws<std::invalid_argument>([&] { sim.run_for(0ms); }));
        sim.run_for(50ms);
        CHECK((steps == std::vector<long long>{0, 10, 20, 30, 40}));
        CHECK(throws<std::logic_error>([&] { sim.run_for(50ms); }));
        CHECK(throws<std::logic_error>([&] { sim.run(); }));
        CHECK(throws<std::logic_error>([&] { sim.add_ecu("B", 10ms); }));
        CHECK(throws<std::logic_error>([&] { ecu.on_step([](SimTime) {}); }));
        CHECK(throws<std::logic_error>([&] { ecu.at(at(100ms), [](SimTime) {}); }));
    }
    {
        Simulation sim;
        auto& ecu = sim.add_ecu("A", 10ms);
        std::vector<long long> steps;
        ecu.on_step([&steps](SimTime now) { steps.push_back(ms(now)); });
        CHECK(throws<std::invalid_argument>([&] { sim.add_ecu("A", 10ms); }));
        CHECK(throws<std::logic_error>([&] { sim.run(); }));
        CHECK(throws<std::logic_error>([&] { static_cast<void>(sim.peer("A")); }));
        CHECK(throws<std::logic_error>([&] { static_cast<void>(sim.registry_uri()); }));
        CHECK(&sim.local().ecu("A") == &ecu);
        sim.run_for(30ms);
        sim.run_for(30ms); // continues
        CHECK((steps == std::vector<long long>{0, 10, 20, 30, 40, 50}));
        CHECK(sim.now() == at(60ms));
        CHECK(throws<std::logic_error>([&] { sim.add_ecu("B", 10ms); }));
    }
    CHECK(throws<std::invalid_argument>([] { Simulation sim(SilKitOptions{.controller = false, .other_participants = {"X"}}); }));
    CHECK(throws<std::invalid_argument>([] { Simulation sim(SilKitOptions{.other_participants = {"X", "X"}}); }));
    {
        Simulation sim(SilKitOptions{.other_participants = {"X"}});
        CHECK(throws<std::invalid_argument>([&] { sim.add_ecu("X", 10ms); }));
    }
    {
        Simulation sim(SilKitOptions{.controller = false});
        sim.add_ecu("A", 10ms);
        CHECK(throws<std::logic_error>([&] { sim.run_for(50ms); }));
    }
}

// 5: without a controller of its own, run() runs until the controller elsewhere ends the
// simulation.
TEST_CASE(simulation_runs_under_a_controller_elsewhere)
{
    const Records reference = local_reference();
    Simulation sim(SilKitOptions{.controller = false});
    sim.add<Sender>("Sender", 10ms);
    auto& receiver = sim.add<Receiver>("Receiver", 5ms);
    vehicle_sil::SimulationControllerOptions c;
    c.registry_uri = sim.registry_uri();
    c.required_participants = {"Sender", "Receiver"};
    c.stop_at = 500ms;
    vehicle_sil::SimulationController controller(c);
    std::exception_ptr error;
    std::optional<orch::ParticipantState> end;
    {
        std::jthread control([&] {
            try
            {
                controller.start(scaled_timeout(30s));
                end = controller.wait_until_finished(scaled_timeout(60s));
            }
            catch (...)
            {
                error = std::current_exception();
            }
        });
        sim.run();
    }
    CHECK(!error);
    CHECK(end == orch::ParticipantState::Shutdown);
    CHECK(before(receiver.seen, 500) == reference);
    CHECK(sim.now() == SimTime{});
}

// 5b: an ECU that fails in a run under a controller elsewhere, alone in its process or next to
// one that does not fail: the controller sees the failure (a participant in Error) and aborts,
// whichever ECU was added first. Stopping the ECU that did not fail would end the simulation as
// an ordinary stop; stopping the one that failed would take it out of Error before the controller
// has looked.
TEST_CASE(simulation_failure_under_a_controller_elsewhere_is_seen_by_it)
{
    enum class Layout { GoodBad, BadGood, BadAlone };
    for (const Layout layout : {Layout::GoodBad, Layout::BadGood, Layout::BadAlone})
    {
        const bool failingFirst = layout != Layout::GoodBad;
        Simulation sim(SilKitOptions{.controller = false});
        const auto add = [&sim](const char* name, bool fails) {
            sim.add_ecu(name, 10ms).on_step([fails](SimTime now) {
                if (fails && now == at(50ms))
                {
                    throw std::runtime_error("model failed");
                }
            });
        };
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = sim.registry_uri();
        if (layout == Layout::BadAlone)
        {
            add("Bad", true);
            c.required_participants = {"Bad"};
        }
        else if (failingFirst)
        {
            add("Bad", true);
            add("Good", false);
            c.required_participants = {"Good", "Bad"};
        }
        else
        {
            add("Good", false);
            add("Bad", true);
            c.required_participants = {"Good", "Bad"};
        }
        c.stop_at = 60s; // ends only by the failure
        vehicle_sil::SimulationController controller(c);
        std::exception_ptr error;
        vehicle_sil::WatchResult watched;
        {
            std::jthread control([&] {
                try
                {
                    controller.start(scaled_timeout(30s));
                    watched = vehicle_sil::watch_simulation(controller);
                }
                catch (...)
                {
                    error = std::current_exception();
                }
            });
            CHECK(throws_with<SimulationError>([&] { sim.run(); }, "Bad: "));
        }
        CHECK(!error);
        CHECK(watched.end == vehicle_sil::WatchEnd::Failed);
        CHECK(watched.failure.has_value());
        if (watched.failure)
        {
            if (watched.failure->participant != "Bad" || watched.failure->state != "Error")
            {
                std::fprintf(stderr, "  layout %d, the controller saw: %s, %s\n", static_cast<int>(layout),
                             watched.failure->participant.c_str(), watched.failure->state.c_str());
            }
            CHECK(watched.failure->participant == "Bad");
            CHECK(watched.failure->state == "Error");
        }
        else
        {
            std::fprintf(stderr, "  layout %d, the simulation ended (no failure seen)\n", static_cast<int>(layout));
        }
    }
}

// 5c: the controller elsewhere does not abort. The failed ECU stays in Error for the abort wait
// (shortened here); then the run stops the failed ECU first and the other one after it, whichever
// was added first, which ends the simulation for the controller too (an ordinary stop: no
// participant is in Error any more). Alone in its process, the failed ECU ends the same way.
TEST_CASE(simulation_failure_that_the_controller_elsewhere_does_not_abort_ends_after_the_wait)
{
    const auto wait = 400ms;
    vehicle_sil::detail::set_abort_wait(wait);
    enum class Layout { GoodBad, BadGood, BadAlone };
    for (const Layout layout : {Layout::GoodBad, Layout::BadGood, Layout::BadAlone})
    {
        const bool alone = layout == Layout::BadAlone;
        Simulation sim(SilKitOptions{.controller = false});
        vehicle_sil::unit::StateLog bad(sim.registry_uri(), "Bad", "WatcherOfBad");
        vehicle_sil::unit::StateLog good(sim.registry_uri(), "Good", "WatcherOfGood");
        const auto add = [&sim](const char* name, bool fails) {
            sim.add_ecu(name, 10ms).on_step([fails](SimTime now) {
                if (fails && now == at(50ms))
                {
                    throw std::runtime_error("model failed");
                }
            });
        };
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = sim.registry_uri();
        c.required_participants = alone ? std::vector<std::string>{"Bad"} : std::vector<std::string>{"Good", "Bad"};
        if (layout == Layout::GoodBad)
        {
            add("Good", false);
        }
        add("Bad", true);
        if (layout == Layout::BadGood)
        {
            add("Good", false);
        }
        c.stop_at = 60s; // never reached
        vehicle_sil::SimulationController controller(c);
        std::exception_ptr error;
        std::optional<orch::ParticipantState> end;
        {
            std::jthread control([&] {
                try
                {
                    controller.start(scaled_timeout(30s));
                    // No watch: this controller does not abort when a participant fails.
                    end = controller.wait_until_finished(alone ? 1500ms : scaled_timeout(30s));
                }
                catch (...)
                {
                    error = std::current_exception();
                }
            });
            CHECK(throws_with<SimulationError>([&] { sim.run(); }, "Bad: "));
            if (alone)
            {
                // Nobody else is there to stop: the simulation stays as it is, and so does the
                // controller, until someone ends it.
                control.join();
                CHECK(!end.has_value());
                controller.abort();
            }
        }
        CHECK(!error);
        const auto inError = bad.entered(orch::ParticipantState::Error);
        const auto badDown = bad.entered(orch::ParticipantState::Shutdown);
        if (bad.after_running() != orch::ParticipantState::Error || !badDown)
        {
            std::fprintf(stderr, "  layout %d, states of Bad: %s\n", static_cast<int>(layout), bad.text().c_str());
        }
        CHECK(bad.after_running() == orch::ParticipantState::Error);
        CHECK(inError.has_value());
        CHECK(badDown.has_value());
        if (inError && badDown)
        {
            CHECK(*badDown - *inError >= wait / 2); // it stayed in Error, for the controller to see
        }
        if (!alone)
        {
            CHECK(end == orch::ParticipantState::Shutdown);
            const auto goodStopping = good.entered(orch::ParticipantState::Stopping);
            CHECK(goodStopping.has_value());
            if (badDown && goodStopping)
            {
                if (*badDown > *goodStopping)
                {
                    std::fprintf(stderr, "  layout %d: Good was stopped before Bad had shut down\n", static_cast<int>(layout));
                }
                CHECK(*badDown <= *goodStopping);
            }
        }
    }
}

// 6: a Coordinated participant made by the caller (here a Peer in this process, with the same
// Receiver on it) runs in the simulation of this process's controller.
TEST_CASE(simulation_waits_for_other_participants)
{
    const Records reference = local_reference();
    Simulation sim(SilKitOptions{.other_participants = {"Receiver"}});
    sim.add<Sender>("Sender", 10ms);
    PeerOptions o;
    o.participant = "Receiver";
    o.registry_uri = sim.registry_uri();
    o.lifecycle = vehicle_sil::LifecycleMode::Coordinated;
    o.virtual_time = vehicle_sil::VirtualTimeOptions{5ms, std::nullopt, std::nullopt};
    Peer other(o);
    auto& receiver = other.emplace<Receiver>(other);
    std::exception_ptr error;
    std::optional<orch::ParticipantState> end;
    {
        std::jthread participant([&] {
            try
            {
                other.start(30s);
                end = other.wait(60s);
            }
            catch (...)
            {
                error = std::current_exception();
            }
        });
        sim.run_for(500ms);
    }
    other.stop();
    CHECK(!error);
    CHECK(end == orch::ParticipantState::Shutdown);
    CHECK(!other.failed());
    CHECK(before(receiver.seen, 500) == reference);
}

// 7: a gateway ECU with networks on two buses gives the same results on both.
TEST_CASE(simulation_runs_a_gateway_ecu_on_two_networks)
{
    const auto run = [](Simulation& sim) {
        sim.add<Sender>("Sender", 10ms, "A", 20ms);
        sim.add<Gateway>("Gateway", 10ms);
        auto& onB = sim.add<Receiver>("ReceiverB", 5ms, "B");
        auto& onA = sim.add<Receiver>("ReceiverA", 5ms, "A");
        sim.run_for(300ms);
        return std::make_pair(onA.seen, onB.seen);
    };
    Simulation local;
    const auto onLocal = run(local);
    Simulation silkit(SilKitOptions{});
    const auto onSilKit = run(silkit);
    // B gets each value 100 higher, sent by the gateway in its step after the sender's.
    CHECK_EQ(onLocal.first.size(), 15u);
    CHECK_EQ(onLocal.second.size(), 15u);
    CHECK(onLocal.second.front() == std::make_pair(10LL, 100));
    CHECK(onSilKit == onLocal);
}

namespace {

namespace can = vehicle_sil::can;

constexpr std::uint32_t kRequestId = 0x100; ///< 11 bit, a protocol of one's own
constexpr std::uint32_t kReplyId = 0x101;

can::Frame standard(std::uint32_t id, std::uint8_t value)
{
    can::Frame f;
    f.id = id;
    f.format = can::IdFormat::Standard;
    f.length = 1;
    f.data[0] = value;
    return f;
}

bool is_standard(const can::Frame& frame, std::uint32_t id)
{
    return frame.format == can::IdFormat::Standard && frame.id == id;
}

/// Sends a request with a counter every 50 ms on the raw channel of "CAN" and records (time,
/// value) of the replies.
class RawClient
{
public:
    explicit RawClient(Ecu& ecu) : raw_(ecu.can("CAN"))
    {
        raw_.on_frame([this](const can::TimedFrame& f) {
            if (is_standard(f.frame, kReplyId))
            {
                replies.emplace_back(ms(f.time), f.frame.data[0]);
            }
        });
        ecu.every(50ms, [this](SimTime) { results.push_back(raw_.send(standard(kRequestId, counter_++))); });
    }
    Records replies;
    std::vector<can::RawSendStatus> results;

private:
    can::RawChannel& raw_;
    std::uint8_t counter_ = 0;
};

/// Answers the request it received last with its value + 1, from its every(10 ms).
class RawServer
{
public:
    explicit RawServer(Ecu& ecu) : raw_(ecu.can("CAN"))
    {
        raw_.on_frame([this](const can::TimedFrame& f) {
            if (is_standard(f.frame, kRequestId))
            {
                pending_ = f.frame.data[0];
            }
        });
        ecu.every(10ms, [this](SimTime) {
            if (pending_)
            {
                static_cast<void>(raw_.send(standard(kReplyId, static_cast<std::uint8_t>(*pending_ + 1))));
                pending_.reset();
            }
        });
    }

private:
    can::RawChannel& raw_;
    std::optional<std::uint8_t> pending_;
};

using RawRecords = std::vector<std::tuple<long long, std::uint32_t, int>>; ///< (time, id, first byte)

/// A J1939 node (0x10) and a raw channel on the same network "CAN": a raw request (0x100) is
/// answered with kPgnValue, a kPgnValue with a raw 0x200. Records what the raw channel receives.
class Mixed
{
public:
    explicit Mixed(Ecu& ecu) : network(ecu.j1939("CAN")), node_(network.add_node({.address = 0x10})), raw_(ecu.can("CAN"))
    {
        raw_.on_frame([this](const can::TimedFrame& f) {
            raw_seen.emplace_back(ms(f.time), f.frame.id, f.frame.data[0]);
            if (is_standard(f.frame, kRequestId))
            {
                const std::uint8_t data[8]{f.frame.data[0], 0, 0, 0, 0, 0, 0, 0};
                CHECK(node_.send(kPgnValue, data) == j1939::SendStatus::Ok);
            }
        });
        node_.on_message(kPgnValue, [this](const j1939::Message& m) {
            CHECK(raw_.send(standard(0x200, m.data[0])) == can::RawSendStatus::Ok);
        });
    }
    j1939::Network& network;
    RawRecords raw_seen;

private:
    j1939::Node& node_;
    can::RawChannel& raw_;
};

/// A raw channel and then a J1939 node (0x30) on "CAN": sends the raw request at 0 ms and
/// kPgnValue at 5 ms; records what both receive.
class Other
{
public:
    explicit Other(Ecu& ecu) : raw_(ecu.can("CAN")), node_(ecu.j1939("CAN").add_node({.address = 0x30}))
    {
        raw_.on_frame([this](const can::TimedFrame& f) { raw_seen.emplace_back(ms(f.time), f.frame.id, f.frame.data[0]); });
        node_.on_message(kPgnValue, [this](const j1939::Message& m) { j1939_seen.emplace_back(ms(m.time), m.data[0]); });
        ecu.on_step([this](SimTime now) {
            if (now == at(0ms))
            {
                CHECK(raw_.send(standard(kRequestId, 7)) == can::RawSendStatus::Ok);
            }
            if (now == at(5ms))
            {
                const std::uint8_t data[8]{9, 0, 0, 0, 0, 0, 0, 0};
                CHECK(node_.send(kPgnValue, data) == j1939::SendStatus::Ok);
            }
        });
    }
    RawRecords raw_seen;
    Records j1939_seen;

private:
    can::RawChannel& raw_;
    j1939::Node& node_;
};

} // namespace

// 8: two ECUs with a request/response of their own over raw 11-bit frames give the same record
// on the local virtual bus and on SIL Kit.
TEST_CASE(simulation_runs_raw_can_ecus_locally_and_on_silkit)
{
    const auto run = [](Simulation& sim) {
        auto& client = sim.add<RawClient>("Client", 10ms);
        sim.add<RawServer>("Server", 5ms);
        sim.run_for(300ms);
        CHECK_EQ(client.results.size(), 6u);
        CHECK(std::all_of(client.results.begin(), client.results.end(),
                          [](can::RawSendStatus s) { return s == can::RawSendStatus::Ok; }));
        return client.replies;
    };
    Simulation local;
    const Records onLocal = run(local);
    Simulation silkit(SilKitOptions{});
    const Records onSilKit = run(silkit);
    // A request at t (0, 50, ..., 250) reaches the server in its step at t + 5, which answers in
    // its every() at t + 10; the client gets the reply in its step at t + 20.
    CHECK((onLocal == Records{{10, 1}, {60, 2}, {110, 3}, {160, 4}, {210, 5}, {260, 6}}));
    CHECK(onSilKit == onLocal);
}

// 9: an ECU with a J1939 network and a raw channel on the same network: each receives the
// other's frames in the step after they were sent, the same on both backends; a handler of one
// sends on the other in the same step.
TEST_CASE(simulation_runs_raw_can_beside_j1939_on_one_network)
{
    const auto run = [](Simulation& sim) {
        auto& mixed = sim.add<Mixed>("Mixed", 10ms);
        auto& other = sim.add<Other>("Other", 5ms);
        sim.run_for(40ms);
        // The 11-bit frames: the request (0 ms) and the neighbour's 0x200 (10 ms).
        CHECK_EQ(mixed.network.statistics().frames_ignored, 2u);
        return std::make_tuple(mixed.raw_seen, other.raw_seen, other.j1939_seen);
    };
    Simulation local;
    const auto onLocal = run(local);
    Simulation silkit(SilKitOptions{});
    const auto onSilKit = run(silkit);
    constexpr std::uint32_t kFromOther = 0x18FF2030u;
    constexpr std::uint32_t kFromMixed = 0x18FF2010u;
    // Mixed (steps of 10 ms) handles the request (0 ms) and the J1939 message (5 ms) in its step
    // at 10 ms and answers both there; its raw channel gets its own J1939 frame of that step in
    // the next one.
    CHECK((std::get<0>(onLocal) == RawRecords{{0, kRequestId, 7}, {5, kFromOther, 9}, {10, kFromMixed, 7}}));
    // Other's raw channel gets its own J1939 frame too, and Mixed's two frames of its step at
    // 10 ms in the order Mixed added its J1939 network and raw channel.
    CHECK((std::get<1>(onLocal) == RawRecords{{5, kFromOther, 9}, {10, kFromMixed, 7}, {10, 0x200, 9}}));
    CHECK((std::get<2>(onLocal) == Records{{10, 7}}));
    CHECK(onSilKit == onLocal);
}

// 10: the rules of can() on both backends.
TEST_CASE(simulation_raw_can_rules)
{
    for (const bool onSilKit : {false, true})
    {
        auto sim = onSilKit ? std::make_unique<Simulation>(SilKitOptions{}) : std::make_unique<Simulation>();
        auto& ecu = sim->add_ecu("A", 10ms);
        auto& raw = ecu.can("CAN");
        ecu.j1939("CAN"); // a J1939 network beside it is allowed
        CHECK(throws<std::invalid_argument>([&] { ecu.can("CAN"); }));
        CHECK(throws<std::invalid_argument>([&] { ecu.can("X", can::RawChannelOptions{.send_capacity = 0}); }));
        ecu.can("X"); // the failed can() kept nothing
        CHECK(throws<std::invalid_argument>([&] { ecu.can(""); }));
        CHECK(throws<std::invalid_argument>([&] { ecu.j1939(""); }));
        int steps = 0;
        ecu.on_step([&](SimTime) {
            ++steps;
            CHECK(raw.send(standard(0x1, 0)) == can::RawSendStatus::Ok);
        });
        sim->run_for(30ms);
        CHECK_EQ(steps, 3);
        CHECK_EQ(raw.statistics().frames_sent, 3u);
        CHECK(throws<std::logic_error>([&] { ecu.can("Y"); }));
        CHECK(throws<std::logic_error>([&] { raw.on_frame([](const can::TimedFrame&) {}); }));
        CHECK(throws<std::logic_error>([&] { static_cast<void>(raw.send(standard(0x1, 0))); }));
    }
}

namespace {

/// Counts how often it was made.
struct Made
{
    explicit Made(int& count) { ++count; }
};

/// Sets up a handler that refers to itself, then throws from its constructor (a second
/// j1939("CAN") is refused).
class Broken
{
public:
    explicit Broken(Ecu& ecu)
    {
        ecu.j1939("CAN").add_node({.address = 0x40}).on_message(kPgnValue, [this](const j1939::Message&) { ++seen_; });
        ecu.j1939("CAN"); // std::invalid_argument
    }

private:
    int seen_ = 0;
};

} // namespace

// 11: both backends refuse the same input: a run without an ECU, the controller's name for an
// ECU, an empty network name; emplace() after a run makes nothing.
TEST_CASE(simulation_backends_refuse_the_same_input)
{
    for (const bool onSilKit : {false, true})
    {
        auto sim = onSilKit ? std::make_unique<Simulation>(SilKitOptions{}) : std::make_unique<Simulation>();
        CHECK(throws_with<std::logic_error>([&] { sim->run_for(50ms); }, "without an ECU"));
        if (onSilKit)
        {
            CHECK(throws_with<std::logic_error>([&] { sim->run(); }, "without an ECU"));
        }
        CHECK(throws<std::invalid_argument>([&] { sim->add_ecu("SimulationController", 10ms); }));
        auto& ecu = sim->add_ecu("A", 10ms);
        CHECK(throws<std::invalid_argument>([&] { ecu.j1939(""); }));
        CHECK(throws<std::invalid_argument>([&] { ecu.can(""); }));
        int steps = 0;
        ecu.on_step([&steps](SimTime) { ++steps; });
        sim->run_for(30ms); // the refused run_for() did not count as the run
        CHECK_EQ(steps, 3);
        int made = 0;
        CHECK(throws<std::logic_error>([&] { ecu.emplace<Made>(made); }));
        CHECK_EQ(made, 0);
    }
    Simulation sim(SilKitOptions{.controller = false});
    CHECK(throws<std::invalid_argument>([&] { sim.add_ecu("SimulationController", 10ms); }));
    CHECK(throws_with<std::logic_error>([&] { sim.run(); }, "without an ECU"));
}

// 12: an application whose constructor throws: its exception propagates, and the Simulation
// cannot be used any more (what the constructor set up refers to the destroyed application).
TEST_CASE(simulation_is_unusable_after_an_application_threw)
{
    for (const bool onSilKit : {false, true})
    {
        auto sim = onSilKit ? std::make_unique<Simulation>(SilKitOptions{}) : std::make_unique<Simulation>();
        sim->add<Sender>("Sender", 10ms);
        CHECK(throws<std::invalid_argument>([&] { sim->add<Broken>("Broken", 10ms); }));
        CHECK(throws_with<std::logic_error>([&] { sim->add_ecu("Next", 10ms); }, "ECU Broken"));
        CHECK(throws_with<std::logic_error>([&] { sim->add<Receiver>("Next", 10ms); }, "ECU Broken"));
        CHECK(throws_with<std::logic_error>([&] { sim->run_for(50ms); }, "ECU Broken"));
        CHECK(throws_with<std::logic_error>([&] { sim->run(); }, "ECU Broken"));
    }
}

// 13: an ECU that ends the run of this process's controller with request_stop() is no failure.
TEST_CASE(simulation_run_ends_when_an_ecu_stops_it)
{
    Simulation sim(SilKitOptions{});
    auto& receiver = sim.add<Receiver>("Receiver", 5ms);
    auto& ecu = sim.add_ecu("Stopper", 10ms);
    sim.add<Sender>("Sender", 10ms);
    Peer& stopper = sim.peer("Stopper");
    std::vector<long long> steps;
    ecu.on_step([&steps, &stopper](SimTime now) {
        steps.push_back(ms(now));
        if (now == at(100ms))
        {
            stopper.request_stop("done");
        }
    });
    sim.run();
    CHECK(steps.size() >= 11u);
    CHECK((std::vector<long long>(steps.begin(), steps.begin() + 11) ==
           std::vector<long long>{0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100}));
    CHECK(before(receiver.seen, 100) == before(local_reference(), 100));
    CHECK(!stopper.failed());
    CHECK(sim.now() == SimTime{});
}

// 14: a participant of another process (here a Peer made by the test) that fails ends the run
// with SimulationError naming it, within seconds.
TEST_CASE(simulation_reports_a_failed_other_participant)
{
    Simulation sim(SilKitOptions{.other_participants = {"Other"}});
    sim.add<Sender>("Sender", 10ms);
    PeerOptions o;
    o.participant = "Other";
    o.registry_uri = sim.registry_uri();
    o.lifecycle = vehicle_sil::LifecycleMode::Coordinated;
    o.virtual_time = vehicle_sil::VirtualTimeOptions{10ms, std::nullopt, std::nullopt};
    Peer other(o);
    other.emplace<Failing>(other, at(50ms));
    std::exception_ptr error;
    std::string what;
    const auto start = std::chrono::steady_clock::now();
    {
        std::jthread participant([&] {
            try
            {
                other.start(30s);
            }
            catch (...)
            {
                error = std::current_exception();
            }
        });
        try
        {
            sim.run_for(10s);
        }
        catch (const SimulationError& e)
        {
            what = e.what();
        }
    }
    const auto took = std::chrono::steady_clock::now() - start;
    other.stop();
    CHECK(!error);
    CHECK(what.find("Other: left the simulation") == 0);
    CHECK(what.find("Sender") == std::string::npos);
    CHECK(took < 20s);
    CHECK(other.failed());
    CHECK(!sim.peer("Sender").failed());
}

// 15: a start that times out (a required participant never came): everything is stopped, then
// the start's exception propagates (not SimulationError); the simulation does not run again.
TEST_CASE(simulation_stops_everything_when_the_start_times_out)
{
    Simulation sim(SilKitOptions{.other_participants = {"Missing"}, .start_timeout = 500ms});
    auto& ecu = sim.add_ecu("A", 10ms);
    int steps = 0;
    ecu.on_step([&steps](SimTime) { ++steps; });
    bool simulationError = false;
    std::string what;
    try
    {
        sim.run_for(1s);
    }
    catch (const SimulationError&)
    {
        simulationError = true;
    }
    catch (const std::runtime_error& e)
    {
        what = e.what();
    }
    CHECK(!simulationError);
    CHECK(!what.empty());
    CHECK(sim.peer("A").runtime().stop_requested()); // stopped before the exception came out
    CHECK_EQ(steps, 0);
    CHECK(throws<std::logic_error>([&] { sim.run_for(1s); }));
}

// 16: on local buses, a failed ECU added through local() is a SimulationError too; local()
// reaches the ECUs' bus by its name.
TEST_CASE(simulation_local_covers_the_ecus_of_local)
{
    {
        Simulation sim;
        sim.add<Sender>("Sender", 10ms);
        auto& tester = sim.local().add_ecu("Tester", 10ms);
        tester.emplace<Failing>(tester, at(30ms));
        CHECK(throws_with<SimulationError>([&] { sim.run_for(100ms); }, "Tester: the model diverged"));
        CHECK(throws_with<SimulationError>([&] { sim.run_for(100ms); }, "Tester: the model diverged"));
    }
    {
        Simulation sim;
        auto& receiver = sim.add<Receiver>("Receiver", 10ms);
        can::Frame frame;
        frame.id = 0x18FF2040; // priority 6, kPgnValue, from 0x40
        frame.length = 8;
        frame.data[0] = 9;
        CHECK(sim.local().inject("CAN", at(0ms), frame) == can::SendResult::Accepted);
        sim.run_for(20ms);
        CHECK((receiver.seen == Records{{0, 9}}));
    }
}

// With one bus, local() needs no bus name: inject(time, frame) and add_j1939() use the ECUs' bus.
// With two, they throw std::logic_error.
TEST_CASE(simulation_local_without_a_bus_name_uses_the_only_bus)
{
    can::Frame frame;
    frame.id = 0x18FF2040; // priority 6, kPgnValue, from 0x40
    frame.length = 8;
    frame.data[0] = 9;
    {
        Simulation sim;
        auto& receiver = sim.add<Receiver>("Receiver", 10ms);
        CHECK(sim.local().inject(at(0ms), frame) == can::SendResult::Accepted);
        auto& tool = sim.local().add_j1939("Tool", 10ms);
        CHECK(&sim.local().network("Tool", "CAN") == &tool);
        sim.run_for(20ms);
        CHECK((receiver.seen == Records{{0, 9}}));
    }
    {
        Simulation sim;
        sim.add<Receiver>("Receiver", 10ms);
        sim.add<Receiver>("Other", 10ms, "CAN2");
        CHECK(throws_with<std::logic_error>([&] { sim.local().inject(at(0ms), frame); }, "\"CAN\", \"CAN2\""));
        CHECK(throws<std::logic_error>([&] { sim.local().add_j1939("Tool", 10ms); }));
    }
}

// The place to run chosen at run time: a std::optional<SilKitOptions>, empty for the local
// buses. Simulation sim; is local and Simulation sim(SilKitOptions{...}) is on SIL Kit, as
// before; the options are checked the same way.
TEST_CASE(simulation_place_can_be_chosen_at_run_time)
{
    Simulation byDefault;
    CHECK(byDefault.is_local());

    std::optional<SilKitOptions> silkit;
    Simulation local(silkit);
    CHECK(local.is_local());
    CHECK(throws<std::logic_error>([&] { static_cast<void>(local.registry_uri()); }));

    silkit.emplace();
    Simulation onSilKit(silkit);
    CHECK(!onSilKit.is_local());
    CHECK(onSilKit.registry_uri().rfind("silkit://", 0) == 0);
    CHECK(sender_and_receiver(onSilKit) == sender_and_receiver(local));

    Simulation direct(SilKitOptions{.controller = false});
    CHECK(!direct.is_local());
    silkit = SilKitOptions{.controller = false, .other_participants = {"X"}};
    CHECK(throws<std::invalid_argument>([&] { Simulation sim(silkit); }));
    CHECK(throws<std::invalid_argument>([&] { Simulation sim(*silkit); }));

    // A braced list without the type name is SilKitOptions. (Simulation sim{{}} does not compile:
    // the empty list fits both SilKitOptions and std::optional, so it is not quietly local.)
    Simulation braced({.registry_uri = "silkit://127.0.0.1:1", .controller = false});
    CHECK(!braced.is_local());
    CHECK(braced.registry_uri() == "silkit://127.0.0.1:1");
    Simulation none(std::nullopt);
    CHECK(none.is_local());
}

// --- SilKitOptions::j1939_nodes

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

/// The node that the same engine code adds, whichever ECU runs it.
j1939::Node& add_engine(Ecu& ecu)
{
    const j1939::Name name = j1939::Name{}.set_identity_number(0x1234).set_manufacturer_code(0x7F0).set_function(0x82);
    return ecu.j1939("VehicleCAN").add_node({0x00, name});
}

} // namespace

TEST_CASE(simulation_gives_j1939_nodes_to_the_ecu_they_name_only)
{
    // The same engine code twice on one network. As it is, both claim 0x00 with one NAME ...
    {
        Simulation sim(SilKitOptions{});
        j1939::Node& first = add_engine(sim.add_ecu("Engine1", 10ms));
        j1939::Node& second = add_engine(sim.add_ecu("Engine2", 10ms));
        sim.run_for(500ms);
        CHECK(first.address_state() == j1939::AddressState::CannotClaim);
        CHECK(second.address_state() == j1939::AddressState::CannotClaim);
    }
    // ... and with other values for the second one, each holds its address.
    {
        SilKitOptions options;
        // Written as docs/j1939-guide.md shows it.
        options.j1939_nodes["Engine2"] = {{"VehicleCAN", {.from = 0x00, .address = 0x01, .identity_number = 2}}};
        Simulation sim(options);
        j1939::Node& first = add_engine(sim.add_ecu("Engine1", 10ms));
        j1939::Node& second = add_engine(sim.add_ecu("Engine2", 10ms));
        CHECK_EQ(first.address(), 0x00);
        CHECK_EQ(first.name()->identity_number(), 0x1234u);
        CHECK_EQ(second.address(), 0x01);
        CHECK_EQ(second.coded_address(), 0x00);
        CHECK_EQ(second.name()->identity_number(), 2u);
        sim.run_for(500ms);
        CHECK(first.address_state() == j1939::AddressState::Claimed);
        CHECK(second.address_state() == j1939::AddressState::Claimed);
        CHECK_EQ(first.address(), 0x00);
        CHECK_EQ(second.address(), 0x01);
    }
}

TEST_CASE(simulation_refuses_j1939_nodes_for_no_ecu_and_for_no_node_before_it_starts)
{
    {
        SilKitOptions options;
        options.j1939_nodes = {{"Engine3", {node_entry("VehicleCAN", 0x00, 0x01)}}};
        Simulation sim(options);
        add_engine(sim.add_ecu("Engine1", 10ms));
        add_engine(sim.add_ecu("Engine2", 10ms));
        const std::string expected = "vehicle_sil::Simulation: SilKitOptions::j1939_nodes has entries for 'Engine3', which is "
                                     "not an ECU of this simulation (its ECUs: 'Engine1', 'Engine2')";
        same_text(refusal([&] { sim.run_for(100ms); }), expected);
        same_text(refusal([&] { sim.run(); }), expected);
        // Nothing was started: the ECU can still be added, and then the simulation runs.
        j1939::Node& third = add_engine(sim.add_ecu("Engine3", 10ms));
        CHECK_EQ(third.address(), 0x01);
        sim.run_for(100ms);
    }
    {
        SilKitOptions options;
        options.j1939_nodes = {{"Engine2", {node_entry("VehicleCAN", 0x10, 0x01)}}};
        Simulation sim(options);
        add_engine(sim.add_ecu("Engine1", 10ms));
        add_engine(sim.add_ecu("Engine2", 10ms));
        same_text(refusal([&] { sim.run_for(100ms); }),
                  "vehicle_sil::Peer \"Engine2\": PeerOptions::j1939_nodes has entries that no node took "
                  "(VehicleCAN=from:0x10,address:0x01: no node at 0x10 in the code there; its nodes there: 0x00): correct "
                  "or remove them; nodes added after start() keep the values in their code");
    }
    // An entry that no node took is refused before anything is started as well: the same
    // refusal again, and once a node takes the entry, the simulation runs.
    {
        SilKitOptions options;
        options.j1939_nodes = {{"Engine2", {node_entry("VehicleCAN", 0x10, 0x11)}}};
        Simulation sim(options);
        add_engine(sim.add_ecu("Engine1", 10ms));
        Ecu& engine2 = sim.add_ecu("Engine2", 10ms);
        const j1939::Name name = j1939::Name{}.set_identity_number(0x2345).set_manufacturer_code(0x7F0).set_function(0x82);
        auto& channel = engine2.j1939("VehicleCAN");
        channel.add_node({0x20, j1939::Name{name}.set_identity_number(0x2346)});
        const std::string expected = "PeerOptions::j1939_nodes has entries that no node took";
        CHECK(throws_with<std::invalid_argument>([&] { sim.run_for(100ms); }, expected));
        CHECK(throws_with<std::invalid_argument>([&] { sim.run_for(100ms); }, expected));
        CHECK(throws_with<std::invalid_argument>([&] { sim.run(); }, expected));
        j1939::Node& taken = channel.add_node({0x10, name});
        CHECK_EQ(taken.address(), 0x11);
        sim.run_for(100ms);
    }
    // What the entries of one ECU cannot be is refused when the ECU is added.
    {
        SilKitOptions options;
        options.j1939_nodes = {{"Engine2", {node_entry("", 0x00, 0x01)}}};
        Simulation sim(options);
        sim.add_ecu("Engine1", 10ms);
        CHECK(throws_with<std::invalid_argument>([&] { sim.add_ecu("Engine2", 10ms); }, "j1939_nodes has an entry with an empty network name"));
    }
}

TEST_CASE(ecu_networks_refuse_node_overrides_of_the_code_on_the_local_buses_too)
{
    j1939::NetworkOptions own;
    own.node_overrides.push_back(node_entry("", 0x00, 0x02).node);
    const std::string refused =
        " was given NetworkOptions::node_overrides, which is for a j1939::Network that a program makes itself: an ECU "
        "sets the values of its nodes in add_node(), and a simulation changes them with j1939_nodes "
        "(PeerOptions::j1939_nodes, --j1939-node)";
    Simulation sim;
    Ecu& ecu = sim.add_ecu("Engine", 10ms);
    same_text(refusal([&] { ecu.j1939("CAN", own); }), "vehicle_sil::Ecu: j1939(\"CAN\")" + refused);
    same_text(refusal([&] { sim.local().add_j1939("Tool", 10ms, own); }),
              "vehicle_sil::Ecu: LocalBench::add_j1939(\"Tool\")" + refused);
    // Nothing was made: the names are free.
    CHECK_EQ(ecu.j1939("CAN").add_node({0x00}).address(), 0x00);
    CHECK_EQ(sim.local().add_j1939("Tool", 10ms).add_node({0x01}).address(), 0x01);
    // On SIL Kit as well.
    Simulation silkit(SilKitOptions{});
    same_text(refusal([&] { silkit.add_ecu("Engine", 10ms).j1939("CAN", own); }), "vehicle_sil::Ecu: j1939(\"CAN\")" + refused);
}

namespace {

std::string format_can_tx(SimTime step, const can::TransmitEvent& ev)
{
    return std::to_string(vehicle_sil::to_ns(step)) + " tx " +
           (ev.kind == can::TransmitEvent::Kind::Completed ? "ok " : "fail ") + "tok=" + std::to_string(ev.token) +
           " id=" + std::to_string(ev.id) + " send=" + std::to_string(vehicle_sil::to_ns(ev.send_time)) +
           " time=" + std::to_string(vehicle_sil::to_ns(ev.time));
}

std::string format_can_rx(SimTime step, const can::TimedFrame& f)
{
    return std::to_string(vehicle_sil::to_ns(step)) + " rx id=" + std::to_string(f.frame.id) +
           " b0=" + std::to_string(f.frame.data[0]) + " time=" + std::to_string(vehicle_sil::to_ns(f.time));
}

/// Same-ID/same-payload burst ECU that tracks exact step boundaries without needing begin():
/// process() runs right before on_step(now), so buffering callbacks until on_step(now) tags every
/// callback with its exact step `now` while still checking ordering in real time during process().
class CanTxParitySender
{
public:
    explicit CanTxParitySender(Ecu& ecu, std::uint32_t port_bitrate = 0) :
      raw(ecu.can("CAN", can::RawChannelOptions{.send_capacity = 8,
                                                .port_transmit_queue_capacity = 3,
                                                .port_bitrate = port_bitrate}))
    {
        CHECK(raw.transmit_capabilities() == can::TransmitCapabilities::Correlated);
        raw.on_transmit([this](const can::TransmitEvent& ev) {
            CHECK(!in_on_step_); // never inside send()/on_step()
            CHECK(!saw_rx_since_last_step_); // on_transmit strictly before on_frame
            step_tx_.push_back(ev);
        });
        raw.on_frame([this](const can::TimedFrame& f) {
            CHECK(!in_on_step_);
            saw_rx_since_last_step_ = true;
            step_rx_.push_back(f);
        });
        ecu.on_step([this](SimTime now) {
            in_on_step_ = true;
            for (const auto& ev : step_tx_)
            {
                CHECK(now > ev.send_time);
                log.push_back(format_can_tx(now, ev));
                tx_events.push_back(ev);
            }
            for (const auto& f : step_rx_)
            {
                log.push_back(format_can_rx(now, f));
            }
            step_tx_.clear();
            step_rx_.clear();
            saw_rx_since_last_step_ = false;

            const can::Frame burst = standard(0x200, 0xAA);
            if (now == at(0ms))
            {
                // 5 identical-ID/identical-payload frames; port_transmit_queue_capacity = 3 ->
                // tokens 0, 1, 2 accepted; tokens 3, 4 hit QueueFull in flush() -> Failed at 0ms.
                for (std::uint64_t tok = 0; tok < 5; ++tok)
                {
                    CHECK(raw.send(burst, tok) == can::RawSendStatus::Ok);
                }
            }
            else if (now == at(10ms))
            {
                // Second burst reusing token 0 plus distinct tokens while peer arbitrates.
                const can::Frame burst2 = standard(0x300, 0xBB);
                CHECK(raw.send(burst2, 0) == can::RawSendStatus::Ok);
                CHECK(raw.send(burst2, 100) == can::RawSendStatus::Ok);
                CHECK(raw.send(burst2, 200) == can::RawSendStatus::Ok);
            }
            in_on_step_ = false;
        });
    }

    can::RawChannel& raw;
    std::vector<std::string> log;
    std::vector<can::TransmitEvent> tx_events;

private:
    std::vector<can::TransmitEvent> step_tx_;
    std::vector<can::TimedFrame> step_rx_;
    bool saw_rx_since_last_step_ = false;
    bool in_on_step_ = false;
};

class CanTxParityPeer
{
public:
    explicit CanTxParityPeer(Ecu& ecu) : raw(ecu.can("CAN"))
    {
        CHECK(raw.transmit_capabilities() == can::TransmitCapabilities::Correlated);
        raw.on_transmit([this](const can::TransmitEvent& ev) {
            CHECK(!in_on_step_);
            CHECK(!saw_rx_since_last_step_);
            step_tx_.push_back(ev);
        });
        raw.on_frame([this](const can::TimedFrame& f) {
            CHECK(!in_on_step_);
            saw_rx_since_last_step_ = true;
            step_rx_.push_back(f);
        });
        ecu.on_step([this](SimTime now) {
            in_on_step_ = true;
            for (const auto& ev : step_tx_)
            {
                CHECK(now > ev.send_time);
                log.push_back(format_can_tx(now, ev));
            }
            for (const auto& f : step_rx_)
            {
                log.push_back(format_can_rx(now, f));
            }
            step_tx_.clear();
            step_rx_.clear();
            saw_rx_since_last_step_ = false;

            if (now == at(0ms))
            {
                CHECK(raw.send(standard(0x100, 0x11), 0) == can::RawSendStatus::Ok);
            }
            else if (now == at(10ms))
            {
                CHECK(raw.send(standard(0x100, 0x22), 42) == can::RawSendStatus::Ok);
            }
            in_on_step_ = false;
        });
    }

    can::RawChannel& raw;
    std::vector<std::string> log;

private:
    std::vector<can::TransmitEvent> step_tx_;
    std::vector<can::TimedFrame> step_rx_;
    bool saw_rx_since_last_step_ = false;
    bool in_on_step_ = false;
};

struct CanParityResult
{
    std::vector<std::string> sender_log;
    std::vector<std::string> peer_log;
    std::vector<can::TransmitEvent> sender_tx;
    can::RawChannelStatistics sender_stats;
    can::RawChannelStatistics peer_stats;
};

} // namespace

// Pair 1 (CAN): LocalBench timing-less <-> SIL Kit Trivial Simulation transmit-completion parity.
TEST_CASE(simulation_can_tx_completion_parity_locally_and_on_silkit)
{
    const auto run = [](std::optional<SilKitOptions> silkit) {
        Simulation sim(silkit);
        auto& sender = sim.add<CanTxParitySender>("Sender", 10ms);
        auto& peer = sim.add<CanTxParityPeer>("Peer", 10ms);
        sim.run_for(40ms);
        return CanParityResult{sender.log, peer.log, sender.tx_events, sender.raw.statistics(), peer.raw.statistics()};
    };
    const CanParityResult local = run(std::nullopt);
    const CanParityResult silkit = run(SilKitOptions{});

    // At t=0ms: tokens 0, 1, 2 accepted (Completed at 0ms), tokens 3, 4 hit QueueFull (Failed at 0ms),
    // all delivered in step 10ms in exact send order before peer's RX frame!
    // At t=10ms: tokens 0, 100, 200 accepted (Completed at 10ms), delivered in step 20ms.
    CHECK_EQ(local.sender_tx.size(), 8u);
    CHECK(local.sender_tx[0] == (can::TransmitEvent{can::TransmitEvent::Kind::Completed, 0, 0x200, at(0ms), at(0ms)}));
    CHECK(local.sender_tx[1] == (can::TransmitEvent{can::TransmitEvent::Kind::Completed, 1, 0x200, at(0ms), at(0ms)}));
    CHECK(local.sender_tx[2] == (can::TransmitEvent{can::TransmitEvent::Kind::Completed, 2, 0x200, at(0ms), at(0ms)}));
    CHECK(local.sender_tx[3] == (can::TransmitEvent{can::TransmitEvent::Kind::Failed, 3, 0x200, at(0ms), at(0ms)}));
    CHECK(local.sender_tx[4] == (can::TransmitEvent{can::TransmitEvent::Kind::Failed, 4, 0x200, at(0ms), at(0ms)}));
    CHECK(local.sender_tx[5] == (can::TransmitEvent{can::TransmitEvent::Kind::Completed, 0, 0x300, at(10ms), at(10ms)}));
    CHECK(local.sender_tx[6] == (can::TransmitEvent{can::TransmitEvent::Kind::Completed, 100, 0x300, at(10ms), at(10ms)}));
    CHECK(local.sender_tx[7] == (can::TransmitEvent{can::TransmitEvent::Kind::Completed, 200, 0x300, at(10ms), at(10ms)}));

    CHECK_EQ(local.sender_stats.frames_sent, 6u);
    CHECK_EQ(local.sender_stats.frames_dropped, 2u);
    CHECK_EQ(local.sender_stats.transmit_completed, 6u);
    CHECK_EQ(local.sender_stats.transmit_failed, 2u);
    CHECK_EQ(local.sender_stats.outstanding, 0u);
    CHECK_EQ(local.peer_stats.outstanding, 0u);

    CHECK(silkit.sender_tx == local.sender_tx);
    CHECK(silkit.sender_log == local.sender_log);
    CHECK(silkit.peer_log == local.peer_log);
    CHECK_EQ(silkit.sender_stats.outstanding, 0u);
    CHECK_EQ(silkit.peer_stats.outstanding, 0u);
}

// Pair 2 (CAN): timing-enabled VirtualCanBus (LocalBench) <-> SIL Kit + can_netsim (Simulation).
TEST_CASE(simulation_can_tx_completion_parity_timed_local_bench_and_netsim)
{
    constexpr std::uint32_t kBitrate = 250'000;
    constexpr std::size_t kBusQueue = 64;
    constexpr SimDuration kSimStep = 1ms;

    // Backend 1: LocalBench with timing-enabled VirtualCanBus.
    CanParityResult local;
    {
        can::VirtualCanBusOptions busOptions;
        busOptions.timing = can::VirtualCanBusTiming{kBitrate, kBusQueue, kSimStep};
        vehicle_sil::LocalBench bench(busOptions);
        auto& senderEcu = bench.add_ecu("Sender", 10ms);
        auto& sender = senderEcu.emplace<CanTxParitySender>(senderEcu, kBitrate);
        auto& peerEcu = bench.add_ecu("Peer", 10ms);
        auto& peer = peerEcu.emplace<CanTxParityPeer>(peerEcu);
        bench.run_for(40ms);
        local = {sender.log, peer.log, sender.tx_events, sender.raw.statistics(), peer.raw.statistics()};
    }

    // With bus timing: at t=0ms, tokens 3 & 4 fail in flush() at time=0ms, while accepted tokens
    // 0, 1, 2 finish transmitting at tx.end > 1ms -> out-of-order failure (3, 4 at 0ms) strictly
    // precedes completions (0, 1, 2 at tx.end > 1ms)!
    CHECK_EQ(local.sender_tx.size(), 8u);
    CHECK(local.sender_tx[0] == (can::TransmitEvent{can::TransmitEvent::Kind::Failed, 3, 0x200, at(0ms), at(0ms)}));
    CHECK(local.sender_tx[1] == (can::TransmitEvent{can::TransmitEvent::Kind::Failed, 4, 0x200, at(0ms), at(0ms)}));
    CHECK(local.sender_tx[2].kind == can::TransmitEvent::Kind::Completed && local.sender_tx[2].token == 0 &&
          local.sender_tx[2].send_time == at(0ms) && local.sender_tx[2].time > at(1ms));
    CHECK(local.sender_tx[3].kind == can::TransmitEvent::Kind::Completed && local.sender_tx[3].token == 1 &&
          local.sender_tx[3].time > local.sender_tx[2].time);
    CHECK(local.sender_tx[4].kind == can::TransmitEvent::Kind::Completed && local.sender_tx[4].token == 2 &&
          local.sender_tx[4].time > local.sender_tx[3].time);
    CHECK(local.sender_tx[5].kind == can::TransmitEvent::Kind::Completed && local.sender_tx[5].token == 0 &&
          local.sender_tx[5].send_time == at(10ms) && local.sender_tx[5].time > at(11ms));
    CHECK(local.sender_tx[6].kind == can::TransmitEvent::Kind::Completed && local.sender_tx[6].token == 100 &&
          local.sender_tx[6].time > local.sender_tx[5].time);
    CHECK(local.sender_tx[7].kind == can::TransmitEvent::Kind::Completed && local.sender_tx[7].token == 200 &&
          local.sender_tx[7].time > local.sender_tx[6].time);
    CHECK_EQ(local.sender_stats.outstanding, 0u);
    CHECK_EQ(local.peer_stats.outstanding, 0u);

#ifdef VEHICLE_SIL_HAS_CAN_NETSIM
    // Backend 2: Simulation on SIL Kit + CanBusSimulator.
    // Leave CanBusSimulatorOptions::default_bitrate at its default (500'000) so parity at kBitrate (250'000)
    // proves Ecu::can()'s RawChannelOptions::port_bitrate configures the network simulator end-to-end.
    CanParityResult netsim;
    {
        Simulation sim(SilKitOptions{.other_participants = {"CanNetSim"}});
        auto& sender = sim.add<CanTxParitySender>("Sender", 10ms, kBitrate);
        auto& peer = sim.add<CanTxParityPeer>("Peer", 10ms);

        vehicle_sil::ParticipantRuntimeOptions simOpts;
        simOpts.participant_name = "CanNetSim";
        simOpts.registry_uri = sim.registry_uri();
        simOpts.lifecycle_mode = vehicle_sil::LifecycleMode::Coordinated;
        simOpts.virtual_time = vehicle_sil::VirtualTimeOptions{kSimStep, std::nullopt, std::nullopt};
        vehicle_sil::ParticipantRuntime simRuntime(simOpts);
        can::CanBusSimulator simulator(simRuntime.participant(), {"CAN"},
                                       can::CanBusSimulatorOptions{.transmit_queue_capacity = kBusQueue});
        simRuntime.set_step_handler([&simulator](SimTime now, SimDuration step) { simulator.step(now, step); });

        std::exception_ptr netSimError;
        {
            std::jthread simThread([&] {
                try
                {
                    simRuntime.start(30s);
                    static_cast<void>(simRuntime.wait_until_finished(scaled_timeout(60s)));
                }
                catch (...)
                {
                    netSimError = std::current_exception();
                }
            });
            sim.run_for(40ms);
        }
        simRuntime.stop("test cleanup");
        CHECK(!netSimError);
        CHECK_EQ(simulator.statistics("CAN").bitrate, kBitrate);
        netsim = {sender.log, peer.log, sender.tx_events, sender.raw.statistics(), peer.raw.statistics()};
    }

    CHECK(netsim.sender_tx == local.sender_tx);
    CHECK(netsim.sender_log == local.sender_log);
    CHECK(netsim.peer_log == local.peer_log);
    CHECK_EQ(netsim.sender_stats.outstanding, 0u);
    CHECK_EQ(netsim.peer_stats.outstanding, 0u);
#endif
}

// Pair 2 cross-step-boundary parity regression: at 125 kbps with 1 ms ECU & simulator steps and
// port_transmit_queue_capacity = 1 / port_event_capacity = 1, an 8-byte extended frame sent at
// t = 0 ms starts at 1 ms and finishes on the wire after 2 ms (tx.end > 2 ms). Sends at t = 1 ms
// (while queued) and t = 2 ms (while on the wire after CanBusModel pop) must both hit port
// QueueFull on LocalBench AND on SIL Kit + CanBusSimulator, with zero port_event_overflows and
// identical TransmitEvent order, timestamps, and tokens.
TEST_CASE(simulation_can_cross_step_tx_queue_limit_parity_timed_local_and_netsim)
{
    constexpr std::uint32_t kSlowBitrate = 125'000;
    constexpr std::size_t kBusQueue = 64;
    constexpr SimDuration kStep = 1ms;
    constexpr std::uint32_t kExtId = 0x18FF1080u;

    const auto make_ext_frame = [] {
        can::Frame f;
        f.id = kExtId;
        f.format = can::IdFormat::Extended;
        f.length = 8;
        f.data = {0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88};
        return f;
    };

    class CrossStepSender
    {
    public:
        CrossStepSender(Ecu& ecu, can::Frame frame) :
          raw(ecu.can("CAN", can::RawChannelOptions{.send_capacity = 4,
                                                    .port_event_capacity = 1,
                                                    .port_transmit_queue_capacity = 1,
                                                    .port_bitrate = kSlowBitrate})),
          frame_(frame)
        {
            CHECK(raw.transmit_capabilities() == can::TransmitCapabilities::Correlated);
            raw.on_transmit([this](const can::TransmitEvent& ev) { tx_events.push_back(ev); });
            ecu.on_step([this](SimTime now) {
                if (now == at(0ms))
                {
                    CHECK(raw.send(frame_, 0) == can::RawSendStatus::Ok);
                }
                else if (now == at(1ms))
                {
                    // Frame 0 is queued (not yet started): must hit port QueueFull.
                    CHECK(raw.send(frame_, 1) == can::RawSendStatus::Ok);
                }
                else if (now == at(2ms))
                {
                    // Frame 0 started at 1 ms and ends at > 2 ms (on the wire, popped from CanBusModel):
                    // must still hit port QueueFull because outstanding == 1.
                    CHECK(raw.send(frame_, 2) == can::RawSendStatus::Ok);
                }
                else if (now == at(3ms))
                {
                    // Frame 0 completed before 3 ms (outstanding == 0): must be accepted.
                    CHECK(raw.send(frame_, 3) == can::RawSendStatus::Ok);
                }
            });
        }

        can::RawChannel& raw;
        std::vector<can::TransmitEvent> tx_events;

    private:
        can::Frame frame_;
    };

    struct CrossStepResult
    {
        std::vector<can::TransmitEvent> tx;
        can::RawChannelStatistics stats;
    };

    const can::Frame frame = make_ext_frame();

    // Backend 1: LocalBench with timing-enabled VirtualCanBus.
    CrossStepResult local;
    {
        can::VirtualCanBusOptions busOptions;
        busOptions.timing = can::VirtualCanBusTiming{kSlowBitrate, kBusQueue, kStep};
        vehicle_sil::LocalBench bench(busOptions);
        auto& ecu = bench.add_ecu("Sender", kStep);
        auto& sender = ecu.emplace<CrossStepSender>(ecu, frame);
        bench.run_for(8ms);
        local = {sender.tx_events, sender.raw.statistics()};
    }

    CHECK_EQ(local.tx.size(), 4u);
    CHECK(local.tx[0] == (can::TransmitEvent{can::TransmitEvent::Kind::Failed, 1, kExtId, at(1ms), at(1ms)}));
    CHECK(local.tx[1] == (can::TransmitEvent{can::TransmitEvent::Kind::Failed, 2, kExtId, at(2ms), at(2ms)}));
    CHECK(local.tx[2].kind == can::TransmitEvent::Kind::Completed && local.tx[2].token == 0 &&
          local.tx[2].id == kExtId && local.tx[2].send_time == at(0ms) && local.tx[2].time > at(2ms) &&
          local.tx[2].time < at(3ms));
    CHECK(local.tx[3].kind == can::TransmitEvent::Kind::Completed && local.tx[3].token == 3 &&
          local.tx[3].id == kExtId && local.tx[3].send_time == at(3ms) && local.tx[3].time > at(5ms) &&
          local.tx[3].time < at(6ms));
    CHECK_EQ(local.stats.frames_sent, 2u);
    CHECK_EQ(local.stats.frames_dropped, 2u);
    CHECK_EQ(local.stats.transmit_completed, 2u);
    CHECK_EQ(local.stats.transmit_failed, 2u);
    CHECK_EQ(local.stats.port_event_overflows, 0u);
    CHECK_EQ(local.stats.transmit_event_overflows, 0u);
    CHECK_EQ(local.stats.outstanding, 0u);

#ifdef VEHICLE_SIL_HAS_CAN_NETSIM
    // Backend 2: Simulation on SIL Kit + CanBusSimulator.
    CrossStepResult netsim;
    {
        Simulation sim(SilKitOptions{.other_participants = {"CanNetSim"}});
        auto& sender = sim.add<CrossStepSender>("Sender", kStep, frame);

        vehicle_sil::ParticipantRuntimeOptions simOpts;
        simOpts.participant_name = "CanNetSim";
        simOpts.registry_uri = sim.registry_uri();
        simOpts.lifecycle_mode = vehicle_sil::LifecycleMode::Coordinated;
        simOpts.virtual_time = vehicle_sil::VirtualTimeOptions{kStep, std::nullopt, std::nullopt};
        vehicle_sil::ParticipantRuntime simRuntime(simOpts);
        can::CanBusSimulator simulator(simRuntime.participant(), {"CAN"},
                                       can::CanBusSimulatorOptions{.transmit_queue_capacity = kBusQueue});
        simRuntime.set_step_handler([&simulator](SimTime now, SimDuration step) { simulator.step(now, step); });

        std::exception_ptr netSimError;
        {
            std::jthread simThread([&] {
                try
                {
                    simRuntime.start(30s);
                    static_cast<void>(simRuntime.wait_until_finished(scaled_timeout(60s)));
                }
                catch (...)
                {
                    netSimError = std::current_exception();
                }
            });
            sim.run_for(8ms);
        }
        simRuntime.stop("test cleanup");
        CHECK(!netSimError);
        CHECK_EQ(simulator.statistics("CAN").bitrate, kSlowBitrate);
        netsim = {sender.tx_events, sender.raw.statistics()};
    }

    CHECK(netsim.tx == local.tx);
    CHECK_EQ(netsim.stats.frames_sent, 2u);
    CHECK_EQ(netsim.stats.frames_dropped, 2u);
    CHECK_EQ(netsim.stats.transmit_completed, 2u);
    CHECK_EQ(netsim.stats.transmit_failed, 2u);
    CHECK_EQ(netsim.stats.port_event_overflows, 0u);
    CHECK_EQ(netsim.stats.transmit_event_overflows, 0u);
    CHECK_EQ(netsim.stats.outstanding, 0u);
#endif
}

// Shutdown with outstanding > 0: stopping while frames are unacknowledged leaves outstanding
// observable on both CAN RawChannel and Ethernet Channel across LocalBench and SIL Kit.
TEST_CASE(simulation_shutdown_leaves_outstanding_observable_for_can_and_ethernet)
{
    for (const bool onSilKit : {false, true})
    {
        Simulation sim(onSilKit ? std::optional<SilKitOptions>(SilKitOptions{}) : std::nullopt);
        Ecu& ecu = sim.add_ecu("LastStep", 10ms);
        auto& raw = ecu.can("CAN");
        auto& ethCh = ecu.ethernet("ETH");
        CHECK(raw.transmit_capabilities() == can::TransmitCapabilities::Correlated);
        CHECK(ethCh.transmit_capabilities() == vehicle_sil::eth::TransmitCapabilities::Correlated);
        ecu.on_step([&raw, &ethCh](SimTime now) {
            if (now == at(20ms))
            {
                // Final step of a 30ms run: acknowledgements are stamped 20ms and never released.
                std::array<std::uint8_t, 60> ethBytes{};
                ethBytes.fill(0xAA);
                for (std::uint64_t tok = 0; tok < 3; ++tok)
                {
                    CHECK(raw.send(standard(0x123, static_cast<std::uint8_t>(tok)), tok) == can::RawSendStatus::Ok);
                    CHECK(ethCh.send(ethBytes, tok) == vehicle_sil::eth::SendStatus::Ok);
                }
            }
        });
        sim.run_for(30ms);
        CHECK_EQ(raw.statistics().frames_sent, 3u);
        CHECK_EQ(raw.statistics().transmit_completed, 0u);
        CHECK_EQ(raw.statistics().outstanding, 3u);
        CHECK_EQ(ethCh.statistics().frames_sent, 3u);
        CHECK_EQ(ethCh.statistics().transmit_completed, 0u);
        CHECK_EQ(ethCh.statistics().outstanding, 3u);
    }

    // LocalBench pre-bus validation: invalid RawChannelOptions leaves no bus behind.
    {
        vehicle_sil::LocalBench bench;
        Ecu& ecu = bench.add_ecu("Check", 10ms);
        CHECK(throws<std::invalid_argument>([&] {
            static_cast<void>(ecu.can("NO_BUS", can::RawChannelOptions{.port_event_capacity = 4,
                                                                       .port_transmit_queue_capacity = 8}));
        }));
        CHECK(throws<std::out_of_range>([&] { static_cast<void>(bench.bus("NO_BUS")); }));
        // The name is still free (can even be used for another bus kind).
        static_cast<void>(ecu.ethernet("NO_BUS"));
    }
}
