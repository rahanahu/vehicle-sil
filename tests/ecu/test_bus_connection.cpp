// SPDX-License-Identifier: MIT
//
// GatedCanPort and GatedEthPort: forward transmit_capabilities() and 2-arg send(frame, token)
// while connected, forward 1-arg send(frame) with token 0, and return SendResult::Failed without
// calling the inner port while disconnected.
#include "test_harness.hpp"

#include "vehicle_sil/ecu/detail/bus_connection.hpp"
#include "vehicle_sil/ecu/ecu.hpp"

#include <array>
#include <cstdint>
#include <utility>
#include <vector>

namespace {

namespace can = vehicle_sil::can;
namespace eth = vehicle_sil::eth;
using vehicle_sil::SimTime;
using vehicle_sil::detail::BusConnection;
using vehicle_sil::detail::GatedCanPort;
using vehicle_sil::detail::GatedEthPort;

class RecordingCanPort final : public can::Port
{
public:
    explicit RecordingCanPort(can::TransmitCapabilities cap) : cap_(cap) {}

    [[nodiscard]] can::TimeDomain time_domain() const noexcept override { return can::TimeDomain::Virtual; }
    [[nodiscard]] can::TransmitCapabilities transmit_capabilities() const noexcept override { return cap_; }
    std::size_t release_before(SimTime, can::FrameSink) override { return 0; }
    can::SendResult send(const can::TimedFrame& frame) override
    {
        one_arg_calls.push_back(frame.frame.id);
        return can::SendResult::Accepted;
    }
    can::SendResult send(const can::TimedFrame& frame, std::uint64_t token) override
    {
        two_arg_calls.emplace_back(frame.frame.id, token);
        return next_result;
    }

    can::SendResult next_result = can::SendResult::Accepted;
    std::vector<std::uint32_t> one_arg_calls;
    std::vector<std::pair<std::uint32_t, std::uint64_t>> two_arg_calls;

private:
    can::TransmitCapabilities cap_;
};

class RecordingEthPort final : public eth::Port
{
public:
    explicit RecordingEthPort(eth::TransmitCapabilities cap) : cap_(cap) {}

    [[nodiscard]] eth::TimeDomain time_domain() const noexcept override { return eth::TimeDomain::Virtual; }
    [[nodiscard]] eth::TransmitCapabilities transmit_capabilities() const noexcept override { return cap_; }
    std::size_t release_before(SimTime, eth::FrameSink) override { return 0; }
    eth::SendResult send(const eth::TimedFrame&) override
    {
        ++one_arg_calls;
        return eth::SendResult::Accepted;
    }
    eth::SendResult send(const eth::TimedFrame&, std::uint64_t token) override
    {
        two_arg_tokens.push_back(token);
        return next_result;
    }

    eth::SendResult next_result = eth::SendResult::Accepted;
    std::size_t one_arg_calls = 0;
    std::vector<std::uint64_t> two_arg_tokens;

private:
    eth::TransmitCapabilities cap_;
};

} // namespace

TEST_CASE(gated_can_port_forwards_capabilities_and_tokens_when_connected)
{
    BusConnection conn;
    RecordingCanPort noneInner(can::TransmitCapabilities::None);
    GatedCanPort noneGate(noneInner, conn);
    CHECK(noneGate.transmit_capabilities() == can::TransmitCapabilities::None);

    RecordingCanPort inner(can::TransmitCapabilities::Correlated);
    GatedCanPort gate(inner, conn);
    CHECK(gate.transmit_capabilities() == can::TransmitCapabilities::Correlated);

    const can::TimedFrame f{SimTime{}, can::Frame{0x123, can::IdFormat::Standard, 1, {0x42}}};
    CHECK(gate.send(f) == can::SendResult::Accepted);
    CHECK(gate.send(f, 0) == can::SendResult::Accepted);
    CHECK(gate.send(f, 99) == can::SendResult::Accepted);
    inner.next_result = can::SendResult::QueueFull;
    CHECK(gate.send(f, 100) == can::SendResult::QueueFull);
    CHECK(inner.one_arg_calls.empty());
    CHECK((inner.two_arg_calls == std::vector<std::pair<std::uint32_t, std::uint64_t>>{
                                      {0x123, 0}, {0x123, 0}, {0x123, 99}, {0x123, 100}}));

    conn.set(false);
    inner.next_result = can::SendResult::Accepted;
    CHECK(gate.send(f) == can::SendResult::Failed);
    CHECK(gate.send(f, 101) == can::SendResult::Failed);
    CHECK_EQ(inner.two_arg_calls.size(), 4u);
}

TEST_CASE(gated_eth_port_forwards_capabilities_and_tokens_when_connected)
{
    BusConnection conn;
    RecordingEthPort noneInner(eth::TransmitCapabilities::None);
    GatedEthPort noneGate(noneInner, conn);
    CHECK(noneGate.transmit_capabilities() == eth::TransmitCapabilities::None);

    RecordingEthPort inner(eth::TransmitCapabilities::Correlated);
    GatedEthPort gate(inner, conn);
    CHECK(gate.transmit_capabilities() == eth::TransmitCapabilities::Correlated);

    std::array<std::uint8_t, eth::kHeaderBytes> raw{};
    const eth::TimedFrame f{SimTime{}, *eth::Frame::from(raw)};
    CHECK(gate.send(f) == eth::SendResult::Accepted);
    CHECK(gate.send(f, 0) == eth::SendResult::Accepted);
    CHECK(gate.send(f, 77) == eth::SendResult::Accepted);
    inner.next_result = eth::SendResult::QueueFull;
    CHECK(gate.send(f, 78) == eth::SendResult::QueueFull);
    CHECK_EQ(inner.one_arg_calls, 0u);
    CHECK((inner.two_arg_tokens == std::vector<std::uint64_t>{0, 0, 77, 78}));

    conn.set(false);
    inner.next_result = eth::SendResult::Accepted;
    CHECK(gate.send(f) == eth::SendResult::Failed);
    CHECK(gate.send(f, 79) == eth::SendResult::Failed);
    CHECK_EQ(inner.two_arg_tokens.size(), 4u);
}

namespace {

class MinimalEcu final : public vehicle_sil::Ecu
{
public:
    MinimalEcu() : agent_("MinimalEcu: ", {}) {}

    void step(SimTime now, const std::function<void()>& body)
    {
        if (!started_)
        {
            (void)agent_.get();
            started_ = true;
        }
        agent_.begin(now);
        body();
        agent_.end(now);
    }

    [[nodiscard]] vehicle_sil::EcuDescription describe() const override { return {}; }
    void on_step(std::function<void(SimTime)>) override {}
    void every(vehicle_sil::SimDuration, std::function<void(SimTime)>) override {}
    void at(SimTime, std::function<void(SimTime)>) override {}

private:
    void require_not_started(const char*) const override {}
    [[nodiscard]] bool started() const noexcept override { return started_; }
    vehicle_sil::detail::EcuAgent& ecu_agent() noexcept override { return agent_; }
    vehicle_sil::j1939::Network& add_j1939(const std::string&, vehicle_sil::j1939::NetworkOptions) override
    {
        throw std::logic_error("unused");
    }
    vehicle_sil::can::RawChannel& add_can(const std::string&, vehicle_sil::can::RawChannelOptions) override
    {
        throw std::logic_error("unused");
    }
    vehicle_sil::lin::LinMaster& add_lin_master(const std::string&, vehicle_sil::lin::LinScheduleTable,
                                                vehicle_sil::lin::LinMasterOptions) override
    {
        throw std::logic_error("unused");
    }
    vehicle_sil::lin::LinSlave& add_lin_slave(const std::string&, vehicle_sil::lin::LinSlaveOptions) override
    {
        throw std::logic_error("unused");
    }
    vehicle_sil::eth::Channel& add_ethernet(const std::string&, vehicle_sil::eth::ChannelOptions) override
    {
        throw std::logic_error("unused");
    }
    void keep(std::shared_ptr<void>) override {}

    vehicle_sil::detail::EcuAgent agent_;
    bool started_ = false;
};

} // namespace

TEST_CASE(ecu_log_forwards_structured_events_with_step_timestamp)
{
    using namespace std::chrono_literals;
    namespace control = vehicle_sil::control;

    MinimalEcu ecu;
    ecu.step(SimTime{10ms}, [&] { ecu.log(control::EventLevel::Info, "booted"); });
    ecu.step(SimTime{50ms}, [&] {
        ecu.log(control::EventLevel::Warning, "temp high");
        ecu.log(control::EventLevel::Error, "fault active");
    });

    std::vector<control::Event> events;
    ecu.agent().drain_events(events);
    CHECK_EQ(events.size(), std::size_t{3});
    CHECK(events[0].time == SimTime{10ms});
    CHECK(events[0].level == control::EventLevel::Info);
    CHECK(events[0].text == "booted");
    CHECK(events[1].time == SimTime{50ms});
    CHECK(events[1].level == control::EventLevel::Warning);
    CHECK(events[1].text == "temp high");
    CHECK(events[2].time == SimTime{50ms});
    CHECK(events[2].level == control::EventLevel::Error);
    CHECK(events[2].text == "fault active");
}

namespace {

class DrainingCanPort final : public can::Port
{
public:
    [[nodiscard]] can::TimeDomain time_domain() const noexcept override { return can::TimeDomain::Virtual; }
    [[nodiscard]] can::TransmitCapabilities transmit_capabilities() const noexcept override
    {
        return can::TransmitCapabilities::Correlated;
    }
    std::size_t release_before(SimTime now, can::FrameSink sink) override
    {
        std::size_t count = 0;
        while (!inbox.empty() && inbox.front().time < now)
        {
            sink(inbox.front());
            inbox.erase(inbox.begin());
            ++count;
        }
        return count;
    }
    can::SendResult send(const can::TimedFrame& frame) override { return send(frame, 0); }
    can::SendResult send(const can::TimedFrame& frame, std::uint64_t token) override
    {
        sent.emplace_back(frame.frame.id, token);
        return can::SendResult::Accepted;
    }
    std::size_t release_events_before(SimTime now, can::PortEventSink sink) override
    {
        std::size_t count = 0;
        while (!events.empty() && events.front().time < now)
        {
            sink(events.front());
            events.erase(events.begin());
            ++count;
        }
        return count;
    }

    std::vector<can::TimedFrame> inbox;
    std::vector<can::PortEvent> events;
    std::vector<std::pair<std::uint32_t, std::uint64_t>> sent;
};

class DrainingEthPort final : public eth::Port
{
public:
    [[nodiscard]] eth::TimeDomain time_domain() const noexcept override { return eth::TimeDomain::Virtual; }
    [[nodiscard]] eth::TransmitCapabilities transmit_capabilities() const noexcept override
    {
        return eth::TransmitCapabilities::Correlated;
    }
    std::size_t release_before(SimTime now, eth::FrameSink sink) override
    {
        std::size_t count = 0;
        while (!inbox.empty() && inbox.front().time < now)
        {
            sink(inbox.front());
            inbox.erase(inbox.begin());
            ++count;
        }
        return count;
    }
    eth::SendResult send(const eth::TimedFrame& frame) override { return send(frame, 0); }
    eth::SendResult send(const eth::TimedFrame&, std::uint64_t token) override
    {
        sent_tokens.push_back(token);
        return eth::SendResult::Accepted;
    }
    std::size_t release_events_before(SimTime now, eth::PortEventSink sink) override
    {
        std::size_t count = 0;
        while (!events.empty() && events.front().time < now)
        {
            sink(events.front());
            events.erase(events.begin());
            ++count;
        }
        return count;
    }

    std::vector<eth::TimedFrame> inbox;
    std::vector<eth::PortEvent> events;
    std::vector<std::uint64_t> sent_tokens;
};

class RecordingLinPort final : public vehicle_sil::lin::LinPort
{
public:
    void set_listener(vehicle_sil::lin::LinPortListener* l) override { listener = l; }
    void open() override {}
    void send_header(SimTime, vehicle_sil::lin::LinId id, std::uint8_t, vehicle_sil::lin::LinChecksumModel) override
    {
        headers_sent.push_back(id);
    }
    void send_frame(SimTime, const vehicle_sil::lin::LinFrame& frame) override { frames_sent.push_back(frame.id); }
    void send_go_to_sleep(SimTime) override { ++sleep_sent; }
    void respond(SimTime, const vehicle_sil::lin::LinFrame& frame) override { responses_sent.push_back(frame.id); }
    void send_wakeup(SimTime) override { ++wakeups_sent; }
    void resume() override {}

    vehicle_sil::lin::LinPortListener* listener = nullptr;
    std::vector<vehicle_sil::lin::LinId> headers_sent;
    std::vector<vehicle_sil::lin::LinId> frames_sent;
    std::vector<vehicle_sil::lin::LinId> responses_sent;
    int sleep_sent = 0;
    int wakeups_sent = 0;
};

class RecordingLinListener final : public vehicle_sil::lin::LinPortListener
{
public:
    void on_header(SimTime, vehicle_sil::lin::LinId id) override { headers.push_back(id); }
    void on_response(SimTime, const vehicle_sil::lin::LinFrame& frame, vehicle_sil::lin::LinResultStatus) override
    {
        responses.push_back(frame.id);
    }
    void on_go_to_sleep(SimTime) override { ++sleeps; }
    void on_wakeup(SimTime) override { ++wakeups; }

    std::vector<vehicle_sil::lin::LinId> headers;
    std::vector<vehicle_sil::lin::LinId> responses;
    int sleeps = 0;
    int wakeups = 0;
};

} // namespace

TEST_CASE(bus_connection_directional_gates_can_and_eth_preserve_tx_and_events_under_rx_block)
{
    using namespace std::chrono_literals;
    BusConnection conn;
    const auto* can1 = conn.register_bus("CAN1");
    const auto* can2 = conn.register_bus("CAN2");
    const auto* eth1 = conn.register_bus("ETH1");
    CHECK(can1 != nullptr && can2 != nullptr && eth1 != nullptr);
    CHECK(conn.register_bus("CAN1") == can1); // idempotent
    CHECK(conn.register_bus("") == nullptr);

    DrainingCanPort rawCan1;
    DrainingCanPort rawCan2;
    DrainingEthPort rawEth1;
    GatedCanPort gateCan1(rawCan1, conn, can1);
    GatedCanPort gateCan2(rawCan2, conn, can2);
    GatedEthPort gateEth1(rawEth1, conn, eth1);

    const can::TimedFrame cf{SimTime{10ms}, can::Frame{0x123, can::IdFormat::Standard, 1, {0x42}}};
    std::array<std::uint8_t, eth::kHeaderBytes> ethBytes{};
    const eth::TimedFrame ef{SimTime{10ms}, *eth::Frame::from(ethBytes)};

    // RX-only block on CAN1 & ETH1: TX and PortEvents pass; RX frames are drained and dropped; CAN2 unaffected.
    conn.set_bus_rx("CAN1", false);
    conn.set_bus_rx("ETH1", false);
    rawCan1.inbox.push_back(cf);
    can::PortEvent canEv{};
    canEv.kind = can::PortEvent::Kind::TransmitCompleted;
    canEv.time = SimTime{10ms};
    canEv.id = 0x123;
    canEv.token = 7;
    rawCan1.events.push_back(canEv);
    rawCan2.inbox.push_back(cf);
    rawEth1.inbox.push_back(ef);
    eth::PortEvent ethEv{};
    ethEv.kind = eth::PortEvent::Kind::TransmitCompleted;
    ethEv.time = SimTime{10ms};
    ethEv.token = 9;
    rawEth1.events.push_back(ethEv);

    CHECK(gateCan1.send(cf, 7) == can::SendResult::Accepted);
    CHECK(gateEth1.send(ef, 9) == eth::SendResult::Accepted);
    CHECK_EQ(rawCan1.sent.size(), 1u);
    CHECK_EQ(rawEth1.sent_tokens.size(), 1u);

    std::size_t can1Rx = 0, can2Rx = 0, eth1Rx = 0;
    std::size_t can1Ev = 0, eth1Ev = 0;
    CHECK_EQ(gateCan1.release_before(SimTime{20ms}, [&](const can::TimedFrame&) { ++can1Rx; }), 0u);
    CHECK_EQ(rawCan1.inbox.size(), 0u); // drained and discarded
    CHECK_EQ(gateCan1.release_events_before(SimTime{20ms}, [&](const can::PortEvent&) { ++can1Ev; }), 1u);
    CHECK_EQ(can1Rx, 0u);
    CHECK_EQ(can1Ev, 1u);

    CHECK_EQ(gateCan2.release_before(SimTime{20ms}, [&](const can::TimedFrame&) { ++can2Rx; }), 1u);
    CHECK_EQ(can2Rx, 1u);

    CHECK_EQ(gateEth1.release_before(SimTime{20ms}, [&](const eth::TimedFrame&) { ++eth1Rx; }), 0u);
    CHECK_EQ(rawEth1.inbox.size(), 0u); // drained and discarded
    CHECK_EQ(gateEth1.release_events_before(SimTime{20ms}, [&](const eth::PortEvent&) { ++eth1Ev; }), 1u);
    CHECK_EQ(eth1Rx, 0u);
    CHECK_EQ(eth1Ev, 1u);

    // TX-only block on CAN1: send fails, RX passes.
    conn.set_bus_rx("CAN1", true);
    conn.set_bus_tx("CAN1", false);
    rawCan1.inbox.push_back(cf);
    CHECK(gateCan1.send(cf, 8) == can::SendResult::Failed);
    CHECK_EQ(gateCan1.release_before(SimTime{20ms}, [&](const can::TimedFrame&) { ++can1Rx; }), 1u);
    CHECK_EQ(can1Rx, 1u);

    // Global ecu.connected = false overrides per-bus true.
    conn.set_bus_tx("CAN1", true);
    conn.begin_step(SimTime{30ms});
    conn.set(false);
    CHECK(gateCan1.send(cf, 10) == can::SendResult::Failed);
    CHECK(gateCan2.send(cf, 10) == can::SendResult::Failed);
}

TEST_CASE(gated_lin_port_checks_tx_on_respond_and_rx_on_response)
{
    using namespace std::chrono_literals;
    namespace lin = vehicle_sil::lin;

    BusConnection conn;
    const auto* linBus = conn.register_bus("LIN1");

    // Master port: rx-only block snapshots kNone on send_header() so slave response is dropped,
    // while send_frame() (master-published frame TX completion) still passes on_response().
    RecordingLinPort innerMaster;
    RecordingLinListener masterListener;
    vehicle_sil::detail::GatedLinPort masterGate(innerMaster, conn, lin::LinRole::Master, linBus);
    masterGate.set_listener(&masterListener);

    lin::LinFrame frame{};
    frame.id = 0x11;
    frame.data_length = 1;
    lin::LinFrame masterFrame{};
    masterFrame.id = 0x10;
    masterFrame.data_length = 1;

    conn.set_bus_rx("LIN1", false);
    masterGate.send_header(SimTime{10ms}, 0x11, 1, lin::LinChecksumModel::Enhanced);
    CHECK_EQ(innerMaster.headers_sent.size(), 1u);
    innerMaster.listener->on_response(SimTime{10ms}, frame, lin::LinResultStatus::Ok);
    CHECK(masterListener.responses.empty()); // blocked by bus rx gate snapshotted at send_header()

    // Master-published frame while rx == false, tx == true: TX completion passes on_response().
    masterGate.send_frame(SimTime{15ms}, masterFrame);
    CHECK_EQ(innerMaster.frames_sent.size(), 1u);
    innerMaster.listener->on_response(SimTime{15ms}, masterFrame, lin::LinResultStatus::Ok);
    CHECK_EQ(masterListener.responses.size(), 1u);
    CHECK_EQ(masterListener.responses[0], static_cast<lin::LinId>(0x10));

    // Re-enable rx, send header, then toggle rx=false mid-slot: response still passes deterministically.
    conn.set_bus_rx("LIN1", true);
    masterGate.send_header(SimTime{20ms}, 0x11, 1, lin::LinChecksumModel::Enhanced);
    conn.set_bus_rx("LIN1", false);
    innerMaster.listener->on_response(SimTime{20ms}, frame, lin::LinResultStatus::Ok);
    CHECK_EQ(masterListener.responses.size(), 2u);
    CHECK_EQ(masterListener.responses[1], static_cast<lin::LinId>(0x11));
    conn.set_bus_rx("LIN1", true);

    // Slave port: tx-only block allows on_header/on_response, blocks respond() and send_wakeup().
    RecordingLinPort innerSlave;
    RecordingLinListener slaveListener;
    vehicle_sil::detail::GatedLinPort slaveGate(innerSlave, conn, lin::LinRole::Slave, linBus);
    slaveGate.set_listener(&slaveListener);

    conn.set_bus_tx("LIN1", false);
    innerSlave.listener->on_header(SimTime{20ms}, 0x11);
    innerSlave.listener->on_response(SimTime{20ms}, frame, lin::LinResultStatus::Ok);
    CHECK_EQ(slaveListener.headers.size(), 1u);
    CHECK_EQ(slaveListener.responses.size(), 1u);
    slaveGate.respond(SimTime{20ms}, frame);
    slaveGate.send_wakeup(SimTime{20ms});
    CHECK(innerSlave.responses_sent.empty());
    CHECK_EQ(innerSlave.wakeups_sent, 0);

    conn.set_bus_tx("LIN1", true);
    slaveGate.respond(SimTime{20ms}, frame);
    CHECK_EQ(innerSlave.responses_sent.size(), 1u);
}

TEST_CASE(bus_connection_declare_buses_is_atomic_on_direct_agent_name_clash)
{
    namespace control = vehicle_sil::control;
    vehicle_sil::detail::EcuAgent holder("TestEcu: ", [&holder](control::Agent& a) {
        a.bind_driver({}, [&holder] {
            holder.declare_bus_variables();
            holder.end_declarations();
        });
    });
    static_cast<void>(holder.register_bus("CAN1"));
    bool clash = false;
    holder.get().input("ecu.bus.CAN1.rx", &clash);
    CHECK_EQ(holder.get().schema().size(), std::size_t{2}); // ecu.connected + direct ecu.bus.CAN1.rx

    // complete_schema() must fail atomically without partially registering .connected or .tx.
    CHECK(vehicle_sil::unit::throws<std::invalid_argument>([&] { holder.get().complete_schema(); }));
    CHECK_EQ(holder.get().schema().size(), std::size_t{2});

    const auto described = holder.described_variables();
    std::size_t connected_count = 0;
    std::size_t tx_count = 0;
    for (const auto& info : described)
    {
        if (info.name == "ecu.bus.CAN1.connected")
        {
            ++connected_count;
        }
        if (info.name == "ecu.bus.CAN1.tx")
        {
            ++tx_count;
        }
    }
    CHECK_EQ(connected_count, std::size_t{1});
    CHECK_EQ(tx_count, std::size_t{1});
}

TEST_CASE(bus_connection_pre_start_disconnect_blocks_tx_and_time_zero_rx_unlike_operational_t0_disconnect)
{
    using namespace std::chrono_literals;
    namespace control = vehicle_sil::control;
    namespace lin = vehicle_sil::lin;

    const can::TimedFrame can_t0{SimTime{}, can::Frame{0x123, can::IdFormat::Standard, 1, {0x11}}};
    const can::TimedFrame can_t1ns{SimTime{1ns}, can::Frame{0x123, can::IdFormat::Standard, 1, {0x22}}};
    std::array<std::uint8_t, eth::kHeaderBytes> eth_bytes{};
    const eth::TimedFrame eth_t0{SimTime{}, *eth::Frame::from(eth_bytes)};
    const eth::TimedFrame eth_t1ns{SimTime{1ns}, *eth::Frame::from(eth_bytes)};

    // 1. Pre-start disconnect (before begin_step): blocks TX and both t=0 and t=1ns RX, with no
    //    change timestamp or reconnect callback.
    {
        BusConnection pre;
        int reconnects = 0;
        pre.set_on_reconnect([&] { ++reconnects; });

        pre.set(false);
        CHECK(!pre.connected());
        CHECK(!pre.connected_for(SimTime{}));
        CHECK(!pre.connected_for(SimTime{1ns}));
        CHECK_EQ(reconnects, 0);

        DrainingCanPort raw_can;
        DrainingEthPort raw_eth;
        RecordingLinPort raw_lin;
        RecordingLinListener lin_listener;
        GatedCanPort gate_can(raw_can, pre);
        GatedEthPort gate_eth(raw_eth, pre);
        vehicle_sil::detail::GatedLinPort gate_lin(raw_lin, pre, lin::LinRole::Slave);
        gate_lin.set_listener(&lin_listener);

        raw_can.inbox = {can_t0, can_t1ns};
        raw_eth.inbox = {eth_t0, eth_t1ns};
        CHECK(gate_can.send(can_t0) == can::SendResult::Failed);
        CHECK(gate_eth.send(eth_t0) == eth::SendResult::Failed);
        std::size_t can_rx = 0, eth_rx = 0;
        CHECK_EQ(gate_can.release_before(SimTime{1ms}, [&](const can::TimedFrame&) { ++can_rx; }), 0u);
        CHECK_EQ(gate_eth.release_before(SimTime{1ms}, [&](const eth::TimedFrame&) { ++eth_rx; }), 0u);
        CHECK_EQ(can_rx, 0u);
        CHECK_EQ(eth_rx, 0u);
        raw_lin.listener->on_header(SimTime{}, 0x11);
        CHECK(lin_listener.headers.empty());

        // Entering the first step at t=0 preserves pre-start disconnect for both TX and t=0 RX.
        pre.begin_step(SimTime{});
        CHECK(!pre.connected());
        CHECK(!pre.connected_for(SimTime{}));
        CHECK(!pre.connected_for(SimTime{1ns}));

        // Reconnecting operationally at t=0 fires on_reconnect once, enables TX immediately, keeps
        // t=0 RX blocked (previous_ == false), and enables RX at 1 ns.
        pre.set(true);
        CHECK_EQ(reconnects, 1);
        CHECK(pre.connected());
        CHECK(!pre.connected_for(SimTime{}));
        CHECK(pre.connected_for(SimTime{1ns}));
    }

    // 2. Pre-start false -> true toggle before begin_step: no reconnect fired, returns to default.
    {
        BusConnection toggle;
        int reconnects = 0;
        toggle.set_on_reconnect([&] { ++reconnects; });
        toggle.set(false);
        toggle.set(true);
        CHECK_EQ(reconnects, 0);
        CHECK(toggle.connected());
        CHECK(toggle.connected_for(SimTime{}));
        toggle.begin_step(SimTime{});
        toggle.set(false);
        CHECK(!toggle.connected());
        CHECK(toggle.connected_for(SimTime{}));
        CHECK(!toggle.connected_for(SimTime{1ns}));
    }

    // 3. Operational disconnect at t=0 (after begin_step(0)): blocks TX, KEEPS t=0 RX, blocks 1 ns RX.
    //    Proves pre-start is tracked by unset now_, never by timestamp == 0.
    {
        BusConnection op;
        int reconnects = 0;
        op.set_on_reconnect([&] { ++reconnects; });
        op.begin_step(SimTime{});
        op.set(false);

        CHECK(!op.connected());
        CHECK(op.connected_for(SimTime{}));
        CHECK(!op.connected_for(SimTime{1ns}));

        DrainingCanPort raw_can;
        GatedCanPort gate_can(raw_can, op);
        raw_can.inbox = {can_t0, can_t1ns};
        CHECK(gate_can.send(can_t0) == can::SendResult::Failed);
        std::vector<SimTime> received_times;
        CHECK_EQ(gate_can.release_before(SimTime{1ms}, [&](const can::TimedFrame& f) { received_times.push_back(f.time); }),
                 1u);
        CHECK((received_times == std::vector<SimTime>{SimTime{}}));

        // Same-step false -> true at t=0 does not fire on_reconnect.
        op.set(true);
        CHECK_EQ(reconnects, 0);
        CHECK(op.connected());
        CHECK(op.connected_for(SimTime{}));
        CHECK(op.connected_for(SimTime{1ns}));
    }

    // 4. Late-start ECU whose first step is at t=50ms: pre-start disconnect blocks t=50ms RX too;
    //    operational reconnect at t=50ms fires on_reconnect and opens RX after 50ms.
    {
        BusConnection late;
        int reconnects = 0;
        late.set_on_reconnect([&] { ++reconnects; });
        late.set(false);
        late.begin_step(SimTime{50ms});
        CHECK(!late.connected());
        CHECK(!late.connected_for(SimTime{}));
        CHECK(!late.connected_for(SimTime{50ms}));
        CHECK(!late.connected_for(SimTime{50ms} + 1ns));

        late.set(true);
        CHECK_EQ(reconnects, 1);
        CHECK(late.connected());
        CHECK(!late.connected_for(SimTime{50ms}));
        CHECK(late.connected_for(SimTime{50ms} + 1ns));
    }

    // 5. Through Agent + BusConnection::declare + detail::apply_initial_inputs: ecu.connected=false
    //    blocks TX and t=0 RX before begin_step() and at first step t=0.
    {
        BusConnection conn;
        control::Agent agent;
        conn.declare(agent);
        const std::array<control::Write, 1> writes = {{{std::string(vehicle_sil::detail::kConnectedVariable), false}}};
        control::detail::apply_initial_inputs(agent, writes);
        CHECK(!conn.connected());
        CHECK(!conn.connected_for(SimTime{}));
        CHECK(!conn.connected_for(SimTime{1ns}));
        conn.begin_step(SimTime{});
        CHECK(!conn.connected());
        CHECK(!conn.connected_for(SimTime{}));
    }
}
