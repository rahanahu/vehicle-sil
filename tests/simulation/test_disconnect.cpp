// SPDX-License-Identifier: MIT
//
// The input ecu.connected that every ECU has: an ECU taken off its buses and put back while it
// runs, on the local virtual buses (in both orders of the ECUs) and on SIL Kit. J1939 and raw
// CAN: the others stop hearing it and it stops hearing them, with the frames stamped at the
// steps of the changes decided alike; its sends fail; it announces its address again when it
// comes back (or not, NetworkOptions::on_reconnect), which finds a node that took its address
// meanwhile. Ethernet: as raw CAN (its frames do not leave and are counted as dropped, and it
// hears none). LIN: a master off the bus gets no responses and its slaves no headers, except for
// the header it sent before it went off; a slave off the bus answers nothing and hears nothing.
// The records must be the same on every runtime and order.
#include "test_harness.hpp"

#include "vehicle_sil/simulation/simulation.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace {

using namespace std::chrono_literals;
using vehicle_sil::Ecu;
using vehicle_sil::SilKitOptions;
using vehicle_sil::SimTime;
using vehicle_sil::Simulation;
namespace can = vehicle_sil::can;
namespace eth = vehicle_sil::eth;
namespace j1939 = vehicle_sil::j1939;
namespace lin = vehicle_sil::lin;
namespace control = vehicle_sil::control;

constexpr j1939::Pgn kSpeed{0xFF10}; // the engine's, every 100 ms
constexpr j1939::Pgn kDash{0xFF20};  // the dashboard's, every 10 ms
constexpr lin::LinId kCommand = 0x10; // the master's frame
constexpr lin::LinId kStatus = 0x11;  // the slave's frame

SimTime at(std::chrono::milliseconds ms) { return SimTime{} + ms; }

constexpr eth::MacAddress kEngineMac{{0x02, 0x00, 0x00, 0x00, 0x00, 0x01}};
constexpr eth::MacAddress kDashMac{{0x02, 0x00, 0x00, 0x00, 0x00, 0x02}};

/// A broadcast frame from `source` with an EtherType of the local experimental range and one byte.
eth::Frame eth_frame(const eth::MacAddress& source, std::uint8_t value)
{
    std::array<std::uint8_t, eth::kHeaderBytes + 1> bytes{};
    std::copy(eth::kBroadcast.bytes.begin(), eth::kBroadcast.bytes.end(), bytes.begin());
    std::copy(source.bytes.begin(), source.bytes.end(), bytes.begin() + 6);
    bytes[12] = 0x88;
    bytes[13] = 0xB5;
    bytes[14] = value;
    return *eth::Frame::from(bytes);
}

long long ms_of(SimTime t) { return static_cast<long long>(t.time_since_epoch() / 1ms); }

j1939::Name name(std::uint32_t identity) { return j1939::Name{}.set_identity_number(identity).set_manufacturer_code(0x7F0); }

j1939::NetworkOptions on_reconnect(j1939::OnReconnect what)
{
    j1939::NetworkOptions options;
    options.on_reconnect = what;
    return options;
}

/// Sends its speed every 100 ms on J1939 (a node with a NAME), a raw 11-bit frame and an Ethernet
/// frame every 100 ms, hears the dashboard (J1939 and Ethernet), and runs a LIN schedule of its own frame and the slave's.
class Engine
{
public:
    explicit Engine(Ecu& ecu) :
      network(ecu.j1939("J1939_CAN")),
      node(network.add_node({0x00, name(7)})),
      raw(ecu.can("RAW")),
      ethernet(ecu.ethernet("ETH", {.mac = kEngineMac})),
      master(ecu.lin_master("LIN", {{kCommand, 1, lin::LinChecksumModel::Enhanced, 10ms, lin::LinPublisher::Master},
                                    {kStatus, 1, lin::LinChecksumModel::Enhanced, 10ms, lin::LinPublisher::Slave}}))
    {
        ecu.every(100ms, [this](SimTime) {
            const std::array<std::uint8_t, 1> data{0x42};
            static_cast<void>(node.send(kSpeed, data));
            static_cast<void>(raw.send(can::Frame{0x100, can::IdFormat::Standard, 1, {0x42}}));
            static_cast<void>(ethernet.send(eth_frame(kEngineMac, 0x42)));
        });
        ethernet.on_frame([this](const eth::TimedFrame& f) { eth_heard.push_back(ms_of(f.time)); });
        node.on_message(kDash, [this](const j1939::Message& m) { heard.push_back(ms_of(m.time)); });
        master.on_result([this](const lin::LinScheduleResult& r) {
            results.push_back(std::to_string(ms_of(r.header_time)) + " " + std::to_string(r.id) + " " +
                              (r.status == lin::LinResultStatus::Ok ? "ok" : "none"));
        });
        ecu.on_step([this](SimTime) { master.set_frame_data(kCommand, std::array<std::uint8_t, 1>{0x01}); });
    }
    j1939::Network& network;
    j1939::Node& node;
    can::RawChannel& raw;
    eth::Channel& ethernet;
    lin::LinMaster& master;
    std::vector<long long> heard;      ///< the times of the dashboard's messages received
    std::vector<long long> eth_heard;  ///< the times of the dashboard's Ethernet frames received
    std::vector<std::string> results; ///< "<header ms> <id> ok|none"
};

/// Sends every 10 ms; hears the engine's speed, its raw frames and its address claims.
class Dashboard
{
public:
    explicit Dashboard(Ecu& ecu)
    {
        auto& node = ecu.j1939("J1939_CAN").add_node({0x28, name(8)});
        node.on_message(kSpeed, [this](const j1939::Message& m) { speeds.push_back(ms_of(m.time)); });
        node.on_message(j1939::kPgnAddressClaimed, [this](const j1939::Message& m) {
            if (m.source == 0x00)
            {
                claims.push_back(ms_of(m.time));
            }
        });
        ecu.every(10ms, [&node](SimTime) {
            const std::array<std::uint8_t, 1> data{0x01};
            static_cast<void>(node.send(kDash, data));
        });
        ecu.can("RAW").on_frame([this](const can::TimedFrame& f) { raw.push_back(ms_of(f.time)); });
        auto& ethernet = ecu.ethernet("ETH", {.mac = kDashMac});
        ethernet.on_frame([this](const eth::TimedFrame& f) { eth.push_back(ms_of(f.time)); });
        ecu.every(10ms, [&ethernet](SimTime) { static_cast<void>(ethernet.send(eth_frame(kDashMac, 0x01))); });
    }
    std::vector<long long> eth;    ///< the times of the engine's Ethernet frames received
    std::vector<long long> speeds; ///< the times of the speeds received
    std::vector<long long> claims; ///< the times of the engine's Address Claimed
    std::vector<long long> raw;    ///< the times of the engine's raw frames received
};

/// The LIN slave: answers kStatus, receives kCommand.
class Door
{
public:
    explicit Door(Ecu& ecu) : slave(ecu.lin_slave("LIN", lin::LinSlaveOptions{{kCommand}, std::nullopt}))
    {
        slave.on_frame([this](const lin::LinReceivedFrame& f) { frames.push_back(ms_of(f.header_time)); });
        ecu.on_step([this](SimTime now) { slave.set_response(now, kStatus, std::array<std::uint8_t, 1>{0x5A}); });
    }
    lin::LinSlave& slave;
    std::vector<long long> frames; ///< the header times of the commands received
};

struct Records
{
    std::vector<std::string> results;
    std::vector<long long> speeds;
    std::vector<long long> claims;
    std::vector<long long> raw;
    std::vector<long long> heard;
    std::vector<long long> frames;
    std::uint64_t send_failures = 0;
    std::uint64_t raw_dropped = 0;
    std::vector<long long> eth;
    std::vector<long long> eth_heard;
    std::uint64_t eth_dropped = 0;
    std::vector<control::CommandResult> writes;
};

void write(Ecu& ecu, std::uint64_t seq, bool connected, std::chrono::milliseconds when)
{
    CHECK(ecu.agent().submit({seq, {{"ecu.connected", connected}}, at(when)}).status == control::SubmitStatus::Queued);
}

/// Engine off its buses from 300 to 600 ms, off and on again within its step at 800 ms; Door off
/// from 1000 to 1200 ms. `door_first`: on the local buses the slave steps before the master, so
/// its change at 1000 ms has taken effect when the header stamped 1000 ms reaches it.
Records run(std::optional<SilKitOptions> silkit, bool door_first)
{
    Simulation sim(silkit);
    Door* door = door_first ? &sim.add<Door>("Door", 5ms) : nullptr;
    auto& engine = sim.add<Engine>("Engine", 10ms);
    auto& dashboard = sim.add<Dashboard>("Dashboard", 5ms);
    if (door == nullptr)
    {
        door = &sim.add<Door>("Door", 5ms);
    }
    write(sim.ecu("Engine"), 1, false, 300ms);
    write(sim.ecu("Engine"), 2, true, 600ms);
    write(sim.ecu("Engine"), 3, false, 800ms);
    write(sim.ecu("Engine"), 4, true, 800ms);
    write(sim.ecu("Door"), 1, false, 1000ms);
    write(sim.ecu("Door"), 2, true, 1200ms);
    sim.run_for(1400ms);
    Records out{engine.results,
                dashboard.speeds,
                dashboard.claims,
                dashboard.raw,
                engine.heard,
                door->frames,
                engine.network.statistics().send_failures,
                engine.raw.statistics().frames_dropped,
                dashboard.eth,
                engine.eth_heard,
                engine.ethernet.statistics().frames_dropped,
                {}};
    sim.ecu("Engine").agent().drain_results(out.writes);
    sim.ecu("Door").agent().drain_results(out.writes);
    return out;
}

bool in(long long t, long long from, long long to) { return t >= from && t < to; }

bool has(const std::vector<long long>& v, long long t) { return std::find(v.begin(), v.end(), t) != v.end(); }

void check(const Records& r)
{
    CHECK_EQ(r.writes.size(), std::size_t{6});
    for (const auto& w : r.writes)
    {
        CHECK(w.status == control::CommandStatus::Applied);
    }
    // J1939 and raw CAN, sent by the engine: those of 300, 400 and 500 ms did not leave (failed
    // sends), the others arrived (also at 800 ms: off and on again in that step).
    const std::vector<long long> sent{0, 100, 200, 600, 700, 800, 900, 1000, 1100, 1200, 1300};
    CHECK(r.speeds == sent);
    CHECK(r.raw == sent);
    CHECK_EQ(r.send_failures, std::uint64_t{3});
    CHECK_EQ(r.raw_dropped, std::uint64_t{3});
    // Received by the engine: what was stamped up to its change at 300 ms, nothing up to and with
    // the change back at 600 ms, everything after.
    std::vector<long long> heard;
    for (long long t = 0; t < 1390; t += 10) // the one of 1390 ms would arrive at 1400 ms
    {
        if (t <= 300 || t > 600)
        {
            heard.push_back(t);
        }
    }
    CHECK(r.heard == heard);
    // Ethernet: the same as raw CAN in both directions.
    CHECK(r.eth == sent);
    CHECK_EQ(r.eth_dropped, std::uint64_t{3});
    CHECK(r.eth_heard == heard);
    // The first claim, and the claim the engine sends again when it comes back at 600 ms (not at
    // 800 ms: it was not off before that step).
    CHECK(r.claims == (std::vector<long long>{0, 600}));
    // LIN, Engine (the master) off from 300 to 600 ms: no response to any header of it, and the
    // slave gets none of its frames. Door off from 1000 to 1200 ms: its frame is not answered and
    // it hears no command; what was stamped at 1000 ms (before its change took effect) it still
    // hears, what was stamped at 1200 ms not yet.
    CHECK(!r.results.empty());
    for (const auto& line : r.results)
    {
        const long long t = std::stoll(line);
        const bool status_frame = line.find(" " + std::to_string(kStatus) + " ") != std::string::npos;
        const bool lost = in(t, 300, 600) || (status_frame && t > 1000 && t <= 1200);
        CHECK_EQ(line.substr(line.size() - 4) == "none", lost);
    }
    for (const long long t : r.frames)
    {
        CHECK(!in(t, 300, 600) && !(t > 1000 && t <= 1200));
    }
    CHECK(has(r.frames, 280) && has(r.frames, 600) && has(r.frames, 1000) && has(r.frames, 1220));
    CHECK(r.frames.size() > 40);
}

bool same(const Records& a, const Records& b)
{
    return a.results == b.results && a.speeds == b.speeds && a.claims == b.claims && a.raw == b.raw &&
           a.heard == b.heard && a.frames == b.frames && a.eth == b.eth && a.eth_heard == b.eth_heard;
}

/// A LIN master with a step much shorter than its slot: only the slave's frame, every 10 ms.
class FastMaster
{
public:
    explicit FastMaster(Ecu& ecu) :
      master(ecu.lin_master("LIN", {{kStatus, 1, lin::LinChecksumModel::Enhanced, 10ms, lin::LinPublisher::Slave}}))
    {
        master.on_result([this](const lin::LinScheduleResult& r) {
            results.push_back(std::to_string(ms_of(r.header_time)) + (r.status == lin::LinResultStatus::Ok ? " ok" : " none"));
        });
    }
    lin::LinMaster& master;
    std::vector<std::string> results; ///< "<header ms> ok|none"
};

/// The master (step 1 ms) off its bus from 101 ms (in the slot of the header of 100 ms) to 205 ms.
std::vector<std::string> run_fast_master(std::optional<SilKitOptions> silkit, bool slave_first)
{
    Simulation sim(silkit);
    if (slave_first)
    {
        sim.add<Door>("Door", 5ms);
    }
    auto& body = sim.add<FastMaster>("Body", 1ms);
    if (!slave_first)
    {
        sim.add<Door>("Door", 5ms);
    }
    write(sim.ecu("Body"), 1, false, 101ms);
    write(sim.ecu("Body"), 2, true, 205ms);
    sim.run_for(260ms);
    return body.results;
}

/// A node with a NAME at 0x00 that sends nothing on its own.
class Claimer
{
public:
    Claimer(Ecu& ecu, j1939::OnReconnect what) : node(ecu.j1939("J1939_CAN", on_reconnect(what)).add_node({0x00, name(7)})) {}
    j1939::Node& node;
};

/// Takes 0x00 at 400 ms with a NAME of higher priority than the claimer's.
class Rival
{
public:
    explicit Rival(Ecu& ecu)
    {
        auto& network = ecu.j1939("J1939_CAN");
        ecu.at(at(400ms), [this, &network](SimTime) { node = &network.add_node({0x00, name(1)}); });
    }
    j1939::Node* node = nullptr;
};

/// "<claimer state> <address> / <rival state> <address>" after the claimer was off from 300 to
/// 600 ms, while the rival took its address.
std::string run_contention(std::optional<SilKitOptions> silkit, j1939::OnReconnect what)
{
    Simulation sim(silkit);
    auto& claimer = sim.add<Claimer>("Claimer", 10ms, what);
    auto& rival = sim.add<Rival>("Rival", 10ms);
    write(sim.ecu("Claimer"), 1, false, 300ms);
    write(sim.ecu("Claimer"), 2, true, 600ms);
    sim.run_for(1000ms);
    const auto shown = [](const j1939::Node& n) {
        return std::to_string(static_cast<int>(n.address_state())) + " " + std::to_string(n.address());
    };
    return shown(claimer.node) + " / " + (rival.node != nullptr ? shown(*rival.node) : "none");
}

} // namespace

TEST_CASE(disconnect_takes_an_ecu_off_its_buses_and_back_locally_and_on_silkit)
{
    const Records local = run(std::nullopt, true);
    const Records reversed = run(std::nullopt, false);
    const Records silkit = run(SilKitOptions{}, true);
    check(local);
    check(reversed);
    check(silkit);
    CHECK(same(local, reversed));
    CHECK(same(local, silkit));
}

TEST_CASE(disconnect_a_lin_master_in_the_middle_of_a_slot_keeps_the_response_to_the_header_it_sent)
{
    // The header of 100 ms went out before the master went off: its response counts, whenever it
    // arrives (on SIL Kit possibly after the master's step at 101 ms). The headers of 110 to
    // 200 ms did not go out; the one of 210 ms did. (At 0 ms the slave has no value yet.)
    std::vector<std::string> expected;
    for (int t = 0; t < 250; t += 10)
    {
        expected.push_back(std::to_string(t) + (t == 0 || (t > 100 && t < 210) ? " none" : " ok"));
    }
    CHECK(run_fast_master(std::nullopt, false) == expected);
    CHECK(run_fast_master(std::nullopt, true) == expected);
    for (int i = 0; i < 4; ++i)
    {
        CHECK(run_fast_master(SilKitOptions{}, i % 2 == 0) == expected);
    }
}

TEST_CASE(disconnect_j1939_on_reconnect_finds_a_node_that_took_the_address_or_not)
{
    // Announce (the default): the claimer's claim meets the rival's higher priority NAME, so it
    // cannot claim (state 4, address 254) and the rival keeps 0x00 (claimed, 3). Nothing: both
    // still think they own 0x00 (nobody sent anything).
    const std::string announce = "4 254 / 3 0";
    const std::string nothing = "3 0 / 3 0";
    CHECK(run_contention(std::nullopt, j1939::OnReconnect::Announce) == announce);
    CHECK(run_contention(SilKitOptions{}, j1939::OnReconnect::Announce) == announce);
    CHECK(run_contention(std::nullopt, j1939::OnReconnect::Nothing) == nothing);
    CHECK(run_contention(SilKitOptions{}, j1939::OnReconnect::Nothing) == nothing);
}

TEST_CASE(disconnect_reports_flush_dropped_tx_tokens_for_can_and_ethernet)
{
    struct Result
    {
        std::vector<can::TransmitEvent> can_tx;
        std::vector<eth::TransmitEvent> eth_tx;
        std::vector<long long> can_step_ms;
        std::vector<long long> eth_step_ms;
        can::RawChannelStatistics can_stats;
        eth::ChannelStatistics eth_stats;
    };
    const auto run_drop = [](std::optional<SilKitOptions> silkit) {
        Simulation sim(silkit);
        Ecu& ecu = sim.add_ecu("Engine", 10ms);
        auto& raw = ecu.can("RAW");
        auto& ethernet = ecu.ethernet("ETH", {.mac = kEngineMac});
        CHECK(raw.transmit_capabilities() == can::TransmitCapabilities::Correlated);
        CHECK(ethernet.transmit_capabilities() == eth::TransmitCapabilities::Correlated);

        std::vector<can::TransmitEvent> stepCanTx;
        std::vector<eth::TransmitEvent> stepEthTx;
        Result out;
        bool inStep = false;
        raw.on_transmit([&](const can::TransmitEvent& ev) {
            CHECK(!inStep);
            stepCanTx.push_back(ev);
        });
        ethernet.on_transmit([&](const eth::TransmitEvent& ev) {
            CHECK(!inStep);
            stepEthTx.push_back(ev);
        });
        ecu.on_step([&](SimTime now) {
            inStep = true;
            for (const auto& ev : stepCanTx)
            {
                CHECK(now > ev.send_time);
                out.can_tx.push_back(ev);
                out.can_step_ms.push_back(ms_of(now));
            }
            for (const auto& ev : stepEthTx)
            {
                CHECK(now > ev.send_time);
                out.eth_tx.push_back(ev);
                out.eth_step_ms.push_back(ms_of(now));
            }
            stepCanTx.clear();
            stepEthTx.clear();

            if (now == at(0ms))
            {
                CHECK(raw.send(can::Frame{0x100, can::IdFormat::Standard, 1, {0x11}}, 0) == can::RawSendStatus::Ok);
                CHECK(ethernet.send(eth_frame(kEngineMac, 0x11), 0) == eth::SendStatus::Ok);
            }
            else if (now == at(10ms))
            {
                // Disconnected in step 10ms: send() succeeds, flush() drops via GatedCanPort/GatedEthPort.
                const std::array<std::uint64_t, 3> tokens{0, 7, 42};
                for (const std::uint64_t tok : tokens)
                {
                    CHECK(raw.send(can::Frame{0x100, can::IdFormat::Standard, 1, {0x22}}, tok) == can::RawSendStatus::Ok);
                    CHECK(ethernet.send(eth_frame(kEngineMac, 0x22), tok) == eth::SendStatus::Ok);
                }
            }
            else if (now == at(20ms))
            {
                // Reconnected in step 20ms: sends succeed and complete in step 30ms.
                CHECK(raw.send(can::Frame{0x100, can::IdFormat::Standard, 1, {0x33}}, 99) == can::RawSendStatus::Ok);
                CHECK(ethernet.send(eth_frame(kEngineMac, 0x33), 99) == eth::SendStatus::Ok);
            }
            inStep = false;
        });

        write(ecu, 1, false, 10ms);
        write(ecu, 2, true, 20ms);
        sim.run_for(40ms);
        out.can_stats = raw.statistics();
        out.eth_stats = ethernet.statistics();
        return out;
    };

    const Result local = run_drop(std::nullopt);
    const Result silkit = run_drop(SilKitOptions{});

    const std::vector<can::TransmitEvent> expectedCan{
        {can::TransmitEvent::Kind::Completed, 0, 0x100, at(0ms), at(0ms)},
        {can::TransmitEvent::Kind::Failed, 0, 0x100, at(10ms), at(10ms)},
        {can::TransmitEvent::Kind::Failed, 7, 0x100, at(10ms), at(10ms)},
        {can::TransmitEvent::Kind::Failed, 42, 0x100, at(10ms), at(10ms)},
        {can::TransmitEvent::Kind::Completed, 99, 0x100, at(20ms), at(20ms)},
    };
    const std::vector<eth::TransmitEvent> expectedEth{
        {eth::TransmitEvent::Kind::Completed, 0, at(0ms), at(0ms)},
        {eth::TransmitEvent::Kind::Failed, 0, at(10ms), at(10ms)},
        {eth::TransmitEvent::Kind::Failed, 7, at(10ms), at(10ms)},
        {eth::TransmitEvent::Kind::Failed, 42, at(10ms), at(10ms)},
        {eth::TransmitEvent::Kind::Completed, 99, at(20ms), at(20ms)},
    };
    const std::vector<long long> expectedSteps{10, 20, 20, 20, 30};

    for (const Result& r : {local, silkit})
    {
        CHECK(r.can_tx == expectedCan);
        CHECK(r.eth_tx == expectedEth);
        CHECK(r.can_step_ms == expectedSteps);
        CHECK(r.eth_step_ms == expectedSteps);
        CHECK_EQ(r.can_stats.frames_sent, 2u);
        CHECK_EQ(r.can_stats.frames_dropped, 3u);
        CHECK_EQ(r.can_stats.transmit_completed, 2u);
        CHECK_EQ(r.can_stats.transmit_failed, 3u);
        CHECK_EQ(r.can_stats.outstanding, 0u);
        CHECK_EQ(r.eth_stats.frames_sent, 2u);
        CHECK_EQ(r.eth_stats.frames_dropped, 3u);
        CHECK_EQ(r.eth_stats.transmit_completed, 2u);
        CHECK_EQ(r.eth_stats.transmit_failed, 3u);
        CHECK_EQ(r.eth_stats.outstanding, 0u);
    }
}

namespace {

void write_var(Ecu& ecu, std::uint64_t seq, std::string name, bool value, std::chrono::milliseconds when)
{
    CHECK(ecu.agent().submit({seq, {{std::move(name), value}}, at(when)}).status == control::SubmitStatus::Queued);
}

} // namespace

TEST_CASE(per_bus_gate_isolates_single_bus_and_skips_j1939_announce_again)
{
    // Cut only J1939_CAN on Engine for [300ms, 600ms): J1939_CAN TX & RX are blocked symmetrically
    // on [300ms, 600ms) with no J1939 announce_again() on reconnect, while RAW, ETH and LIN run
    // completely uninterrupted. Identical on LocalBench and SIL Kit.
    const auto run_case = [](std::optional<SilKitOptions> silkit) {
        Simulation sim(silkit);
        auto& engine = sim.add<Engine>("Engine", 10ms);
        auto& dashboard = sim.add<Dashboard>("Dashboard", 5ms);
        auto& door = sim.add<Door>("Door", 5ms);
        write_var(sim.ecu("Engine"), 1, "ecu.bus.J1939_CAN.connected", false, 300ms);
        write_var(sim.ecu("Engine"), 2, "ecu.bus.J1939_CAN.connected", true, 600ms);
        sim.run_for(800ms);
        Records out{engine.results,
                    dashboard.speeds,
                    dashboard.claims,
                    dashboard.raw,
                    engine.heard,
                    door.frames,
                    engine.network.statistics().send_failures,
                    engine.raw.statistics().frames_dropped,
                    dashboard.eth,
                    engine.eth_heard,
                    engine.ethernet.statistics().frames_dropped,
                    {}};
        sim.ecu("Engine").agent().drain_results(out.writes);
        return out;
    };

    const Records local = run_case(std::nullopt);
    const Records silkit = run_case(SilKitOptions{});
    CHECK(same(local, silkit));

    for (const Records& r : {local, silkit})
    {
        CHECK_EQ(r.writes.size(), std::size_t{2});
        CHECK(r.writes[0].status == control::CommandStatus::Applied && r.writes[0].applied_at == std::optional<SimTime>(at(300ms)));
        CHECK(r.writes[1].status == control::CommandStatus::Applied && r.writes[1].applied_at == std::optional<SimTime>(at(600ms)));

        // J1939_CAN TX blocked on [300, 600): 300, 400, 500 ms dropped.
        const std::vector<long long> j1939_sent{0, 100, 200, 600, 700};
        CHECK(r.speeds == j1939_sent);
        CHECK_EQ(r.send_failures, std::uint64_t{3});

        // J1939_CAN RX blocked at Engine steps [300, 600): Dashboard sends at 0, 10, ..., 790 ms.
        // At Engine step 290 ms, Dashboard's 280 ms frame arrives; at Engine step 300 ms (pre-step
        // already applied false), Dashboard's 290 ms frame is dropped; at Engine step 600 ms
        // (pre-step already applied true), Dashboard's 590 ms frame is received.
        std::vector<long long> expected_heard;
        for (long long t = 0; t < 790; t += 10)
        {
            if (t < 290 || t >= 590)
            {
                expected_heard.push_back(t);
            }
        }
        CHECK(r.heard == expected_heard);

        // No J1939 announce_again() on per-bus reconnect (only initial claim at 0 ms).
        CHECK(r.claims == (std::vector<long long>{0}));

        // Other buses (RAW, ETH, LIN) are completely uninterrupted!
        const std::vector<long long> all_sent{0, 100, 200, 300, 400, 500, 600, 700};
        CHECK(r.raw == all_sent);
        CHECK(r.eth == all_sent);
        CHECK_EQ(r.raw_dropped, std::uint64_t{0});
        CHECK_EQ(r.eth_dropped, std::uint64_t{0});
        std::vector<long long> all_eth_heard;
        for (long long t = 0; t < 790; t += 10)
        {
            all_eth_heard.push_back(t);
        }
        CHECK(r.eth_heard == all_eth_heard);
        CHECK(!r.results.empty());
        for (const auto& line : r.results)
        {
            CHECK(line.substr(line.size() - 2) == "ok");
        }
    }
}

TEST_CASE(per_bus_gate_symmetric_half_open_tx_rx_and_rx_only_preserves_tx_confirmation)
{
    struct Result
    {
        std::vector<long long> dash_can_rx;
        std::vector<long long> dash_eth_rx;
        std::vector<long long> eng_can_rx_step;
        std::vector<long long> eng_eth_rx_step;
        std::vector<long long> eng_can_rx_frame;
        std::vector<long long> eng_eth_rx_frame;
        std::vector<can::TransmitEvent> can_tx;
        std::vector<eth::TransmitEvent> eth_tx;
        can::RawChannelStatistics can_stats;
        eth::ChannelStatistics eth_stats;
    };

    enum class Mode
    {
        Both,
        RxOnly,
        TxOnly,
    };

    const auto run_mode = [](std::optional<SilKitOptions> silkit, Mode mode) {
        Simulation sim(silkit);
        Ecu& engine = sim.add_ecu("Engine", 10ms);
        Ecu& dash = sim.add_ecu("Dashboard", 10ms);

        auto& engCan = engine.can("RAW");
        auto& engEth = engine.ethernet("ETH", {.mac = kEngineMac});
        auto& dashCan = dash.can("RAW");
        auto& dashEth = dash.ethernet("ETH", {.mac = kDashMac});

        Result out;
        std::vector<long long> pendingCanRx;
        std::vector<long long> pendingEthRx;
        engCan.on_frame([&](const can::TimedFrame& f) { pendingCanRx.push_back(ms_of(f.time)); });
        engEth.on_frame([&](const eth::TimedFrame& f) { pendingEthRx.push_back(ms_of(f.time)); });
        engCan.on_transmit([&](const can::TransmitEvent& ev) { out.can_tx.push_back(ev); });
        engEth.on_transmit([&](const eth::TransmitEvent& ev) { out.eth_tx.push_back(ev); });

        std::uint64_t tok = 1;
        engine.on_step([&](SimTime now) {
            for (const long long t : pendingCanRx)
            {
                out.eng_can_rx_step.push_back(ms_of(now));
                out.eng_can_rx_frame.push_back(t);
            }
            for (const long long t : pendingEthRx)
            {
                out.eng_eth_rx_step.push_back(ms_of(now));
                out.eng_eth_rx_frame.push_back(t);
            }
            pendingCanRx.clear();
            pendingEthRx.clear();
            if (now <= at(60ms))
            {
                const std::uint64_t token = tok++;
                CHECK(engCan.send(can::Frame{0x100, can::IdFormat::Standard, 1, {0x11}}, token) == can::RawSendStatus::Ok);
                CHECK(engEth.send(eth_frame(kEngineMac, 0x11), token) == eth::SendStatus::Ok);
            }
        });

        dashCan.on_frame([&](const can::TimedFrame& f) { out.dash_can_rx.push_back(ms_of(f.time)); });
        dashEth.on_frame([&](const eth::TimedFrame& f) { out.dash_eth_rx.push_back(ms_of(f.time)); });
        dash.on_step([&](SimTime now) {
            if (now <= at(60ms))
            {
                CHECK(dashCan.send(can::Frame{0x200, can::IdFormat::Standard, 1, {0x22}}) == can::RawSendStatus::Ok);
                CHECK(dashEth.send(eth_frame(kDashMac, 0x22)) == eth::SendStatus::Ok);
            }
        });

        const char* suffix = mode == Mode::Both ? "connected" : (mode == Mode::RxOnly ? "rx" : "tx");
        write_var(engine, 1, std::string("ecu.bus.RAW.") + suffix, false, 20ms);
        write_var(engine, 2, std::string("ecu.bus.ETH.") + suffix, false, 20ms);
        write_var(engine, 3, std::string("ecu.bus.RAW.") + suffix, true, 50ms);
        write_var(engine, 4, std::string("ecu.bus.ETH.") + suffix, true, 50ms);

        sim.run_for(80ms);
        out.can_stats = engCan.statistics();
        out.eth_stats = engEth.statistics();
        return out;
    };

    const std::vector<long long> all_steps{0, 10, 20, 30, 40, 50, 60};
    const std::vector<long long> tx_with_cut{0, 10, 50, 60};
    // RX at Engine steps: all steps receiving Dashboard frames are 10, 20, 30, 40, 50, 60, 70
    // (carrying Dashboard frames stamped 0, 10, 20, 30, 40, 50, 60).
    // With [20, 50) RX cut: Engine receives at steps 10, 50, 60, 70 (frames stamped 0, 40, 50, 60);
    // frames stamped 10, 20, 30 were drained and dropped (no burst at 50 ms).
    const std::vector<long long> rx_steps_all{10, 20, 30, 40, 50, 60, 70};
    const std::vector<long long> rx_steps_cut{10, 50, 60, 70};
    const std::vector<long long> rx_frames_cut{0, 40, 50, 60};

    for (const bool silkit : {false, true})
    {
        const auto where = silkit ? std::optional<SilKitOptions>(SilKitOptions{}) : std::nullopt;

        // 1. Both (connected): TX and RX both blocked symmetrically on Engine steps [20ms, 50ms).
        {
            const Result r = run_mode(where, Mode::Both);
            CHECK(r.dash_can_rx == tx_with_cut);
            CHECK(r.dash_eth_rx == tx_with_cut);
            CHECK(r.eng_can_rx_step == rx_steps_cut);
            CHECK(r.eng_eth_rx_step == rx_steps_cut);
            CHECK(r.eng_can_rx_frame == rx_frames_cut);
            CHECK(r.eng_eth_rx_frame == rx_frames_cut);
            CHECK_EQ(r.can_stats.frames_sent, 4u);
            CHECK_EQ(r.can_stats.frames_dropped, 3u);
            CHECK_EQ(r.can_stats.transmit_completed, 4u);
            CHECK_EQ(r.can_stats.transmit_failed, 3u);
            CHECK_EQ(r.can_stats.outstanding, 0u);
            CHECK_EQ(r.eth_stats.frames_sent, 4u);
            CHECK_EQ(r.eth_stats.frames_dropped, 3u);
            CHECK_EQ(r.eth_stats.transmit_completed, 4u);
            CHECK_EQ(r.eth_stats.transmit_failed, 3u);
            CHECK_EQ(r.eth_stats.outstanding, 0u);
        }

        // 2. RX-only: TX unaffected, every TransmitCompleted arrives, outstanding == 0, RX cut on [20ms, 50ms) with no burst.
        {
            const Result r = run_mode(where, Mode::RxOnly);
            CHECK(r.dash_can_rx == all_steps);
            CHECK(r.dash_eth_rx == all_steps);
            CHECK(r.eng_can_rx_step == rx_steps_cut);
            CHECK(r.eng_eth_rx_step == rx_steps_cut);
            CHECK(r.eng_can_rx_frame == rx_frames_cut);
            CHECK(r.eng_eth_rx_frame == rx_frames_cut);
            CHECK_EQ(r.can_tx.size(), 7u);
            CHECK_EQ(r.eth_tx.size(), 7u);
            for (std::size_t i = 0; i < 7; ++i)
            {
                CHECK(r.can_tx[i].kind == can::TransmitEvent::Kind::Completed);
                CHECK_EQ(r.can_tx[i].token, static_cast<std::uint64_t>(i + 1));
                CHECK(r.eth_tx[i].kind == eth::TransmitEvent::Kind::Completed);
                CHECK_EQ(r.eth_tx[i].token, static_cast<std::uint64_t>(i + 1));
            }
            CHECK_EQ(r.can_stats.frames_sent, 7u);
            CHECK_EQ(r.can_stats.frames_dropped, 0u);
            CHECK_EQ(r.can_stats.transmit_completed, 7u);
            CHECK_EQ(r.can_stats.transmit_failed, 0u);
            CHECK_EQ(r.can_stats.outstanding, 0u);
            CHECK_EQ(r.eth_stats.frames_sent, 7u);
            CHECK_EQ(r.eth_stats.frames_dropped, 0u);
            CHECK_EQ(r.eth_stats.transmit_completed, 7u);
            CHECK_EQ(r.eth_stats.transmit_failed, 0u);
            CHECK_EQ(r.eth_stats.outstanding, 0u);
        }

        // 3. TX-only: TX cut on [20ms, 50ms) with Failed tokens & outstanding == 0, RX completely unaffected.
        {
            const Result r = run_mode(where, Mode::TxOnly);
            CHECK(r.dash_can_rx == tx_with_cut);
            CHECK(r.dash_eth_rx == tx_with_cut);
            CHECK(r.eng_can_rx_step == rx_steps_all);
            CHECK(r.eng_eth_rx_step == rx_steps_all);
            CHECK(r.eng_can_rx_frame == all_steps);
            CHECK(r.eng_eth_rx_frame == all_steps);
            CHECK_EQ(r.can_stats.frames_sent, 4u);
            CHECK_EQ(r.can_stats.frames_dropped, 3u);
            CHECK_EQ(r.can_stats.transmit_completed, 4u);
            CHECK_EQ(r.can_stats.transmit_failed, 3u);
            CHECK_EQ(r.can_stats.outstanding, 0u);
            CHECK_EQ(r.eth_stats.frames_sent, 4u);
            CHECK_EQ(r.eth_stats.frames_dropped, 3u);
            CHECK_EQ(r.eth_stats.transmit_completed, 4u);
            CHECK_EQ(r.eth_stats.transmit_failed, 3u);
            CHECK_EQ(r.eth_stats.outstanding, 0u);
        }
    }
}

TEST_CASE(per_bus_lin_directional_gates_master_rx_and_slave_tx)
{
    // Master has ecu.bus.LIN.rx = false on [40ms, 80ms): Master still sends kCommand (Slave receives
    // it AND Master's own TX completion stays ok), while Master sees NoResponse on kStatus.
    // Slave has ecu.bus.LIN.tx = false on [120ms, 160ms): Slave still receives kCommand, while
    // Slave's respond() is blocked so Master sees NoResponse on kStatus.
    // Verified in both ECU registration orders (door_first true/false) on LocalBench and on SIL Kit.
    struct LinOut
    {
        std::vector<std::string> master_results;
        std::vector<long long> slave_frames;
    };

    const auto run_lin = [](std::optional<SilKitOptions> silkit, bool door_first) {
        Simulation sim(silkit);
        Door* door = door_first ? &sim.add<Door>("Door", 5ms) : nullptr;
        auto& engine = sim.add<Engine>("Engine", 10ms);
        if (door == nullptr)
        {
            door = &sim.add<Door>("Door", 5ms);
        }
        write_var(sim.ecu("Engine"), 1, "ecu.bus.LIN.rx", false, 40ms);
        write_var(sim.ecu("Engine"), 2, "ecu.bus.LIN.rx", true, 80ms);
        write_var(sim.ecu("Door"), 1, "ecu.bus.LIN.tx", false, 120ms);
        write_var(sim.ecu("Door"), 2, "ecu.bus.LIN.tx", true, 160ms);
        sim.run_for(220ms);
        return LinOut{engine.results, door->frames};
    };

    const LinOut local_door_first = run_lin(std::nullopt, true);
    const LinOut local_master_first = run_lin(std::nullopt, false);
    const LinOut silkit_door_first = run_lin(SilKitOptions{}, true);
    const LinOut silkit_master_first = run_lin(SilKitOptions{}, false);
    CHECK(local_door_first.master_results == local_master_first.master_results);
    CHECK(local_door_first.slave_frames == local_master_first.slave_frames);
    CHECK(local_door_first.master_results == silkit_door_first.master_results);
    CHECK(local_door_first.slave_frames == silkit_door_first.slave_frames);
    CHECK(local_master_first.master_results == silkit_master_first.master_results);
    CHECK(local_master_first.slave_frames == silkit_master_first.slave_frames);

    for (const LinOut& out : {local_door_first, local_master_first, silkit_door_first, silkit_master_first})
    {
        // Slave receives kCommand every 20 ms throughout (both Master rx=false and Slave tx=false preserve Master->Slave).
        for (long long t = 0; t <= 180; t += 20)
        {
            CHECK(has(out.slave_frames, t));
        }
        // Check BOTH Master's kCommand (always ok, including during Master rx=false!) and kStatus results.
        for (const auto& line : out.master_results)
        {
            const long long t = std::stoll(line);
            const bool is_status = line.find(" " + std::to_string(kStatus) + " ") != std::string::npos;
            const bool is_none = line.substr(line.size() - 4) == "none";
            if (!is_status)
            {
                CHECK(!is_none); // Master-published kCommand TX completion must stay ok under rx=false
                continue;
            }
            const bool expected_none = in(t, 40, 80) || in(t, 120, 160);
            CHECK_EQ(is_none, expected_none);
        }
    }

    // Slave ecu.bus.LIN.rx = false on [20ms, 60ms) with Master registered BEFORE Slave:
    // LocalBench and SIL Kit must match identically at exact boundary timestamps 20 ms and 60 ms.
    const auto run_slave_rx = [](std::optional<SilKitOptions> silkit) {
        Simulation sim(silkit);
        auto& engine = sim.add<Engine>("Engine", 10ms); // Master added FIRST
        auto& door = sim.add<Door>("Door", 5ms);
        write_var(sim.ecu("Door"), 1, "ecu.bus.LIN.rx", false, 20ms);
        write_var(sim.ecu("Door"), 2, "ecu.bus.LIN.rx", true, 60ms);
        sim.run_for(120ms);
        return LinOut{engine.results, door.frames};
    };
    const LinOut local_rx = run_slave_rx(std::nullopt);
    const LinOut silkit_rx = run_slave_rx(SilKitOptions{});
    CHECK(local_rx.master_results == silkit_rx.master_results);
    CHECK(local_rx.slave_frames == silkit_rx.slave_frames);
    CHECK((local_rx.slave_frames == std::vector<long long>{0, 60, 80, 100}));
}

TEST_CASE(per_bus_gate_mixed_command_with_app_input_preserves_half_open_rx_symmetry)
{
    // A single Command containing both ecu.bus.RAW.rx and an application input must still apply
    // ecu.bus.RAW.rx in on_pre_step() so RX stays strictly symmetric on [T1, T2) while app.in
    // applies in on_step_begin() (receive handlers still observe pre-write app.in).
    for (const bool silkit : {false, true})
    {
        Simulation sim(silkit ? std::optional<SilKitOptions>(SilKitOptions{}) : std::nullopt);
        Ecu& tx = sim.add_ecu("Tx", 10ms);
        Ecu& rx = sim.add_ecu("Rx", 10ms);
        auto& txCan = tx.can("RAW");
        auto& rxCan = rx.can("RAW");
        int app_in = 0;
        rx.input("app.in", &app_in);

        tx.on_step([&](SimTime now) {
            if (now <= at(60ms))
            {
                CHECK(txCan.send(can::Frame{0x123, can::IdFormat::Standard, 1, {0x55}}) == can::RawSendStatus::Ok);
            }
        });

        std::vector<long long> rx_steps;
        std::vector<std::pair<long long, int>> rx_seen_app;
        std::vector<std::pair<long long, int>> step_seen_app;
        std::vector<int> pending_rx_app;
        rxCan.on_frame([&](const can::TimedFrame&) { pending_rx_app.push_back(app_in); });
        rx.on_step([&](SimTime now) {
            for (const int seen : pending_rx_app)
            {
                rx_steps.push_back(ms_of(now));
                rx_seen_app.emplace_back(ms_of(now), seen);
            }
            pending_rx_app.clear();
            step_seen_app.emplace_back(ms_of(now), app_in);
        });

        CHECK(rx.agent().submit({1, {{"ecu.bus.RAW.rx", false}, {"app.in", std::int64_t{1}}}, at(20ms)}).status ==
              control::SubmitStatus::Queued);
        CHECK(rx.agent().submit({2, {{"ecu.bus.RAW.rx", true}, {"app.in", std::int64_t{2}}}, at(50ms)}).status ==
              control::SubmitStatus::Queued);

        sim.run_for(80ms);

        // RX blocked on [20ms, 50ms) -> received at steps 10, 50, 60, 70 ms.
        CHECK((rx_steps == std::vector<long long>{10, 50, 60, 70}));
        // Receive handler at 50 ms runs BEFORE on_step_begin(50ms), so it still sees app_in == 1 (pre-write),
        // while on_step(50ms) sees app_in == 2!
        CHECK((rx_seen_app == std::vector<std::pair<long long, int>>{{10, 0}, {50, 1}, {60, 2}, {70, 2}}));
        CHECK((step_seen_app[2] == std::pair<long long, int>{20, 1}));
        CHECK((step_seen_app[5] == std::pair<long long, int>{50, 2}));
    }
}
