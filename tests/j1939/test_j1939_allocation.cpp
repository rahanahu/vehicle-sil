// SPDX-License-Identifier: MIT
//
// The J1939 stack does not allocate memory in steady-state steps: receiving, handling,
// answering requests, sending, local loopback and timers. This executable counts every
// allocation of the process (allocation_counter.hpp), so it is built on its own.
#include "allocation_counter.hpp"
#include "codec_test_messages.hpp"
#include "j1939_bench.hpp"
#include "j1939_transport_util.hpp"
#include "network_test_access.hpp"
#include "test_harness.hpp"

#include "frame_seat.hpp"

#include "vehicle_sil/step/step_driver.hpp"
#include "vehicle_sil/j1939/broadcast_suppression.hpp"
#include "vehicle_sil/j1939/codec_node.hpp"
#include "vehicle_sil/j1939/diagnostics.hpp"
#include "vehicle_sil/j1939/address_commander.hpp"
#include "vehicle_sil/j1939/identification.hpp"
#include "vehicle_sil/j1939/listener.hpp"
#include "vehicle_sil/j1939/monitor.hpp"
#include "vehicle_sil/j1939/network.hpp"
#include "vehicle_sil/j1939/observer.hpp"
#include "vehicle_sil/j1939/periodic_sender.hpp"
#include "vehicle_sil/j1939/exchange.hpp"
#include "vehicle_sil/j1939/requester.hpp"
#include "vehicle_sil/j1939/toolbox.hpp"
#include "vehicle_sil/j1939/transfer_sniffer.hpp"

#include <array>
#include <optional>
#include <span>
#include <string>
#include <vector>

using vehicle_sil::j1939::detail::NetworkTestAccess;

using namespace vehicle_sil::unit::j1939;
using vehicle_sil::SimTime;
using vehicle_sil::j1939::AckCode;
using vehicle_sil::j1939::Message;
using vehicle_sil::j1939::Node;
using vehicle_sil::j1939::RequestContext;
using vehicle_sil::j1939::SendStatus;
using vehicle_sil::j1939::TimerKind;
using vehicle_sil::j1939::TimerTarget;

namespace {

/// Restarts itself every 7 ms and sends a frame.
struct PeriodicTimer final : TimerTarget
{
    vehicle_sil::j1939::Network* network = nullptr;
    Node* node = nullptr;
    SimTime next{};
    void on_timer(std::uint32_t tag) override
    {
        const std::array<std::uint8_t, 2> data{static_cast<std::uint8_t>(tag), 0x55};
        CHECK(node->send(Pgn{0xFF20}, data) == SendStatus::Ok);
        next += std::chrono::milliseconds(7);
        NetworkTestAccess::timers(*network).start(TimerKind::Scheduled, next, *this, tag + 1);
    }
};

} // namespace

TEST_CASE(steady_state_steps_do_not_allocate)
{
    Bench bench;
    Node& a = bench.add_node(0x80);
    Node& b = bench.add_node(0x81);
    std::size_t messages = 0;
    std::size_t bytes = 0;
    a.on_any_message([&](const Message& m) {
        ++messages;
        bytes += m.data.size();
    });
    b.on_message(Pgn{kPgnPropB}, [&](const Message& m) {
        // Answer every broadcast from the tester with a frame to it.
        if (m.source == 0x90)
        {
            const std::array<std::uint8_t, 1> one{m.data.empty() ? std::uint8_t{0} : m.data[0]};
            CHECK(b.send(Pgn{kPgnPropA}, one, 0x90, 3) == SendStatus::Ok);
        }
    });
    a.on_request(Pgn{kPgnPropB}, [](RequestContext& c) {
        const std::array<std::uint8_t, 8> data{1, 2, 3, 4, 5, 6, 7, 8};
        CHECK(c.respond(data) == SendStatus::Ok);
    });
    b.on_any_request([](RequestContext& c) { c.acknowledge(AckCode::CannotRespond); });
    bench.app = [&](SimTime now) {
        const std::array<std::uint8_t, 3> data{static_cast<std::uint8_t>(vehicle_sil::to_ns(now) / 1000000), 1, 2};
        CHECK(a.send(Pgn{kPgnPropB}, data) == SendStatus::Ok);
        CHECK(a.request(Pgn{0xFEF1}, 0x81) == SendStatus::Ok);
    };
    PeriodicTimer timer;
    timer.network = &bench.network;
    timer.node = &b;
    timer.next = at(std::chrono::milliseconds(5));
    NetworkTestAccess::timers(bench.network).start(TimerKind::Scheduled, timer.next, timer, 1);

    const auto inject_traffic = [&] {
        const SimTime t = bench.next_time();
        bench.inject(t, frame(6, kPgnPropB, 0x90, kGlobal, {9, 8, 7}));
        bench.inject(t, frame(6, kPgnRequest, 0x90, 0x80, request(kPgnPropB)));
        bench.inject(t, frame(6, kPgnRequest, 0x90, 0x81, request(0xFEF1)));
        bench.inject(t, frame(6, kPgnRequest, 0x90, 0x80, request(0xFEF2)));
        bench.inject(t, frame(3, kPgnPropA, 0x91, 0x80, {1}));
        bench.inject(t, frame(3, kPgnPropA, 0x92, 0x55, {1})); // to nobody here
    };

    // Warm up: the first steps may grow what the test itself uses.
    for (int i = 0; i < 5; ++i)
    {
        inject_traffic();
        bench.step();
        static_cast<void>(bench.take_sent());
    }
    std::size_t counted = 0;
    for (int i = 0; i < 50; ++i)
    {
        inject_traffic();
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK(messages > 200u);
    CHECK(bytes > 0u);
    CHECK_EQ(bench.network.statistics().receive_overflows, 0u);
    CHECK_EQ(bench.network.statistics().control_frames_dropped, 0u);
}

namespace {

/// Counts what the seat is told (no allocation).
struct CountingSeat final : vehicle_sil::j1939::detail::FrameSeat
{
    void on_frame(SimTime, const vehicle_sil::can::Frame& frame, bool local) override
    {
        ++frames;
        local_frames += local ? 1u : 0u;
        bytes += frame.length;
    }
    void on_message(const Message& message, bool) override
    {
        ++messages;
        bytes += message.data.size();
    }
    void on_step_end(SimTime) override { ++step_ends; }
    struct Counts
    {
        std::size_t frames, local_frames, messages, step_ends;
    };
    [[nodiscard]] Counts counts() const noexcept { return {frames, local_frames, messages, step_ends}; }
    std::size_t frames = 0;
    std::size_t local_frames = 0;
    std::size_t messages = 0;
    std::size_t step_ends = 0;
    std::size_t bytes = 0;
};

} // namespace

TEST_CASE(steady_state_steps_with_the_listeners_seat_taken_do_not_allocate)
{
    // The seat is empty in every other case of this file. Taken, the engine tells it about each
    // frame, each message and each step without allocating.
    Bench bench;
    Node& a = bench.add_node(0x80);
    Node& b = bench.add_node(0x81);
    std::size_t handled = 0;
    a.on_any_message([&](const Message&) { ++handled; });
    b.on_any_message([&](const Message&) { ++handled; });
    std::array<std::uint8_t, 40> big{};
    bench.app = [&](SimTime now) {
        const std::array<std::uint8_t, 3> data{static_cast<std::uint8_t>(vehicle_sil::to_ns(now) / 1000000), 1, 2};
        CHECK(a.send(Pgn{kPgnPropB}, data) == SendStatus::Ok);
        if (vehicle_sil::to_ns(now) % 500000000 == 0) // a broadcast now and then: transport frames, looped back
        {
            CHECK(b.send(Pgn{0xFF30}, big) == SendStatus::Ok);
        }
    };
    CountingSeat seat;
    NetworkTestAccess::set_seat(bench.network, &seat);
    const auto inject_traffic = [&] {
        const SimTime t = bench.next_time();
        bench.inject(t, frame(6, kPgnPropB, 0x90, kGlobal, {9, 8, 7}));
        bench.inject(t, frame(3, kPgnPropA, 0x91, 0x80, {1}));
        bench.inject(t, frame(3, kPgnPropA, 0x92, 0x55, {1})); // to nobody here
    };
    for (int i = 0; i < 5; ++i)
    {
        inject_traffic();
        bench.step();
        static_cast<void>(bench.take_sent());
    }
    const CountingSeat::Counts before = seat.counts();
    std::size_t counted = 0;
    constexpr std::size_t kSteps = 120;
    for (std::size_t i = 0; i < kSteps; ++i)
    {
        inject_traffic();
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK_EQ(seat.step_ends - before.step_ends, kSteps);
    CHECK(seat.frames - before.frames >= 4 * kSteps); // three from outside and the node's own, per step
    CHECK(seat.local_frames - before.local_frames > kSteps); // also the broadcast's transport frames
    CHECK(seat.messages - before.messages > 4 * kSteps); // also the broadcasts put together
    CHECK(handled > 4 * kSteps);
    CHECK(!bench.network.failed());
}

TEST_CASE(the_counter_sees_allocations)
{
    g_allocations.store(0);
    g_counting.store(true);
    void* p = ::operator new(16); // a direct call: a new-expression may be optimised away
    g_counting.store(false);
    ::operator delete(p);
    CHECK_EQ(g_allocations.load(), 1u);
}

TEST_CASE(reading_a_dtc_list_does_not_allocate)
{
    // A DM1 of three DTCs as Diagnostics sends it: read in place, also its lamps and DTCs.
    const std::array<std::uint8_t, 14> data{0x04, 0xFF, 0xF0, 0x07, 0x02, 0x01, 0xF1, 0x07, 0x03, 0x02, 0xF2, 0x07, 0x04, 0x83};
    std::size_t read = 0;
    std::uint32_t spns = 0;
    g_allocations.store(0);
    g_counting.store(true);
    for (int i = 0; i < 100; ++i)
    {
        const auto list = vehicle_sil::j1939::parse_dtc_list(data);
        for (const auto& dtc : list)
        {
            spns += dtc.spn;
            ++read;
        }
        read += list.has(0x7F1, 3) ? 1u : 0u;
        read += list.lamp(vehicle_sil::j1939::Lamp::AmberWarning).has_value() ? 1u : 0u;
    }
    g_counting.store(false);
    CHECK_EQ(g_allocations.load(), 0u);
    CHECK_EQ(read, 500u);
    CHECK_EQ(spns, 100u * (0x7F0u + 0x7F1u + 0x7F2u));
}

namespace {

/// Forwards to a bus port but answers QueueFull to every 5th and Failed to every 7th send.
class FlakyPort final : public vehicle_sil::can::Port
{
public:
    explicit FlakyPort(vehicle_sil::can::Port& inner) : inner_(inner) {}
    [[nodiscard]] vehicle_sil::can::TimeDomain time_domain() const noexcept override { return inner_.time_domain(); }
    std::size_t release_before(SimTime now, vehicle_sil::can::FrameSink sink) override { return inner_.release_before(now, sink); }
    vehicle_sil::can::SendResult send(const vehicle_sil::can::TimedFrame& frame) override
    {
        ++calls_;
        if (calls_ % 5 == 0)
        {
            return vehicle_sil::can::SendResult::QueueFull;
        }
        if (calls_ % 7 == 0)
        {
            return vehicle_sil::can::SendResult::Failed;
        }
        return inner_.send(frame);
    }

private:
    vehicle_sil::can::Port& inner_;
    std::size_t calls_ = 0;
};

} // namespace

TEST_CASE(steady_state_with_a_full_port_failures_and_carry_over_does_not_allocate)
{
    vehicle_sil::can::VirtualCanBus bus;
    vehicle_sil::can::Port& tester = bus.attach();
    FlakyPort port(bus.attach());
    vehicle_sil::j1939::NetworkOptions options;
    options.max_frames_per_step = 3; // the application sends 4 per step: some always carry over
    options.data_queue_capacity = 64;
    vehicle_sil::j1939::Network network(options);
    Node& a = network.add_node({0x80});
    Node& b = network.add_node({0x81});
    std::size_t seen = 0;
    b.on_any_message([&](const Message&) { ++seen; });
    vehicle_sil::can::Host host;
    host.add(network, port);
    host.set_application([&](SimTime) {
        for (std::uint8_t i = 0; i < 4; ++i)
        {
            const std::array<std::uint8_t, 1> one{i};
            const SendStatus status = a.send(Pgn{kPgnPropB}, one);
            CHECK(status == SendStatus::Ok || status == SendStatus::QueueFull);
        }
    });
    SimTime now{};
    std::size_t counted = 0;
    for (int i = 0; i < 60; ++i)
    {
        tester.send(vehicle_sil::can::TimedFrame{now, to_can(frame(6, kPgnRequest, 0x90, 0x81, request(0xFEF1)))});
        const bool count = i >= 10;
        g_allocations.store(0);
        g_counting.store(count);
        host.step(now);
        g_counting.store(false);
        counted += count ? g_allocations.load() : 0;
        tester.release_before(now + std::chrono::nanoseconds(1), [](const vehicle_sil::can::TimedFrame&) {});
        now += std::chrono::milliseconds(10);
    }
    CHECK_EQ(counted, 0u);
    CHECK(seen > 100u);
    CHECK(network.statistics().send_queue_full > 0u);
    CHECK(network.statistics().send_failures > 0u);
}

namespace {

/// Counts the events of each kind (no allocation).
struct CountingObserver final : vehicle_sil::j1939::Observer
{
    void on_event(const vehicle_sil::j1939::Event& e) override { ++counts[static_cast<std::size_t>(e.kind)]; }
    std::array<std::size_t, 8> counts{};
};

} // namespace

TEST_CASE(address_claiming_does_not_allocate)
{
    // Claim, the wait with held messages and their release, contention won and lost, Cannot
    // Claim and Requests for Address Claimed, all inside the counted steps.
    Bench bench;
    vehicle_sil::j1939::NodeOptions winner;
    winner.address = 0x82;
    winner.name = vehicle_sil::j1939::Name{0x20008200FE001234u};
    vehicle_sil::j1939::NodeOptions loser;
    loser.address = 0x83;
    loser.name = vehicle_sil::j1939::Name{0x20008200FE005678u};
    Node& c = bench.network.add_node(winner);
    Node& d = bench.network.add_node(loser);
    CountingObserver observer; // also with an observer
    bench.network.set_observer(&observer);
    bench.app = [&](SimTime now) {
        const std::array<std::uint8_t, 2> data{1, 2};
        if (vehicle_sil::to_ns(now) % 30000000 == 0) // 9 messages during the wait: within hold_capacity
        {
            CHECK(c.send(Pgn{kPgnPropB}, data) == SendStatus::Ok);
        }
        static_cast<void>(d.send(Pgn{kPgnPropB}, data)); // held, then NoAddress after losing
    };
    bench.step(); // 0: warm-up step outside the count (first use of the bench)
    static_cast<void>(bench.take_sent());
    std::size_t counted = 0;
    for (int i = 1; i <= 60; ++i)
    {
        const SimTime t = bench.next_time() - std::chrono::milliseconds(5);
        if (i == 3)
        {
            bench.inject(t, frame(6, kPgnAddressClaim, 0x82, kGlobal, {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}));
            bench.inject(t, frame(6, kPgnAddressClaim, 0x83, kGlobal, {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00}));
        }
        if (i % 5 == 0)
        {
            bench.inject(t, frame(6, kPgnRequest, 0x90, kGlobal, request(kPgnAddressClaim)));
        }
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK(c.address_state() == vehicle_sil::j1939::AddressState::Claimed);
    CHECK(d.address_state() == vehicle_sil::j1939::AddressState::CannotClaim);
    CHECK(bench.network.statistics().held_dropped > 0u);
    CHECK(observer.counts[static_cast<std::size_t>(vehicle_sil::j1939::EventKind::MessageDropped)] > 0u);
    CHECK(observer.counts[static_cast<std::size_t>(vehicle_sil::j1939::EventKind::AddressChanged)] > 0u);
}

TEST_CASE(address_management_does_not_allocate)
{
    // An arbitrary address capable node that loses and moves, the address table (claims, moves,
    // Cannot Claim), address violations, Commanded Address and the address change handler, all
    // inside the counted steps.
    Bench bench;
    vehicle_sil::j1939::NodeOptions movable;
    movable.address = 0x80;
    movable.name = vehicle_sil::j1939::Name{0xA0008200FE001234u};
    Node& m = bench.network.add_node(movable);
    std::size_t changes = 0;
    m.on_address_change([&](const vehicle_sil::j1939::AddressChange&) { ++changes; });
    const std::array<std::uint8_t, 9> command{0x34, 0x12, 0x00, 0xFE, 0x00, 0x82, 0x00, 0xA0, 0x99};
    bench.app = [&](SimTime now) {
        if (now == SimTime{} + std::chrono::milliseconds(400))
        {
            NetworkTestAccess::deliver_message(bench.network, 
                vehicle_sil::j1939::Message{Pgn{0xFED8}, 6, 0x90, kGlobal, now, std::span<const std::uint8_t>(command)});
        }
        static_cast<void>(m.send(Pgn{kPgnPropB}, {})); // held during the waits
    };
    bench.step(); // 0: warm-up step outside the count
    static_cast<void>(bench.take_sent());
    std::size_t counted = 0;
    const Bytes lower{0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00};
    for (int i = 1; i <= 60; ++i)
    {
        const SimTime t = bench.next_time() - std::chrono::milliseconds(5);
        if (i == 2)
        {
            bench.inject(t, frame(6, kPgnAddressClaim, 0x81, kGlobal, {1, 0, 0, 0, 0, 0, 0, 0}));
            bench.inject(t, frame(6, kPgnAddressClaim, 0x80, kGlobal, lower)); // m moves to 0x82
        }
        if (i == 5)
        {
            bench.inject(t, frame(6, kPgnAddressClaim, 0x85, kGlobal, {1, 0, 0, 0, 0, 0, 0, 0})); // 0x81 moves
            bench.inject(t, frame(6, kPgnAddressClaim, kNull, kGlobal, lower));                   // 0x80 gives up
        }
        if (i % 7 == 0)
        {
            bench.inject(t, frame(6, kPgnPropB, m.address(), kGlobal, {})); // a violation
        }
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK_EQ(m.address(), 0x99);
    CHECK(changes >= 4u);
    CHECK(bench.network.statistics().address_violations > 0u);
    CHECK_EQ(bench.network.address_table().size(), 1u);
}

namespace {

// Two networks on one bus exchange broadcasts, connections and long responses, with lost,
// repeated and delayed packets (retransmission requests, timeouts and aborts). Network A has
// a second, arbitrary address capable node: transfers to its neighbour go through the local
// loopback, and it is made to move twice (sessions cancelled, transfers held during the wait
// after its claim). All inside the counted steps.
void check_transport_protocol_does_not_allocate(const vehicle_sil::can::VirtualCanBusOptions& options, bool observed = false)
{
    vehicle_sil::can::VirtualCanBus bus(options);
    auto& portA = bus.attach();
    auto& portB = bus.attach();
    auto& tester = bus.attach();
    vehicle_sil::j1939::Network a;
    vehicle_sil::j1939::Network b;
    vehicle_sil::can::Host hostA;
    vehicle_sil::can::Host hostB;
    hostA.add(a, portA);
    hostB.add(b, portB);
    CountingObserver observerA;
    CountingObserver observerB;
    if (observed)
    {
        a.set_observer(&observerA);
        b.set_observer(&observerB);
    }
    Node& na = a.add_node({0x10});
    constexpr std::uint64_t kMovable = 0xA000820000001234u;
    Node& movable = a.add_node({0x80, vehicle_sil::j1939::Name{kMovable}});
    Node& nb = b.add_node({0x20});
    std::array<std::uint8_t, 1785> big{};
    for (std::size_t i = 0; i < big.size(); ++i)
    {
        big[i] = static_cast<std::uint8_t>(i);
    }
    std::size_t received = 0;
    std::size_t ended = 0;
    na.on_any_message([&](const vehicle_sil::j1939::Message& m) { received += m.data.size() > 8 ? 1u : 0u; });
    nb.on_any_message([&](const vehicle_sil::j1939::Message& m) { received += m.data.size() > 8 ? 1u : 0u; });
    na.on_transfer_end([&](const vehicle_sil::j1939::TransferEnd&) { ++ended; });
    nb.on_transfer_end([&](const vehicle_sil::j1939::TransferEnd&) { ++ended; });
    nb.on_request(Pgn{0xFECA}, [&](vehicle_sil::j1939::RequestContext& c) {
        static_cast<void>(c.respond(std::span<const std::uint8_t>(big.data(), 300)));
    });
    std::uint32_t state = 7;
    portA.set_fault_injector([&state](const vehicle_sil::can::TimedFrame&) {
        state = state * 1664525u + 1013904223u;
        const auto r = (state >> 16) % 100u;
        if (r < 2u)
        {
            return vehicle_sil::can::FaultAction::drop();
        }
        if (r < 3u)
        {
            return vehicle_sil::can::FaultAction::duplicate();
        }
        return r < 4u ? vehicle_sil::can::FaultAction::delay_by(std::chrono::milliseconds(3))
                      : vehicle_sil::can::FaultAction::deliver();
    });
    movable.on_transfer_end([&](const vehicle_sil::j1939::TransferEnd&) { ++ended; });
    hostA.set_application([&](SimTime now) {
        const auto ms = (now - SimTime{}) / std::chrono::milliseconds(1);
        if (ms % 200 == 0)
        {
            static_cast<void>(na.send(Pgn{0xFECB}, std::span<const std::uint8_t>(big.data(), 100 + static_cast<std::size_t>(ms % 900))));
            static_cast<void>(na.send(Pgn{0xEF00}, std::span<const std::uint8_t>(big.data(), 1785), 0x20));
            static_cast<void>(na.request(Pgn{0xFECA}, 0x20));
        }
        if (ms % 150 == 0)
        {
            static_cast<void>(movable.send(Pgn{0xEF00}, std::span<const std::uint8_t>(big.data(), 200), 0x10)); // local
            static_cast<void>(movable.send(Pgn{0xEF00}, std::span<const std::uint8_t>(big.data(), 120), 0x20));
        }
    });
    hostB.set_application([&](SimTime now) {
        const auto ms = (now - SimTime{}) / std::chrono::milliseconds(1);
        if (ms % 300 == 0)
        {
            static_cast<void>(nb.send(Pgn{0xEF00}, std::span<const std::uint8_t>(big.data(), 50), 0x10));
            static_cast<void>(nb.send(Pgn{0xFECB}, std::span<const std::uint8_t>(big.data(), 9)));
        }
    });
    vehicle_sil::step::StepDriver driver;
    driver.add(hostA, std::chrono::milliseconds(10));
    driver.add(hostB, std::chrono::milliseconds(7));
    driver.run_until(SimTime{} + std::chrono::milliseconds(20)); // warm-up outside the count
    std::size_t counted = 0;
    std::size_t moves = 0;
    for (int i = 1; i <= 1000; ++i)
    {
        if (i == 300 || i == 600)
        {
            // A lower NAME claims the movable node's address: it moves (outside the count: the
            // tester builds the frame).
            vehicle_sil::can::Frame claim;
            claim.id = j1939_id(6, kPgnAddressClaim, kGlobal, movable.address());
            claim.format = vehicle_sil::can::IdFormat::Extended;
            claim.length = 8;
            const std::uint64_t lower = kMovable - 1 - static_cast<std::uint64_t>(i);
            for (int k = 0; k < 8; ++k)
            {
                claim.data[static_cast<std::size_t>(k)] = static_cast<std::uint8_t>(lower >> (8 * k));
            }
            tester.send(vehicle_sil::can::TimedFrame{SimTime{} + std::chrono::milliseconds(15 + 10 * i), claim});
            ++moves;
        }
        g_allocations.store(0);
        g_counting.store(true);
        driver.run_until(SimTime{} + std::chrono::milliseconds(20 + 10 * i));
        g_counting.store(false);
        counted += g_allocations.load();
    }
    CHECK_EQ(counted, 0u);
    CHECK(received > 20u);
    CHECK(ended > 20u);
    CHECK(a.statistics().transport_messages_sent > 5u);
    CHECK_EQ(moves, 2u);
    CHECK(movable.address() != 0x80);
    CHECK(a.statistics().transport_sessions_cancelled > 0u);
    tester.release_before(SimTime{} + std::chrono::milliseconds(20 + 10 * 1001), [](const vehicle_sil::can::TimedFrame&) {});
    CHECK(b.statistics().transport_retransmit_requests > 0u);
    if (observed)
    {
        for (std::size_t kind = 0; kind < 7; ++kind) // all but PortEvent
        {
            if (kind != static_cast<std::size_t>(vehicle_sil::j1939::EventKind::MessageDropped)) // see address_claiming_does_not_allocate
            {
                CHECK(observerA.counts[kind] + observerB.counts[kind] > 0u);
            }
        }
    }
}

} // namespace

TEST_CASE(transport_protocol_with_an_observer_does_not_allocate)
{
    check_transport_protocol_does_not_allocate({}, true);
}

TEST_CASE(transport_protocol_does_not_allocate)
{
    check_transport_protocol_does_not_allocate({});
}

TEST_CASE(transport_protocol_on_the_timed_bus_does_not_allocate)
{
    // The bus model, the transmit queues and the port events (counted by the networks) do not
    // allocate either, exact and with a simulator step.
    for (const auto step : {vehicle_sil::SimDuration{}, vehicle_sil::SimDuration{std::chrono::milliseconds(1)}})
    {
        vehicle_sil::can::VirtualCanBusOptions options;
        options.timing = vehicle_sil::can::VirtualCanBusTiming{500'000, 64, step};
        check_transport_protocol_does_not_allocate(options);
    }
}

// The toolbox and the protocol parts in steady state: Timers restarting, Subscriptions,
// periodic DM1 by BAM, DM13, requests for DM1/DM2/identification, DM22, deferred clears.
TEST_CASE(protocol_parts_and_the_toolbox_do_not_allocate_in_steady_state)
{
    using vehicle_sil::j1939::BroadcastSuppression;
    using vehicle_sil::j1939::ClearDecision;
    using vehicle_sil::j1939::Diagnostics;
    using vehicle_sil::j1939::DiagnosticsOptions;
    using vehicle_sil::j1939::Dtc;
    using vehicle_sil::j1939::DtcClear;
    using vehicle_sil::j1939::Identification;
    using vehicle_sil::j1939::Lamp;
    using vehicle_sil::j1939::Subscription;
    using vehicle_sil::j1939::Timer;
    Bench bench;
    Node& us = bench.add_node(0x20);
    DiagnosticsOptions options;
    options.on_clear = [](DtcClear kind) { return kind == DtcClear::Active ? ClearDecision::Defer : ClearDecision::Clear; };
    auto& diag = us.attach<Diagnostics>(options);
    auto& id = us.attach<Identification>();
    auto& suppression = BroadcastSuppression::of(us);
    const std::vector<std::string> software{"vehicle-sil 1.0", "allocation test"};
    id.set_software_identification(software);
    for (std::uint32_t spn = 1; spn <= 4; ++spn)
    {
        CHECK(diag.set_active(Dtc{spn, 2, Lamp::AmberWarning}, true));
    }
    std::size_t ticks = 0;
    std::optional<Timer> tick;
    tick.emplace(us, TimerKind::Scheduled, [&] {
        ++ticks;
        tick->start_after(std::chrono::milliseconds(7));
    });
    tick->start_at(at(std::chrono::milliseconds(3)));
    std::size_t seen = 0;
    Subscription sub{us, us.on_any_message([&](const Message&) { ++seen; })};

    int step = 0;
    const auto drive = [&] {
        const SimTime t = bench.next_time();
        ++step;
        bench.inject(t, frame(6, kPgnRequest, 0x90, kGlobal, request(0xFECA)));
        bench.inject(t, frame(6, kPgnRequest, 0x91, 0x20, request(0xFECB)));
        const std::uint8_t control = step % 2 ? 0x11 : 0x01;
        bench.inject(t, frame(6, 0xC300, 0x90, 0x20, {control, 0xFF, 0xFF, 0xFF, 0xFF, 0x05, 0x00, 0x02}));
        if (step % 50 == 0)
        {
            bench.inject(t, frame(6, kPgnRequest, 0x90, kGlobal, request(0xFEDA)));
            bench.inject(t, frame(6, kPgnRequest, 0x90, 0x20, request(0xFED3)));
            bench.inject(t, frame(6, 0xDF00, 0x90, kGlobal, {static_cast<std::uint8_t>(step % 100 ? 0xFC : 0xFD), 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}));
        }
        if (step % 50 == 25)
        {
            static_cast<void>(diag.complete_clear(DtcClear::Active, true));
            suppression.suspend(std::chrono::seconds(0));
        }
        static_cast<void>(diag.set_active(Dtc{5, 2}, step % 3 != 0));
    };
    for (int i = 0; i < 300; ++i)
    {
        drive();
        bench.step();
        static_cast<void>(bench.take_sent());
    }
    std::size_t counted = 0;
    for (int i = 0; i < 1500; ++i)
    {
        drive();
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK(ticks > 2000u);
    CHECK(seen > 1000u);
    CHECK(!bench.network.failed());
    CHECK(bench.network.statistics().transport_messages_sent > 10u);
}

// The parts for ECU applications in steady state: periodic messages (single frames and BAM,
// coalesced deadlines, DM13, a length that changes with each send), requests with responses, acknowledgements, retries and timeouts,
// a monitor going silent and back, Commanded Address. Their buffers are allocated when they are
// created; request() and command() copy the callback (small captures: no allocation).
TEST_CASE(ecu_application_parts_do_not_allocate_in_steady_state)
{
    using vehicle_sil::j1939::AddressCommander;
    using vehicle_sil::j1939::BroadcastSuppression;
    using vehicle_sil::j1939::CommandResult;
    using vehicle_sil::j1939::Monitor;
    using vehicle_sil::j1939::MonitorChange;
    using vehicle_sil::j1939::MonitorOptions;
    using vehicle_sil::j1939::Name;
    using vehicle_sil::j1939::PeriodicSender;
    using vehicle_sil::j1939::PeriodicSenderOptions;
    using vehicle_sil::j1939::Requester;
    using vehicle_sil::j1939::RequestResult;
    Bench bench({}, std::chrono::milliseconds(10));
    Node& us = bench.add_node(0x20);
    std::uint8_t counter = 0;
    us.attach<PeriodicSender>(Pgn{0xFF20}, std::chrono::milliseconds(7), [&](std::span<std::uint8_t> out) {
        out[0] = counter++;
        return std::size_t{8};
    });
    PeriodicSenderOptions longOne;
    longOne.max_length = 30;
    const Bytes thirty(30, 0x5A);
    us.attach<PeriodicSender>(Pgn{0xFF21}, std::chrono::milliseconds(120), std::span<const std::uint8_t>(thirty), longOne);
    PeriodicSenderOptions growing;
    growing.max_length = 12;
    std::size_t grown = 0;
    us.attach<PeriodicSender>(
        Pgn{0xFF22}, std::chrono::milliseconds(50),
        [&](std::vector<std::uint8_t>& out) { out.assign(4 + 4 * (grown++ % 3), 0x33); }, // 4, 8, 12 (a BAM) bytes
        growing);
    const Name engine = Name{}.set_identity_number(5).set_manufacturer_code(9).set_arbitrary_address_capable(true);
    std::size_t changes = 0;
    MonitorOptions watch;
    watch.name = engine;
    watch.timeout = std::chrono::milliseconds(30);
    watch.on_state = [&](const MonitorChange&) { ++changes; };
    auto& monitor = us.attach<Monitor>(Pgn{0xFF30}, watch);
    auto& requester = Requester::of(us);
    auto& commander = us.attach<AddressCommander>();
    std::size_t answers = 0;
    std::size_t commanded = 0;
    const auto engineName = engine.to_bytes();
    const Bytes claim(engineName.begin(), engineName.end());
    bench.inject(frame(6, kPgnAddressClaim, 0x30, kGlobal, claim));

    int step = 0;
    const auto drive = [&] {
        const SimTime t = bench.next_time();
        ++step;
        if (step % 10 < 6)
        {
            bench.inject(t, frame(6, 0xFF30, 0x30, kGlobal, {1, 2, 3, 4, 5, 6, 7, 8})); // silent 4 steps of 10
        }
        if (step % 20 == 0)
        {
            static_cast<void>(requester.request(Pgn{0xFF40}, 0x30, [&](const RequestResult&) { ++answers; }));
            static_cast<void>(requester.request(Pgn{0xFF41}, 0x31, [&](const RequestResult&) { ++answers; })); // retries
            static_cast<void>(requester.request(Pgn{0xFF42}, kGlobal, [&](const RequestResult&) { ++answers; }));
        }
        if (step % 20 == 2)
        {
            bench.inject(t, frame(6, 0xFF40, 0x30, kGlobal, {9, 9, 9, 9, 9, 9, 9, 9}));
            bench.inject(t, frame(6, 0xFF42, 0x32, kGlobal, {9, 9, 9, 9, 9, 9, 9, 9}));
            bench.inject(t, frame(6, kPgnAck, 0x31, kGlobal, acknowledgement(kNack, 0x20, 0xFF41)));
        }
        if (step % 100 == 0)
        {
            static_cast<void>(commander.command(engine, 0x30, [&](const CommandResult&) { ++commanded; }));
        }
        if (step % 100 == 40)
        {
            bench.inject(t, frame(6, kPgnAddressClaim, 0x30, kGlobal, claim));
        }
        if (step % 200 == 150)
        {
            BroadcastSuppression::of(us).suspend(std::chrono::seconds(0));
        }
    };
    for (int i = 0; i < 300; ++i)
    {
        drive();
        bench.step();
        static_cast<void>(bench.take_sent());
    }
    std::size_t counted = 0;
    for (int i = 0; i < 1500; ++i)
    {
        drive();
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK(grown > 100u);
    CHECK(monitor.losses() > 100u);
    CHECK(changes > 200u);
    CHECK(answers > 200u);
    CHECK(commanded > 10u);
    CHECK(!bench.network.failed());
    CHECK(bench.network.statistics().transport_messages_sent > 50u);
}

// Exchange (commands of a protocol of one's own) in steady state: answered commands (one with
// an interim answer), long ones (RTS/CTS), unanswered ones sent again, a NAME nobody claims.
TEST_CASE(exchange_does_not_allocate_in_steady_state)
{
    using vehicle_sil::j1939::Exchange;
    using vehicle_sil::j1939::ExchangeOptions;
    using vehicle_sil::j1939::ExchangeResult;
    using vehicle_sil::j1939::Name;
    using vehicle_sil::j1939::ReplyMatch;
    Bench bench({}, std::chrono::milliseconds(10));
    Node& us = bench.add_node(0x20);
    Node& server = bench.add_node(0x30);
    const Pgn propA{0xEF00};
    vehicle_sil::j1939::Subscription answers{server, server.on_message(propA, [&](const Message& m) {
        if (m.data.size() >= 2 && m.data[0] == 0x01)
        {
            if (m.data[1] == 2)
            {
                const std::array<std::uint8_t, 8> interim{0x7F, 2, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
                static_cast<void>(server.send(propA, interim, m.source));
            }
            if (m.data[1] == 4) // a long answer: a broadcast of PropB
            {
                std::array<std::uint8_t, 20> longReply{};
                longReply.fill(0x44);
                static_cast<void>(server.send(Pgn{0xFF10}, longReply, vehicle_sil::j1939::kGlobalAddress, 6,
                                              vehicle_sil::j1939::WhenBusy::Queue));
                return;
            }
            const std::array<std::uint8_t, 8> reply{0x81, m.data[1], 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
            static_cast<void>(server.send(propA, reply, m.source));
        }
    })};
    ExchangeOptions options;
    options.timeout = std::chrono::milliseconds(50);
    options.retries = 1;
    options.capacity = 8;
    options.max_length = 40;
    Exchange exchange(us, options);
    const auto answer_to = [](std::uint8_t item) {
        return [item](const Message& m) {
            if (m.data.size() < 2 || m.data[1] != item)
            {
                return ReplyMatch::Ignore;
            }
            return m.data[0] == 0x81 ? ReplyMatch::Final : m.data[0] == 0x7F ? ReplyMatch::Pending : ReplyMatch::Ignore;
        };
    };
    std::size_t ended = 0;
    const auto done = [&ended](const ExchangeResult&) { ++ended; };
    const std::array<std::uint8_t, 8> one{0x01, 1, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
    const std::array<std::uint8_t, 8> two{0x01, 2, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
    std::array<std::uint8_t, 40> longOne{};
    longOne.fill(0x33);
    longOne[0] = 0x01;
    longOne[1] = 3;
    const Name nobody = Name{}.set_identity_number(77).set_manufacturer_code(9);
    int step = 0;
    const auto drive = [&] {
        if (++step % 20 == 0)
        {
            static_cast<void>(exchange.start(propA, one, 0x30, answer_to(1), done));
            static_cast<void>(exchange.start(propA, two, 0x30, answer_to(2), done));
            static_cast<void>(exchange.start(propA, longOne, 0x30, answer_to(3), done));
            static_cast<void>(exchange.start(propA, one, 0x55, answer_to(1), done)); // nobody: sent again
            static_cast<void>(exchange.start(propA, one, nobody, answer_to(1), done)); // never claimed
            const std::array<std::uint8_t, 8> four{0x01, 4, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
            vehicle_sil::j1939::CommandOptions longOne4;
            longOne4.timeout = std::chrono::milliseconds(60);
            longOne4.long_answer = Pgn{0xFF10};
            static_cast<void>(exchange.start(propA, four, 0x30,
                                             [](const Message& m) { return m.pgn == Pgn{0xFF10} ? ReplyMatch::Final : ReplyMatch::Ignore; },
                                             done, longOne4));
        }
    };
    for (int i = 0; i < 300; ++i)
    {
        drive();
        bench.step();
        static_cast<void>(bench.take_sent());
    }
    std::size_t counted = 0;
    for (int i = 0; i < 1500; ++i)
    {
        drive();
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK(ended > 400u);
    CHECK_EQ(exchange.statistics().refused, 0u);
    CHECK(exchange.statistics().replies > 340u && exchange.statistics().timeouts > 80u &&
          exchange.statistics().peer_lost > 80u);
    CHECK(!bench.network.failed());
}

// Typed messages (codec_node.hpp) in steady state: typed periodic senders (a single frame and a
// BAM) and typed handlers, with messages of another selector and short ones.
TEST_CASE(typed_messages_do_not_allocate_in_steady_state)
{
    namespace codec = vehicle_sil::j1939::codec;
    using codec_test::Reset;
    using codec_test::SetPoint;
    using codec_test::Status;
    using codec_test::Wide;
    Bench bench({}, std::chrono::milliseconds(10));
    Node& us = bench.add_node(0x20);
    double speed = 0;
    codec::attach_sender<Status>(us, std::chrono::milliseconds(7), [&](Status& s) {
        s.speed.set(speed);
        speed += 0.125;
    });
    codec::attach_sender<Wide>(us, std::chrono::milliseconds(200), [](Wide& w) { w.total.set_raw(7); });
    std::size_t set_points = 0;
    std::size_t resets = 0;
    codec::on_message<SetPoint>(us, [&](const SetPoint& p) { set_points += p.target.valid() ? 1 : 0; });
    codec::on_message<Reset>(us, [&](const Reset&, const vehicle_sil::j1939::Message&) { ++resets; });
    SetPoint p;
    p.target.set(1.5);
    const auto pb = p.bytes();
    const Bytes set_point(pb.begin(), pb.end());
    int step = 0;
    const auto drive = [&] {
        const SimTime t = bench.next_time();
        ++step;
        bench.inject(t, frame(6, 0xEF00, 0x30, 0x20, set_point));
        if (step % 3 == 0)
        {
            bench.inject(t, frame(6, 0xEF00, 0x30, 0x20, {0x02, 0x01, 0xFF}));
            bench.inject(t, frame(6, 0xEF00, 0x30, 0x20, {0x01}));
        }
    };
    for (int i = 0; i < 100; ++i)
    {
        drive();
        bench.step();
        static_cast<void>(bench.take_sent());
    }
    std::size_t counted = 0;
    for (int i = 0; i < 1000; ++i)
    {
        drive();
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK_EQ(set_points, 1099u); // one per step; the last one arrives in the next step
    CHECK(resets > 300u);
    CHECK(!bench.network.failed());
    CHECK(bench.network.statistics().transport_messages_sent > 40u);
}

TEST_CASE(steady_state_steps_with_a_listener_do_not_allocate)
{
    // A Listener with handlers of every kind on a network with a node: single frames, a
    // connection between two other ECUs in every step (sniffed) and now and then one that is
    // never answered (it times out at a step's end). The frames are built before counting.
    Bench bench;
    Node& a = bench.add_node(0x80);
    std::size_t handled = 0;
    a.on_any_message([&](const Message&) { ++handled; });
    vehicle_sil::j1939::ListenerOptions options;
    options.sniffer.sessions = 4;
    vehicle_sil::j1939::Listener listener(bench.network, options);
    std::size_t messages = 0;
    std::size_t bytes = 0;
    std::size_t frames = 0;
    std::size_t transfers = 0;
    listener.on_message(Pgn{0xEF00}, [&](const Message& m) { bytes += m.data.size(); });
    listener.on_any_message([&](const Message&) { ++messages; });
    listener.on_frame([&](const vehicle_sil::j1939::ReceivedFrame&) { ++frames; });
    listener.on_transfer_end([&](const vehicle_sil::j1939::SniffedTransfer&) { ++transfers; });
    // Handlers that are removed while the steps are counted: one from its own call, one from a
    // node's handler.
    std::size_t removed = 0;
    vehicle_sil::j1939::ListenerSubscription once;
    vehicle_sil::j1939::ListenerSubscription other(listener, listener.on_frame([&](const vehicle_sil::j1939::ReceivedFrame&) {}));
    bool counting = false;
    once = vehicle_sil::j1939::ListenerSubscription(listener, listener.on_any_message([&](const Message&) {
        if (counting)
        {
            once.reset();
            ++removed;
        }
    }));
    a.on_any_message([&](const Message&) {
        if (counting)
        {
            other.reset();
        }
    });
    const Bytes message = payload(30);
    std::vector<J1939Frame> round{frame(6, kPgnPropB, 0x90, kGlobal, {9, 8, 7}), frame(3, kPgnPropA, 0x91, 0x80, {1}),
                                  rts(0x10, 0x20, 30, 0xEF00), cts(0x20, 0x10, 5, 1, 0xEF00)};
    for (const auto& f : dts(0x10, 0x20, message, 1, 5))
    {
        round.push_back(f);
    }
    round.push_back(eoma(0x20, 0x10, 30, 0xEF00));
    const J1939Frame unanswered = rts(0x40, 0x20, 30, 0xEF00);
    int step = 0;
    const auto inject_traffic = [&] {
        const SimTime t = bench.last_time();
        for (std::size_t i = 0; i < round.size(); ++i)
        {
            bench.inject(t + std::chrono::microseconds(100 * (i + 1)), round[i]);
        }
        if (++step % 160 == 0)
        {
            bench.inject(t + 5ms, unanswered);
        }
    };
    for (int i = 0; i < 5; ++i)
    {
        inject_traffic();
        bench.step();
        static_cast<void>(bench.take_sent());
    }
    const std::size_t messagesBefore = messages;
    counting = true;
    std::size_t counted = 0;
    constexpr std::size_t kSteps = 400;
    for (std::size_t i = 0; i < kSteps; ++i)
    {
        inject_traffic();
        g_allocations.store(0);
        g_counting.store(true);
        bench.step();
        g_counting.store(false);
        counted += g_allocations.load();
        static_cast<void>(bench.take_sent());
    }
    CHECK_EQ(counted, 0u);
    CHECK_EQ(messages - messagesBefore, 3 * kSteps); // two single frames and the sniffed connection
    CHECK(bytes >= 30 * kSteps);
    CHECK(frames >= 10 * kSteps);
    CHECK(handled >= 2 * kSteps);
    CHECK(transfers > kSteps);
    CHECK_EQ(removed, 1u);
    CHECK(!once.active());
    CHECK(!other.active());
    CHECK(listener.sniffer_statistics().timed_out >= 1u);
    CHECK_EQ(listener.sniffer_statistics().completed, kSteps + 4); // the first step is before the first frames
    CHECK(!bench.network.failed());
}

TEST_CASE(following_transfers_with_a_sniffer_does_not_allocate)
{
    // Connections and broadcasts that complete, are replaced, are aborted and time out: the
    // sniffer reserved everything in its constructor. The frames are built before counting.
    vehicle_sil::j1939::SnifferOptions options;
    options.broadcasts = true;
    options.sessions = 4;
    vehicle_sil::j1939::TransferSniffer sniffer(options);
    std::size_t ended = 0;
    std::size_t bytes = 0;
    sniffer.on_transfer_end([&](const vehicle_sil::j1939::SniffedTransfer& t) {
        ++ended;
        bytes += t.message().data.size();
    });
    const Bytes message = payload(100);
    std::vector<vehicle_sil::can::TimedFrame> frames;
    const auto add = [&](std::chrono::milliseconds time, const J1939Frame& f) {
        frames.push_back(vehicle_sil::can::TimedFrame{at(time), to_can(f)});
    };
    for (int round = 0; round < 20; ++round)
    {
        const std::chrono::milliseconds t0{round * 3000};
        add(t0, rts(0x10, 0x20, 100, 0xEF00));
        add(t0, bam(0x30, 100, 0xFECA));
        add(t0, rts(0x40, 0x20, 100, 0xEF00)); // never answered: times out
        add(t0 + 1ms, rts(0x50, 0x20, 100, 0xEF00));
        add(t0 + 2ms, rts(0x60, 0x20, 100, 0xEF00)); // no place
        add(t0 + 3ms, conn_abort(0x20, 0x50, 1, 0xEF00));
        add(t0 + 10ms, cts(0x20, 0x10, 15, 1, 0xEF00));
        for (std::uint8_t k = 1; k <= 15; ++k)
        {
            add(t0 + 20ms + std::chrono::milliseconds(k), dt(0x10, 0x20, k, message));
            add(t0 + 20ms + std::chrono::milliseconds(k), dt(0x30, 0xFF, k, message));
        }
        add(t0 + 50ms, eoma(0x20, 0x10, 100, 0xEF00));
        add(t0 + 60ms, rts(0x10, 0x20, 100, 0xEF00));
        add(t0 + 70ms, rts(0x10, 0x20, 100, 0xEF00)); // replaces; then times out
    }
    g_allocations.store(0);
    g_counting.store(true);
    for (const auto& f : frames)
    {
        sniffer.feed(f);
        sniffer.advance(f.time);
    }
    sniffer.advance(at(100s));
    g_counting.store(false);
    CHECK_EQ(g_allocations.load(), 0u);
    CHECK_EQ(sniffer.active(), 0u);
    const auto& statistics = sniffer.statistics();
    CHECK_EQ(statistics.completed, 40u);
    CHECK_EQ(statistics.aborted_by_receiver, 20u);
    CHECK_EQ(statistics.replaced, 20u);
    CHECK_EQ(statistics.timed_out, 40u);
    CHECK_EQ(statistics.no_session, 20u);
    CHECK_EQ(ended, 120u);
    CHECK_EQ(bytes, 40u * 100u);
}
