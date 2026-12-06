// SPDX-License-Identifier: MIT
//
// TransferSniffer on frames written out by hand: what it reports for connections (RTS/CTS)
// and broadcasts (BAM) between other ECUs, in which order it decides (timeouts, a second
// announcement, an acknowledgement before the last packet), and what it counts. That it agrees
// with the engine's receiver on the same frames is in test_j1939_sniffer_faults.cpp.
#include "j1939_bench.hpp"
#include "j1939_transport_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/j1939/transfer_sniffer.hpp"

#include <stdexcept>
#include <string>
#include <vector>

using namespace vehicle_sil::unit::j1939;
using vehicle_sil::SimDuration;
using vehicle_sil::SimTime;
using vehicle_sil::can::TimedFrame;
using vehicle_sil::j1939::Message;
using vehicle_sil::j1939::ProtocolTiming;
using vehicle_sil::j1939::SniffDelivery;
using vehicle_sil::j1939::SniffedTransfer;
using vehicle_sil::j1939::SniffResult;
using vehicle_sil::j1939::SnifferOptions;
using vehicle_sil::j1939::SnifferStatistics;
using vehicle_sil::j1939::SniffFrame;
using vehicle_sil::j1939::SniffSecondAnnouncement;
using vehicle_sil::j1939::TransferSniffer;
using vehicle_sil::unit::throws_with;

namespace {

constexpr Address kA = 0x10; // sends
constexpr Address kB = 0x20; // receives
constexpr Address kC = 0x30;
constexpr std::uint32_t kPgn = 0xEF00;
constexpr std::uint32_t kOther = 0xD300;
constexpr std::uint8_t kTimeoutReason = 3;
constexpr std::uint8_t kBusyReason = 1;

struct Heard
{
    SniffResult end;
    std::uint32_t pgn;
    std::uint8_t sa;
    std::uint8_t da;
    std::size_t size;
    SimTime started;
    SimTime time;
    SimTime noticed;
    std::uint8_t reason;
    std::uint8_t priority;
    Bytes data;
};

struct Sniffer
{
    explicit Sniffer(SnifferOptions options = {}, const ProtocolTiming& timing = {}) : sniffer(options, timing)
    {
        sniffer.on_transfer_end([this](const SniffedTransfer& t) {
            heard.push_back(Heard{t.result, t.pgn.value(), t.source, t.destination, t.length, t.started, t.time, t.noticed,
                                  static_cast<std::uint8_t>(t.reason), t.priority, Bytes(t.data.begin(), t.data.end())});
        });
    }
    void feed(SimTime time, const J1939Frame& f) { sniffer.feed(TimedFrame{time, to_can(f)}); }
    void feed(SimTime time, const std::vector<J1939Frame>& frames)
    {
        for (const auto& f : frames)
        {
            feed(time, f);
        }
    }
    [[nodiscard]] const SnifferStatistics& stats() const { return sniffer.statistics(); }
    [[nodiscard]] std::vector<SniffResult> ends() const
    {
        std::vector<SniffResult> out;
        for (const auto& h : heard)
        {
            out.push_back(h.end);
        }
        return out;
    }

    TransferSniffer sniffer;
    std::vector<Heard> heard;
};

using EndList = std::vector<SniffResult>;

SnifferOptions with_broadcasts()
{
    SnifferOptions options;
    options.broadcasts = true;
    return options;
}

/// A to B: RTS at 0 ms, CTS at 10 ms.
void open(Sniffer& s, std::size_t size, std::uint32_t pgn = kPgn)
{
    s.feed(at(0ms), rts(kA, kB, size, pgn));
    s.feed(at(10ms), cts(kB, kA, packet_count(size), 1, pgn));
}

} // namespace

// --- a connection from its first frame to its last --------------------------------------------

TEST_CASE(sniffer_reports_a_connection_when_the_receiver_acknowledges)
{
    Sniffer s;
    const Bytes message = payload(20);
    J1939Frame announcement = rts(kA, kB, 20, kPgn);
    announcement.priority = 5; // the message has the priority of its announcement
    s.feed(at(0ms), announcement);
    s.feed(at(10ms), cts(kB, kA, 3, 1, kPgn));
    s.feed(at(20ms), dt(kA, kB, 1, message));
    s.feed(at(21ms), dt(kA, kB, 2, message));
    s.feed(at(22ms), dt(kA, kB, 3, message));
    CHECK(s.heard.empty());
    CHECK_EQ(s.sniffer.active(), 1u);
    s.feed(at(30ms), eoma(kB, kA, 20, kPgn));
    CHECK_EQ(s.heard.size(), 1u);
    const Heard& h = s.heard[0];
    CHECK(h.end == SniffResult::Completed);
    CHECK_EQ(h.pgn, kPgn);
    CHECK_EQ(h.sa, kA);
    CHECK_EQ(h.da, kB);
    CHECK_EQ(h.priority, 5u);
    CHECK_EQ(h.size, 20u);
    CHECK(h.data == message);
    CHECK(h.started == at(0ms));
    CHECK(h.time == at(22ms)); // the last data packet, as the receiver's message
    CHECK(h.noticed == at(30ms));
    CHECK_EQ(h.reason, 0u);
    CHECK_EQ(s.sniffer.active(), 0u);
    SnifferStatistics expected;
    expected.started = 1;
    expected.completed = 1;
    CHECK(s.stats() == expected);
}

TEST_CASE(sniffer_transfer_reads_as_a_message)
{
    TransferSniffer sniffer;
    std::vector<Seen> seen;
    sniffer.on_transfer_end([&](const SniffedTransfer& t) {
        const Message m = t.message();
        seen.push_back(seen_of(m));
    });
    const Bytes message = payload(9);
    const auto feed = [&](SimTime time, const J1939Frame& f) { sniffer.feed(TimedFrame{time, to_can(f)}); };
    feed(at(0ms), rts(kA, kB, 9, kPgn));
    feed(at(1ms), cts(kB, kA, 2, 1, kPgn));
    feed(at(2ms), dt(kA, kB, 1, message));
    feed(at(3ms), dt(kA, kB, 2, message));
    feed(at(4ms), eoma(kB, kA, 9, kPgn));
    CHECK(seen == (std::vector<Seen>{Seen{kPgn, kA, kB, 7, at(3ms), message}}));
}

TEST_CASE(sniffer_takes_decoded_frames_and_raw_frames_alike)
{
    const Bytes message = payload(9);
    const std::vector<std::pair<SimTime, J1939Frame>> frames{{at(0ms), rts(kA, kB, 9, kPgn)},
                                                            {at(1ms), cts(kB, kA, 2, 1, kPgn)},
                                                            {at(2ms), dt(kA, kB, 1, message)},
                                                            {at(3ms), dt(kA, kB, 2, message)},
                                                            {at(4ms), eoma(kB, kA, 9, kPgn)}};
    TransferSniffer sniffer;
    std::vector<Bytes> got;
    sniffer.on_transfer_end([&](const SniffedTransfer& t) { got.emplace_back(t.data.begin(), t.data.end()); });
    for (const auto& [time, f] : frames)
    {
        sniffer.feed(SniffFrame{time, Pgn{f.pgn}, f.priority, f.sa, f.da, f.data});
    }
    CHECK(got == (std::vector<Bytes>{message}));
    // A group that is not of the transport protocol and an 11-bit frame only move the time.
    Sniffer s;
    s.feed(at(0ms), rts(kA, kB, 9, kPgn));
    s.feed(at(1400ms), frame(6, 0xFEF1, kC, kGlobal, Bytes(8, 0)));
    CHECK(s.heard.empty());
    vehicle_sil::can::Frame standard;
    standard.id = 0x123;
    standard.format = vehicle_sil::can::IdFormat::Standard;
    standard.length = 8;
    standard.data = {16, 9, 0, 2, 0xFF, 0x00, 0xEF, 0x00}; // would be an RTS in a 29-bit frame
    s.sniffer.feed(TimedFrame{at(1501ms), standard});
    CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
    CHECK_EQ(s.stats().started, 1u);
}

TEST_CASE(sniffer_stores_packets_by_number_and_keeps_the_first_of_a_repeated_one)
{
    Sniffer s;
    const Bytes message = payload(30); // 5 packets
    Bytes changed = message;
    changed[8] ^= 0xFF; // in packet 2
    open(s, 30);
    s.feed(at(20ms), dt(kA, kB, 4, message));
    s.feed(at(21ms), dt(kA, kB, 2, message));
    s.feed(at(22ms), dt(kA, kB, 2, message)); // the same again
    s.feed(at(23ms), dt(kA, kB, 2, changed)); // other bytes: the first one stays
    s.feed(at(24ms), dt(kA, kB, 5, message));
    s.feed(at(25ms), dt(kA, kB, 1, message));
    s.feed(at(26ms), dt(kA, kB, 3, message));
    s.feed(at(40ms), eoma(kB, kA, 30, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK(s.heard[0].data == message);
    CHECK_EQ(s.stats().repeated_packets, 2u);
    CHECK_EQ(s.stats().conflicting_packets, 1u);
    CHECK_EQ(s.stats().bad_packets, 0u);
}

TEST_CASE(sniffer_counts_packets_it_cannot_store)
{
    Sniffer s;
    const Bytes message = payload(16); // 3 packets, the last with 2 bytes
    open(s, 16);
    s.feed(at(20ms), dt(kA, kB, 0, message));
    s.feed(at(20ms), dt(kA, kB, 4, message));
    J1939Frame shortPacket = dt(kA, kB, 1, message);
    shortPacket.data.resize(5);
    s.feed(at(20ms), shortPacket);
    s.feed(at(20ms), frame(7, kPgnTpDt, kA, kB, {}));
    CHECK_EQ(s.stats().bad_packets, 4u);
    // The last packet needs only the bytes of the message.
    J1939Frame last = dt(kA, kB, 3, message);
    last.data.resize(3);
    s.feed(at(21ms), dts(kA, kB, message, 1, 2));
    s.feed(at(22ms), last);
    s.feed(at(30ms), eoma(kB, kA, 16, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK(s.heard[0].data == message);
    CHECK_EQ(s.stats().bad_packets, 4u);
}

TEST_CASE(sniffer_time_of_a_retransmitted_message_is_the_last_packet_the_receiver_asked_for)
{
    // Packet 3 is lost; the receiver asks again from it at the end of the window, and has the
    // message with the second packet 5.
    Sniffer s;
    const Bytes message = payload(30);
    open(s, 30);
    s.feed(at(20ms), dts(kA, kB, message, 1, 2));
    s.feed(at(20ms), dts(kA, kB, message, 4, 5));
    s.feed(at(30ms), cts(kB, kA, 3, 3, kPgn));
    s.feed(at(40ms), dt(kA, kB, 3, message)); // the last gap
    s.feed(at(41ms), dt(kA, kB, 4, message));
    s.feed(at(42ms), dt(kA, kB, 5, message));
    s.feed(at(50ms), eoma(kB, kA, 30, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK(s.heard[0].time == at(42ms));
    CHECK(s.heard[0].data == message);
    CHECK_EQ(s.stats().retransmit_requests, 1u);
    CHECK_EQ(s.stats().repeated_packets, 2u);
}

TEST_CASE(sniffer_time_does_not_move_with_a_packet_repeated_after_the_last_one)
{
    Sniffer s;
    const Bytes message = payload(14);
    open(s, 14);
    s.feed(at(20ms), dt(kA, kB, 1, message));
    s.feed(at(21ms), dt(kA, kB, 2, message)); // the receiver has the message here
    s.feed(at(25ms), dt(kA, kB, 2, message));
    s.feed(at(30ms), eoma(kB, kA, 14, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK(s.heard[0].time == at(21ms));
}

TEST_CASE(sniffer_time_for_a_receiver_that_asks_for_single_packets)
{
    // Another stack may ask for the missing packet only: it has the message with that packet.
    Sniffer s;
    const Bytes message = payload(30);
    open(s, 30);
    s.feed(at(20ms), dts(kA, kB, message, 1, 2));
    s.feed(at(20ms), dts(kA, kB, message, 4, 5));
    s.feed(at(30ms), cts(kB, kA, 1, 3, kPgn));
    s.feed(at(40ms), dt(kA, kB, 3, message));
    s.feed(at(50ms), eoma(kB, kA, 30, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK(s.heard[0].time == at(40ms));
}

TEST_CASE(sniffer_with_all_packets_seen_does_not_wait_for_the_acknowledgement)
{
    SnifferOptions options;
    options.delivery = SniffDelivery::WhenAllPacketsSeen;
    Sniffer s(options);
    const Bytes message = payload(20);
    open(s, 20);
    s.feed(at(20ms), dt(kA, kB, 3, message));
    s.feed(at(21ms), dt(kA, kB, 1, message));
    CHECK(s.heard.empty());
    s.feed(at(22ms), dt(kA, kB, 2, message));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK(s.heard[0].time == at(22ms));
    CHECK(s.heard[0].data == message);
    // What follows finds no transfer.
    s.feed(at(23ms), dt(kA, kB, 2, message));
    s.feed(at(30ms), eoma(kB, kA, 20, kPgn));
    CHECK_EQ(s.stats().orphan_data, 1u);
    CHECK_EQ(s.stats().orphan_control, 1u);
    CHECK_EQ(s.heard.size(), 1u);
}

// --- aborts -------------------------------------------------------------------------------------

TEST_CASE(sniffer_ends_a_transfer_on_an_abort_from_either_side)
{
    Sniffer s;
    const Bytes message = payload(30);
    open(s, 30);
    s.feed(at(20ms), dt(kA, kB, 1, message));
    s.feed(at(25ms), conn_abort(kB, kA, 5, kOther)); // another group: not this transfer
    CHECK(s.heard.empty());
    CHECK_EQ(s.stats().orphan_control, 1u);
    s.feed(at(30ms), conn_abort(kB, kA, 5, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::AbortedByReceiver}));
    CHECK_EQ(s.heard[0].reason, 5u);
    CHECK(s.heard[0].time == at(30ms));
    CHECK(s.heard[0].data.empty());

    s.feed(at(100ms), rts(kA, kB, 30, kPgn));
    s.feed(at(110ms), conn_abort(kA, kB, 250, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::AbortedByReceiver, SniffResult::AbortedBySender}));
    CHECK_EQ(s.heard[1].reason, 250u);
    CHECK(s.heard[1].started == at(100ms));
    CHECK_EQ(s.stats().aborted_by_receiver, 1u);
    CHECK_EQ(s.stats().aborted_by_sender, 1u);
    CHECK_EQ(s.stats().orphan_control, 1u);
    CHECK_EQ(s.sniffer.active(), 0u);
}

TEST_CASE(sniffer_abort_between_two_ecus_that_send_to_each_other_ends_the_transfer_to_its_sender)
{
    // A to B and B to A, the same group. An abort from B can mean either; the transfer B
    // receives is ended first (not known from the standard).
    Sniffer s;
    s.feed(at(0ms), rts(kA, kB, 30, kPgn));
    s.feed(at(1ms), rts(kB, kA, 40, kPgn));
    s.feed(at(10ms), conn_abort(kB, kA, 2, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::AbortedByReceiver}));
    CHECK_EQ(s.heard[0].sa, kA);
    s.feed(at(11ms), conn_abort(kB, kA, 2, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::AbortedByReceiver, SniffResult::AbortedBySender}));
    CHECK_EQ(s.heard[1].sa, kB);
}

// --- timeouts (no timer: the time comes with the frames and with advance()) --------------------

TEST_CASE(sniffer_times_out_a_connection_after_the_timeout_and_the_grace)
{
    Sniffer s;
    s.feed(at(100ms), rts(kA, kB, 30, kPgn));
    s.sniffer.advance(at(100ms + 1250ms + 250ms)); // exactly: still followed
    CHECK(s.heard.empty());
    CHECK_EQ(s.sniffer.active(), 1u);
    s.sniffer.advance(at(100ms + 1250ms + 250ms + 1ns));
    CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
    CHECK(s.heard[0].time == at(100ms + 1250ms)); // without the grace, whatever the step
    CHECK(s.heard[0].noticed == at(100ms + 1250ms + 250ms + 1ns));
    CHECK_EQ(s.stats().timed_out, 1u);
    CHECK_EQ(s.sniffer.active(), 0u);
    // An earlier time does nothing, and nothing is reported twice.
    s.sniffer.advance(at(0ms));
    s.sniffer.advance(at(10s));
    CHECK_EQ(s.heard.size(), 1u);
}

TEST_CASE(sniffer_counts_the_time_from_the_last_frame_of_the_transfer)
{
    Sniffer s;
    const Bytes message = payload(30);
    s.feed(at(0ms), rts(kA, kB, 30, kPgn));
    s.feed(at(1000ms), cts(kB, kA, 5, 1, kPgn));
    s.feed(at(2000ms), dt(kA, kB, 1, message));
    s.feed(at(3000ms), cts(kB, kA, 0, 0xFF, kPgn)); // holds the connection
    s.feed(at(4000ms), dt(kA, kB, 9, message));     // not a packet of the message, but a sign of life
    s.feed(at(5500ms), dt(kA, kB, 2, message));     // exactly at the timeout and the grace
    CHECK(s.heard.empty());
    s.feed(at(7001ms), dt(kA, kB, 3, message));
    CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
    CHECK(s.heard[0].time == at(5500ms + 1250ms));
    CHECK_EQ(s.stats().orphan_data, 1u); // the packet that came too late
}

TEST_CASE(sniffer_abort_within_the_grace_ends_the_transfer_as_aborted)
{
    // The ECU that gives up sends its abort after its own timeout: later than the timeout here.
    Sniffer s;
    s.feed(at(0ms), rts(kA, kB, 30, kPgn));
    s.feed(at(1260ms), conn_abort(kA, kB, kTimeoutReason, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::AbortedBySender}));
    CHECK_EQ(s.heard[0].reason, kTimeoutReason);
    CHECK(s.heard[0].time == at(1260ms));
    CHECK_EQ(s.stats().orphan_control, 0u);
    CHECK_EQ(s.stats().timed_out, 0u);
    // The same when the listener's step ends between the timeout and the abort.
    Sniffer stepped;
    stepped.feed(at(0ms), rts(kA, kB, 30, kPgn));
    stepped.sniffer.advance(at(1255ms));
    stepped.feed(at(1260ms), conn_abort(kA, kB, kTimeoutReason, kPgn));
    CHECK(stepped.ends() == (EndList{SniffResult::AbortedBySender}));
    CHECK_EQ(stepped.stats().orphan_control, 0u);
}

TEST_CASE(sniffer_abort_after_the_grace_finds_no_transfer_whatever_the_steps)
{
    for (const bool stepped : {false, true})
    {
        Sniffer s;
        s.feed(at(0ms), rts(kA, kB, 30, kPgn));
        if (stepped)
        {
            s.sniffer.advance(at(1400ms));
            s.sniffer.advance(at(1600ms));
        }
        s.feed(at(1700ms), conn_abort(kA, kB, kTimeoutReason, kPgn));
        CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
        CHECK(s.heard[0].time == at(1250ms));
        CHECK_EQ(s.stats().orphan_control, 1u);
    }
    // A longer grace covers it.
    SnifferOptions options;
    options.grace = 500ms;
    Sniffer s(options);
    s.feed(at(0ms), rts(kA, kB, 30, kPgn));
    s.sniffer.advance(at(1600ms));
    s.feed(at(1700ms), conn_abort(kA, kB, kTimeoutReason, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::AbortedBySender}));
}

TEST_CASE(sniffer_timeouts_can_be_changed)
{
    SnifferOptions options;
    options.timeout = 100ms;
    options.grace = 0ms;
    options.broadcast_timeout = 50ms;
    options.broadcasts = true;
    Sniffer s(options);
    s.feed(at(0ms), rts(kA, kB, 30, kPgn));
    s.feed(at(0ms), bam(kC, 30, kOther));
    s.sniffer.advance(at(50ms));
    CHECK(s.heard.empty());
    s.sniffer.advance(at(51ms));
    CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
    CHECK_EQ(s.heard[0].sa, kC);
    CHECK(s.heard[0].time == at(50ms));
    s.sniffer.advance(at(100ms));
    CHECK_EQ(s.heard.size(), 1u);
    s.sniffer.advance(at(101ms));
    CHECK_EQ(s.heard.size(), 2u);
    CHECK(s.heard[1].time == at(100ms));
}

TEST_CASE(sniffer_timeouts_left_empty_follow_the_engine_timing)
{
    // By default: the engine's defaults.
    const TransferSniffer plain;
    CHECK(plain.options().timeout == SimDuration{1250ms});
    CHECK(plain.options().broadcast_timeout == SimDuration{750ms});
    // From the timing given: a connection waits for the longest of T1..T4, a broadcast for T1.
    ProtocolTiming timing;
    timing.t1 = 100ms;
    timing.t2 = 200ms;
    timing.t3 = 400ms;
    timing.t4 = 300ms;
    SnifferOptions options;
    options.grace = 0ms;
    options.broadcasts = true;
    Sniffer s(options, timing);
    CHECK(s.sniffer.options().timeout == SimDuration{400ms});
    CHECK(s.sniffer.options().broadcast_timeout == SimDuration{100ms});
    s.feed(at(0ms), rts(kA, kB, 30, kPgn));
    s.feed(at(0ms), bam(kC, 30, kOther));
    s.sniffer.advance(at(100ms));
    CHECK(s.heard.empty());
    s.sniffer.advance(at(101ms));
    CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
    CHECK_EQ(s.heard[0].sa, kC);
    s.sniffer.advance(at(400ms));
    CHECK_EQ(s.heard.size(), 1u);
    s.sniffer.advance(at(401ms));
    CHECK_EQ(s.heard.size(), 2u);
    CHECK(s.heard[1].time == at(400ms));
    // A value that is set wins over the timing.
    options.timeout = 900ms;
    const TransferSniffer set(options, timing);
    CHECK(set.options().timeout == SimDuration{900ms});
    CHECK(set.options().broadcast_timeout == SimDuration{100ms});
}

TEST_CASE(sniffer_broadcast_packet_exactly_at_the_timeout_is_taken_and_the_next_instant_is_not)
{
    const Bytes message = payload(14);
    {
        Sniffer s(with_broadcasts());
        s.feed(at(0ms), bam(kA, 14, kPgn));
        s.feed(at(750ms), dt(kA, kGlobal, 1, message));
        s.feed(at(1500ms), dt(kA, kGlobal, 2, message));
        CHECK(s.ends() == (EndList{SniffResult::Completed}));
        CHECK(s.heard[0].data == message);
        CHECK(s.heard[0].time == at(1500ms));
        CHECK_EQ(s.heard[0].da, kGlobal);
    }
    {
        Sniffer s(with_broadcasts());
        s.feed(at(0ms), bam(kA, 14, kPgn));
        s.feed(at(750ms), dt(kA, kGlobal, 1, message));
        s.feed(at(1500ms + 1ns), dt(kA, kGlobal, 2, message));
        CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
        CHECK(s.heard[0].time == at(1500ms)); // the last packet + the timeout: no grace
        CHECK_EQ(s.stats().orphan_data, 1u);
    }
}

// --- broadcasts ---------------------------------------------------------------------------------

TEST_CASE(sniffer_follows_broadcasts_only_when_asked)
{
    const Bytes message = payload(14);
    Sniffer off;
    off.feed(at(0ms), bam(kA, 14, kPgn));
    off.feed(at(50ms), dts(kA, kGlobal, message, 1, 2));
    CHECK(off.heard.empty());
    // Frames the sniffer was told not to follow are not frames without a transfer.
    CHECK(off.stats() == SnifferStatistics{});

    Sniffer on(with_broadcasts());
    on.feed(at(0ms), bam(kA, 14, kPgn));
    on.feed(at(50ms), dt(kA, kGlobal, 1, message));
    on.feed(at(100ms), dt(kA, kGlobal, 2, message));
    CHECK(on.ends() == (EndList{SniffResult::Completed}));
    CHECK(on.heard[0].data == message);
    CHECK(on.heard[0].started == at(0ms));
    CHECK(on.heard[0].time == at(100ms));
    CHECK(on.heard[0].noticed == at(100ms));
}

TEST_CASE(sniffer_loses_a_broadcast_with_a_missing_repeated_or_reordered_packet)
{
    const Bytes message = payload(30);
    const std::vector<std::vector<int>> orders{{1, 3}, {1, 1}, {2}, {1, 2, 3, 5}};
    for (const auto& order : orders)
    {
        Sniffer s(with_broadcasts());
        s.feed(at(0ms), bam(kA, 30, kPgn));
        SimTime time = at(50ms);
        for (const int k : order)
        {
            CHECK(s.heard.empty());
            time += 50ms;
            s.feed(time, dt(kA, kGlobal, static_cast<std::uint8_t>(k), message));
        }
        CHECK(s.ends() == (EndList{SniffResult::Lost}));
        CHECK(s.heard[0].time == time);
        CHECK_EQ(s.stats().lost, 1u);
        // The rest of it finds no transfer.
        s.feed(time + 50ms, dt(kA, kGlobal, 5, message));
        CHECK_EQ(s.stats().orphan_data, 1u);
    }
    // Too short for its data: as if it had not arrived (the packet can still come).
    Sniffer s(with_broadcasts());
    s.feed(at(0ms), bam(kA, 30, kPgn));
    J1939Frame shortPacket = dt(kA, kGlobal, 1, message);
    shortPacket.data.resize(4);
    s.feed(at(50ms), shortPacket);
    CHECK(s.heard.empty());
    CHECK_EQ(s.stats().bad_packets, 1u);
    s.feed(at(100ms), dt(kA, kGlobal, 1, message));
    CHECK(s.heard.empty());
}

TEST_CASE(sniffer_new_broadcast_of_a_sender_replaces_the_running_one)
{
    Sniffer s(with_broadcasts());
    const Bytes first = payload(30);
    const Bytes second = payload(14, 9);
    s.feed(at(0ms), bam(kA, 30, kPgn));
    s.feed(at(50ms), dt(kA, kGlobal, 1, first));
    s.feed(at(60ms), bam(kA, 30, kPgn, 9)); // a wrong packet count: the running one goes on
    CHECK(s.heard.empty());
    CHECK_EQ(s.stats().announcements_malformed, 1u);
    s.feed(at(100ms), bam(kA, 14, kOther));
    CHECK(s.ends() == (EndList{SniffResult::Replaced}));
    CHECK_EQ(s.heard[0].pgn, kPgn);
    CHECK(s.heard[0].time == at(100ms));
    s.feed(at(150ms), dt(kA, kGlobal, 1, second));
    s.feed(at(200ms), dt(kA, kGlobal, 2, second));
    CHECK(s.ends() == (EndList{SniffResult::Replaced, SniffResult::Completed}));
    CHECK_EQ(s.heard[1].pgn, kOther);
    CHECK(s.heard[1].data == second);
    // A broadcast and a connection of the same sender run side by side.
    s.feed(at(300ms), bam(kA, 14, kOther));
    s.feed(at(300ms), rts(kA, kB, 14, kPgn));
    CHECK_EQ(s.sniffer.active(), 2u);
}

// --- a second announcement ----------------------------------------------------------------------

TEST_CASE(sniffer_new_rts_for_the_same_group_replaces_the_transfer)
{
    Sniffer s;
    const Bytes first = payload(30);
    const Bytes second = payload(30, 100);
    open(s, 30);
    s.feed(at(20ms), dts(kA, kB, first, 1, 3));
    s.feed(at(50ms), rts(kA, kB, 30, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Replaced}));
    CHECK(s.heard[0].time == at(50ms));
    s.feed(at(60ms), cts(kB, kA, 5, 1, kPgn));
    s.feed(at(70ms), dts(kA, kB, second, 1, 5));
    s.feed(at(80ms), eoma(kB, kA, 30, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Replaced, SniffResult::Completed}));
    CHECK(s.heard[1].data == second); // nothing of the first one is left
    CHECK(s.heard[1].started == at(50ms));
    // As the engine's receiver: a malformed RTS for the same group also ends the running one.
    s.feed(at(100ms), rts(kA, kB, 30, kPgn));
    s.feed(at(110ms), rts(kA, kB, 30, kPgn, 0xFF, 9));
    CHECK(s.ends() == (EndList{SniffResult::Replaced, SniffResult::Completed, SniffResult::Replaced}));
    CHECK_EQ(s.stats().announcements_malformed, 1u);
    CHECK_EQ(s.sniffer.active(), 0u);
}

TEST_CASE(sniffer_ignores_an_rts_for_another_group_while_a_transfer_runs)
{
    Sniffer s;
    const Bytes message = payload(30);
    open(s, 30);
    s.feed(at(20ms), dts(kA, kB, message, 1, 2));
    s.feed(at(30ms), rts(kA, kB, 100, kOther));
    s.feed(at(40ms), conn_abort(kB, kA, kBusyReason, kOther)); // the receiver refuses it
    CHECK(s.heard.empty());
    CHECK_EQ(s.stats().announcements_ignored, 1u);
    CHECK_EQ(s.stats().orphan_control, 0u);
    s.feed(at(50ms), dts(kA, kB, message, 3, 5));
    s.feed(at(60ms), eoma(kB, kA, 30, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK(s.heard[0].data == message);
    CHECK_EQ(s.heard[0].pgn, kPgn);
}

TEST_CASE(sniffer_after_an_ignored_rts_only_an_acknowledgement_completes_the_transfer)
{
    // The first message stops after two packets and the sender announces another one. Its
    // packets fill the gaps of the first: without the rule, "the first group with the bytes of
    // the second" would be reported as soon as every number was seen.
    SnifferOptions options;
    options.delivery = SniffDelivery::WhenAllPacketsSeen;
    Sniffer s(options);
    const Bytes first = payload(30);
    const Bytes second = payload(30, 100);
    open(s, 30);
    s.feed(at(20ms), dts(kA, kB, first, 1, 2));
    s.feed(at(30ms), rts(kA, kB, 30, kOther));
    s.feed(at(40ms), dts(kA, kB, second, 1, 5));
    CHECK(s.heard.empty());
    CHECK_EQ(s.stats().announcements_ignored, 1u);
    s.feed(at(50ms), eoma(kB, kA, 30, kOther)); // for the group that was not followed
    CHECK(s.heard.empty());
    CHECK_EQ(s.stats().orphan_control, 1u);
    s.sniffer.advance(at(5s));
    // The announcement the receiver did not refuse is followed when the transfer times out,
    // and is too old by then.
    CHECK(s.ends() == (EndList{SniffResult::TimedOut, SniffResult::TimedOut}));
    CHECK_EQ(s.heard[0].pgn, kPgn);
    CHECK_EQ(s.heard[1].pgn, kOther);
    CHECK(s.heard[1].time == at(30ms + 1250ms));
    // With the acknowledgement for its group it completes.
    Sniffer t(options);
    open(t, 30);
    t.feed(at(20ms), dts(kA, kB, first, 1, 2));
    t.feed(at(30ms), rts(kA, kB, 30, kOther));
    t.feed(at(40ms), dts(kA, kB, first, 3, 5));
    CHECK(t.heard.empty());
    t.feed(at(50ms), eoma(kB, kA, 30, kPgn));
    CHECK(t.ends() == (EndList{SniffResult::Completed}));
    CHECK(t.heard[0].data == first);
}

TEST_CASE(sniffer_follows_an_ignored_rts_when_the_receiver_answers_it)
{
    // The receiver ended the running transfer without a frame (or has the message already):
    // its clear-to-send for the other group says so.
    Sniffer s;
    const Bytes second = payload(14, 100);
    open(s, 30);
    s.feed(at(20ms), dts(kA, kB, payload(30), 1, 2));
    J1939Frame other = rts(kA, kB, 14, kOther);
    other.priority = 3;
    s.feed(at(30ms), other);
    CHECK(s.heard.empty());
    s.feed(at(40ms), cts(kB, kA, 2, 1, kOther));
    CHECK(s.ends() == (EndList{SniffResult::Replaced}));
    CHECK_EQ(s.heard[0].pgn, kPgn);
    CHECK(s.heard[0].time == at(30ms)); // the announcement
    CHECK(s.heard[0].noticed == at(40ms));
    s.feed(at(50ms), dts(kA, kB, second, 1, 2));
    s.feed(at(60ms), eoma(kB, kA, 14, kOther));
    CHECK(s.ends() == (EndList{SniffResult::Replaced, SniffResult::Completed}));
    CHECK_EQ(s.heard[1].pgn, kOther);
    CHECK_EQ(s.heard[1].priority, 3);
    CHECK(s.heard[1].started == at(30ms));
    CHECK(s.heard[1].data == second);
    CHECK_EQ(s.stats().announcements_ignored, 1u);
    CHECK_EQ(s.stats().started, 2u);
    CHECK_EQ(s.stats().orphan_control, 0u);
    CHECK_EQ(s.stats().orphan_data, 0u);

    // The receiver had acknowledged the running transfer, of which packets were missed here.
    Sniffer t;
    open(t, 30);
    t.feed(at(20ms), dts(kA, kB, payload(30), 1, 2));
    t.feed(at(30ms), rts(kA, kB, 14, kOther));
    t.feed(at(40ms), eoma(kB, kA, 30, kPgn));
    CHECK(t.heard.empty());
    t.feed(at(40ms), cts(kB, kA, 2, 1, kOther));
    CHECK(t.ends() == (EndList{SniffResult::Incomplete}));
    CHECK(t.heard[0].time == at(40ms));
    CHECK_EQ(t.sniffer.active(), 1u);
    CHECK_EQ(t.stats().orphan_control, 0u);
}

TEST_CASE(sniffer_follows_an_ignored_rts_when_the_receiver_ends_the_transfer_before)
{
    // The receiver answers every RTS: of two for the other group it refused one, so the other
    // is still to be answered when it acknowledges (or aborts) the running transfer.
    const Bytes message = payload(30);
    for (const bool aborts : {false, true})
    {
        Sniffer s;
        open(s, 30);
        s.feed(at(20ms), dts(kA, kB, message, 1, 2));
        s.feed(at(30ms), rts(kA, kB, 14, kOther));
        s.feed(at(31ms), rts(kA, kB, 14, kOther));
        s.feed(at(40ms), conn_abort(kB, kA, kBusyReason, kOther));
        s.feed(at(50ms), dts(kA, kB, message, 3, 5));
        if (aborts)
        {
            s.feed(at(60ms), conn_abort(kB, kA, kTimeoutReason, kPgn));
            CHECK(s.ends() == (EndList{SniffResult::AbortedByReceiver}));
        }
        else
        {
            s.feed(at(60ms), eoma(kB, kA, 30, kPgn));
            CHECK(s.ends() == (EndList{SniffResult::Completed}));
        }
        CHECK_EQ(s.sniffer.active(), 1u);
        s.feed(at(60ms), cts(kB, kA, 2, 1, kOther));
        s.feed(at(70ms), conn_abort(kA, kB, 2, kOther));
        CHECK_EQ(s.heard.size(), 2u);
        CHECK(s.heard[1].end == SniffResult::AbortedBySender);
        CHECK_EQ(s.heard[1].pgn, kOther);
        CHECK(s.heard[1].started == at(31ms)); // the later of the two
        CHECK_EQ(s.stats().orphan_control, 0u);
    }
    // Refused as often as announced: nothing to follow. Nor after the sender's abort.
    {
        Sniffer s;
        open(s, 30);
        s.feed(at(30ms), rts(kA, kB, 14, kOther));
        s.feed(at(31ms), rts(kA, kB, 14, kOther));
        s.feed(at(40ms), {conn_abort(kB, kA, kBusyReason, kOther), conn_abort(kB, kA, kBusyReason, kOther)});
        s.feed(at(50ms), dts(kA, kB, message, 1, 5));
        s.feed(at(60ms), eoma(kB, kA, 30, kPgn));
        CHECK(s.ends() == (EndList{SniffResult::Completed}));
        CHECK_EQ(s.sniffer.active(), 0u);
        CHECK_EQ(s.stats().orphan_control, 0u);

        Sniffer t;
        open(t, 30);
        t.feed(at(30ms), rts(kA, kB, 14, kOther));
        t.feed(at(40ms), conn_abort(kA, kB, 2, kPgn));
        CHECK(t.ends() == (EndList{SniffResult::AbortedBySender}));
        CHECK_EQ(t.sniffer.active(), 0u);
    }
}

TEST_CASE(sniffer_does_not_follow_an_ignored_rts_that_waited_longer_than_an_answer_takes)
{
    // An announcement is answered within the timeout (and the grace). One that is older when
    // the running transfer ends (SniffedTransfer::time) was not answered by this receiver.
    const Bytes message = payload(30);
    for (const bool late : {false, true})
    {
        Sniffer s;
        open(s, 30);
        s.feed(at(30ms), rts(kA, kB, 14, kOther));
        s.feed(at(1000ms), cts(kB, kA, 0, 0xFF, kPgn)); // the receiver holds the connection
        s.feed(at(1530ms) + (late ? 1ns : 0ns), dts(kA, kB, message, 1, 5)); // the receiver has the message
        s.feed(at(1540ms), eoma(kB, kA, 30, kPgn));
        if (late)
        {
            CHECK(s.ends() == (EndList{SniffResult::Completed}));
        }
        else
        {
            // Followed, but the acknowledgement came after the time in which the announcement
            // is answered: it ends at once, and does not wait for a packet to revive it.
            CHECK(s.ends() == (EndList{SniffResult::Completed, SniffResult::TimedOut}));
            CHECK_EQ(s.heard[1].pgn, kOther);
            CHECK(s.heard[1].time == at(30ms + 1250ms));
        }
        CHECK_EQ(s.sniffer.active(), 0u);
    }
}

TEST_CASE(sniffer_times_out_a_followed_announcement_whenever_advance_is_called)
{
    // The announcement is followed when the time moves past the acknowledgement of a transfer
    // with missing packets. By then it can be too old already, and a packet must not revive it:
    // the same frames give the same result with and without an advance() in between.
    const Bytes message = payload(20);
    for (const bool advances : {false, true})
    {
        Sniffer s;
        s.feed(at(0ms), rts(kA, kB, 20, kPgn));
        s.feed(at(1ms), cts(kB, kA, 3, 1, kPgn));
        s.feed(at(10ms), dt(kA, kB, 1, message));
        s.feed(at(20ms), rts(kA, kB, 20, kOther));
        s.feed(at(30ms), eoma(kB, kA, 20, kPgn));
        if (advances)
        {
            s.sniffer.advance(at(1000ms));
            CHECK(s.ends() == (EndList{SniffResult::Incomplete}));
            CHECK_EQ(s.sniffer.active(), 1u); // not too old yet
        }
        s.feed(at(2000ms), dt(kA, kB, 1, message));
        CHECK(s.ends() == (EndList{SniffResult::Incomplete, SniffResult::TimedOut}));
        CHECK_EQ(s.sniffer.active(), 0u);
        s.sniffer.advance(at(10s));
        CHECK_EQ(s.heard.size(), 2u);
        CHECK(s.heard[0].time == at(30ms));
        CHECK_EQ(s.heard[1].pgn, kOther);
        CHECK(s.heard[1].started == at(20ms));
        CHECK(s.heard[1].time == at(20ms + 1250ms));
        CHECK_EQ(s.stats().started, 2u);
        CHECK_EQ(s.stats().timed_out, 1u);
        CHECK_EQ(s.stats().orphan_data, 1u);
    }
}

TEST_CASE(sniffer_follows_an_ignored_rts_when_the_running_transfer_times_out)
{
    // The receiver ended the running transfer without a frame long ago. The next announcement
    // comes just before the sniffer gives that transfer up, and the answer just after.
    const Bytes second = payload(20, 100);
    for (const std::chrono::milliseconds step : {0ms, 1ms, 100ms})
    {
        Sniffer s;
        const auto feed = [&](SimTime time, const J1939Frame& f) {
            if (step != 0ms)
            {
                for (SimTime t = at(0ms); t <= time; t += step)
                {
                    s.sniffer.advance(t); // an advance() before now is ignored
                }
            }
            s.feed(time, f);
        };
        feed(at(0ms), rts(kA, kB, 20, kPgn));
        feed(at(1ms), cts(kB, kA, 3, 1, kPgn));
        feed(at(2ms), dt(kA, kB, 1, payload(20)));
        feed(at(1499ms), rts(kA, kB, 20, kOther));
        feed(at(1503ms), cts(kB, kA, 3, 1, kOther));
        feed(at(1510ms), dt(kA, kB, 1, second));
        feed(at(1511ms), dt(kA, kB, 2, second));
        feed(at(1512ms), dt(kA, kB, 3, second));
        feed(at(1513ms), eoma(kB, kA, 20, kOther));
        CHECK(s.ends() == (EndList{SniffResult::TimedOut, SniffResult::Completed}));
        CHECK_EQ(s.heard[0].pgn, kPgn);
        CHECK(s.heard[0].time == at(2ms + 1250ms));
        CHECK_EQ(s.heard[1].pgn, kOther);
        CHECK(s.heard[1].started == at(1499ms));
        CHECK(s.heard[1].data == second);
        CHECK_EQ(s.stats().started, 2u);
        CHECK_EQ(s.stats().orphan_control, 0u);
        CHECK_EQ(s.stats().orphan_data, 0u);
        CHECK_EQ(s.sniffer.active(), 0u);
    }
    // Nobody answers the announcement: it times out as an announcement without a receiver
    // does, whenever advance() is called.
    for (const bool advances : {false, true})
    {
        Sniffer s;
        open(s, 20);
        s.feed(at(1499ms), rts(kA, kB, 20, kOther));
        if (advances)
        {
            s.sniffer.advance(at(1511ms));
            CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
            CHECK_EQ(s.sniffer.active(), 1u);
        }
        s.sniffer.advance(at(10s));
        CHECK(s.ends() == (EndList{SniffResult::TimedOut, SniffResult::TimedOut}));
        CHECK_EQ(s.heard[1].pgn, kOther);
        CHECK(s.heard[1].time == at(1499ms + 1250ms));
        CHECK_EQ(s.stats().started, 2u);
        CHECK_EQ(s.sniffer.active(), 0u);
    }
    // The receiver refused the announcement: nothing to follow.
    {
        Sniffer s;
        open(s, 20);
        s.feed(at(1499ms), rts(kA, kB, 20, kOther));
        s.feed(at(1500ms), conn_abort(kB, kA, kBusyReason, kOther));
        s.sniffer.advance(at(10s));
        CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
        CHECK_EQ(s.stats().started, 1u);
        CHECK_EQ(s.stats().orphan_control, 0u);
    }
}

TEST_CASE(sniffer_forgets_a_refused_announcement_also_after_a_malformed_one_for_a_third_group)
{
    // A broken sender: a well-formed announcement, then a malformed one for a third group. The
    // receiver refuses both, so nothing follows the running transfer.
    const Bytes message = payload(20);
    constexpr std::uint32_t kThird = 0xD400;
    Sniffer s;
    s.feed(at(0ms), rts(kA, kB, 20, kPgn));
    s.feed(at(1ms), cts(kB, kA, 3, 1, kPgn));
    s.feed(at(10ms), dt(kA, kB, 1, message));
    s.feed(at(20ms), rts(kA, kB, 20, kOther));
    s.feed(at(21ms), rts(kA, kB, 20, kThird, 0xFF, 9)); // more packets than the size needs
    s.feed(at(22ms), conn_abort(kB, kA, kBusyReason, kOther));
    s.feed(at(23ms), conn_abort(kB, kA, kBusyReason, kThird));
    s.feed(at(30ms), dt(kA, kB, 2, message));
    s.feed(at(31ms), dt(kA, kB, 3, message));
    s.feed(at(32ms), eoma(kB, kA, 20, kPgn));
    s.sniffer.advance(at(10s));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK_EQ(s.stats().started, 1u);
    CHECK_EQ(s.stats().announcements_ignored, 2u);
    CHECK_EQ(s.stats().orphan_control, 0u);
    CHECK_EQ(s.sniffer.active(), 0u);
}

TEST_CASE(sniffer_can_replace_the_transfer_on_an_rts_for_another_group)
{
    SnifferOptions options;
    options.other_group = SniffSecondAnnouncement::Replace;
    Sniffer s(options);
    const Bytes second = payload(14, 100);
    open(s, 30);
    s.feed(at(20ms), rts(kA, kB, 14, kOther, 0)); // malformed (no packets per clear-to-send): no effect
    CHECK(s.heard.empty());
    CHECK_EQ(s.stats().announcements_malformed, 1u);
    s.feed(at(30ms), rts(kA, kB, 14, kOther));
    CHECK(s.ends() == (EndList{SniffResult::Replaced}));
    CHECK_EQ(s.heard[0].pgn, kPgn);
    s.feed(at(40ms), dts(kA, kB, second, 1, 2));
    s.feed(at(50ms), eoma(kB, kA, 14, kOther));
    CHECK(s.ends() == (EndList{SniffResult::Replaced, SniffResult::Completed}));
    CHECK_EQ(s.heard[1].pgn, kOther);
    CHECK(s.heard[1].data == second);
    CHECK_EQ(s.stats().announcements_ignored, 0u);
}

// --- groups that are single-frame only ----------------------------------------------------------

TEST_CASE(sniffer_refuses_a_group_that_is_single_frame_only)
{
    for (const std::uint32_t pgn : {kPgnRequest, kPgnAddressClaim})
    {
        Sniffer s(with_broadcasts());
        const Bytes message = payload(14);
        open(s, 14, pgn);
        s.feed(at(20ms), dts(kA, kB, message, 1, 2));
        s.feed(at(30ms), eoma(kB, kA, 14, pgn));
        CHECK(s.ends() == (EndList{SniffResult::Refused}));
        CHECK(s.heard[0].data.empty());
        CHECK(s.heard[0].time == at(20ms));
        CHECK_EQ(s.heard[0].pgn, pgn);
        s.feed(at(100ms), bam(kA, 14, pgn));
        s.feed(at(150ms), dt(kA, kGlobal, 1, message));
        s.feed(at(200ms), dt(kA, kGlobal, 2, message));
        CHECK(s.ends() == (EndList{SniffResult::Refused, SniffResult::Refused}));
        CHECK_EQ(s.stats().refused, 2u);
        CHECK_EQ(s.stats().completed, 0u);
    }
}

// --- an acknowledgement while packets are missing -----------------------------------------------

TEST_CASE(sniffer_decides_an_early_acknowledgement_when_the_time_moves_on)
{
    const Bytes message = payload(20);
    {
        // Frames with the same time can arrive in either order: the last packet after the
        // acknowledgement still completes the message.
        Sniffer s;
        open(s, 20);
        s.feed(at(20ms), dts(kA, kB, message, 1, 2));
        s.feed(at(30ms), eoma(kB, kA, 20, kPgn));
        s.sniffer.advance(at(30ms)); // the same time: not decided yet
        CHECK(s.heard.empty());
        CHECK_EQ(s.sniffer.active(), 1u);
        s.feed(at(30ms), dt(kA, kB, 3, message));
        CHECK(s.ends() == (EndList{SniffResult::Completed}));
        CHECK(s.heard[0].data == message);
        CHECK(s.heard[0].time == at(30ms));
    }
    {
        // The time moves on with advance(): the packets were missed.
        Sniffer s;
        open(s, 20);
        s.feed(at(20ms), dts(kA, kB, message, 1, 2));
        s.feed(at(30ms), eoma(kB, kA, 20, kPgn));
        s.sniffer.advance(at(31ms));
        CHECK(s.ends() == (EndList{SniffResult::Incomplete}));
        CHECK(s.heard[0].time == at(30ms));
        CHECK(s.heard[0].noticed == at(31ms));
        CHECK(s.heard[0].data.empty());
        CHECK_EQ(s.stats().incomplete, 1u);
    }
    {
        // The time moves on with any later frame; a packet that comes then is too late.
        Sniffer s;
        open(s, 20);
        s.feed(at(20ms), dts(kA, kB, message, 1, 2));
        s.feed(at(30ms), eoma(kB, kA, 20, kPgn));
        s.feed(at(31ms), dt(kA, kB, 3, message));
        CHECK(s.ends() == (EndList{SniffResult::Incomplete}));
        CHECK_EQ(s.stats().orphan_data, 1u);
    }
}

// --- joining late, places -----------------------------------------------------------------------

TEST_CASE(sniffer_drops_a_transfer_it_joined_in_the_middle_and_takes_the_next)
{
    Sniffer s;
    const Bytes message = payload(20);
    s.feed(at(0ms), cts(kB, kA, 3, 1, kPgn));
    s.feed(at(10ms), dts(kA, kB, message, 1, 3));
    s.feed(at(20ms), eoma(kB, kA, 20, kPgn));
    s.feed(at(30ms), conn_abort(kB, kA, 1, kPgn));
    CHECK(s.heard.empty());
    CHECK_EQ(s.stats().orphan_control, 3u);
    CHECK_EQ(s.stats().orphan_data, 3u);
    s.feed(at(100ms), rts(kA, kB, 20, kPgn));
    s.feed(at(110ms), cts(kB, kA, 3, 1, kPgn));
    s.feed(at(120ms), dts(kA, kB, message, 1, 3));
    s.feed(at(130ms), eoma(kB, kA, 20, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Completed}));
    CHECK_EQ(s.stats().started, 1u);
}

TEST_CASE(sniffer_without_a_free_place_counts_the_announcement_and_stopped_transfers_make_room)
{
    SnifferOptions options;
    options.sessions = 2;
    Sniffer s(options);
    s.feed(at(0ms), rts(kA, kB, 30, kPgn));
    s.feed(at(100ms), rts(kA, kC, 30, kPgn));
    s.feed(at(200ms), rts(kC, kB, 30, kPgn));
    CHECK_EQ(s.stats().no_session, 1u);
    CHECK_EQ(s.stats().started, 2u);
    CHECK_EQ(s.sniffer.active(), 2u);
    // The first one has stopped: it is cleared before the new one looks for a place.
    s.feed(at(1501ms), rts(kC, kB, 30, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::TimedOut}));
    CHECK_EQ(s.heard[0].da, kB);
    CHECK_EQ(s.stats().no_session, 1u);
    CHECK_EQ(s.stats().started, 3u);
    CHECK_EQ(s.sniffer.active(), 2u);
}

TEST_CASE(sniffer_follows_transfers_that_run_at_the_same_time)
{
    Sniffer s(with_broadcasts());
    const Bytes ab = payload(20, 1);
    const Bytes ba = payload(20, 2);
    const Bytes cb = payload(20, 3);
    const Bytes all = payload(20, 4);
    s.feed(at(0ms), rts(kA, kB, 20, kPgn));
    s.feed(at(0ms), rts(kB, kA, 20, kPgn));
    s.feed(at(0ms), rts(kC, kB, 20, kOther));
    s.feed(at(0ms), bam(kC, 20, kPgn));
    for (std::uint8_t k = 1; k <= 3; ++k)
    {
        const SimTime time = at(50ms * k);
        s.feed(time, dt(kA, kB, k, ab));
        s.feed(time, dt(kB, kA, k, ba));
        s.feed(time, dt(kC, kB, k, cb));
        s.feed(time, dt(kC, kGlobal, k, all));
    }
    s.feed(at(200ms), eoma(kB, kC, 20, kOther));
    s.feed(at(200ms), eoma(kA, kB, 20, kPgn));
    s.feed(at(200ms), eoma(kB, kA, 20, kPgn));
    CHECK(s.ends() == (EndList{SniffResult::Completed, SniffResult::Completed, SniffResult::Completed, SniffResult::Completed}));
    CHECK(s.heard[0].data == all);
    CHECK(s.heard[1].data == cb);
    CHECK(s.heard[2].data == ba);
    CHECK(s.heard[3].data == ab);
}

// --- announcements that are not followed --------------------------------------------------------

TEST_CASE(sniffer_does_not_follow_an_announcement_the_engine_would_not_accept)
{
    Sniffer s(with_broadcasts());
    s.feed(at(0ms), rts(kA, kB, 8, kPgn));             // fits a single frame
    s.feed(at(0ms), rts(kA, kB, 1786, kPgn, 0xFF, 0)); // too large
    s.feed(at(0ms), rts(kA, kB, 30, kPgn, 0xFF, 4));   // 30 bytes are 5 packets
    s.feed(at(0ms), rts(kA, kB, 30, kPgn, 0));         // no packet per clear-to-send
    s.feed(at(0ms), rts(kA, kB, 30, 0x40000));         // not a group
    s.feed(at(0ms), rts(kA, kGlobal, 30, kPgn));       // a connection to all
    s.feed(at(0ms), bam(kA, 8, kPgn));
    s.feed(at(0ms), bam(kA, 1786, kPgn, 0));
    s.feed(at(0ms), bam(kA, 30, kPgn, 6));
    s.feed(at(0ms), bam(kA, 30, 0x40000));
    s.feed(at(0ms), bam(kA, 30, kPgn, -1, kB)); // a broadcast to one
    CHECK_EQ(s.stats().announcements_malformed, 11u);
    CHECK_EQ(s.stats().started, 0u);
    CHECK_EQ(s.sniffer.active(), 0u);
    // The receiver's refusal then finds no transfer.
    s.feed(at(1ms), conn_abort(kB, kA, 250, kPgn));
    CHECK_EQ(s.stats().orphan_control, 1u);
    // The largest and the smallest message are followed.
    s.feed(at(2ms), rts(kA, kB, 1785, kPgn));
    s.feed(at(2ms), bam(kA, 9, kPgn));
    CHECK_EQ(s.stats().started, 2u);
    // Frames of the group with other content are left alone.
    s.feed(at(3ms), frame(7, kPgnTpCm, kA, kB, {16, 30, 0}));
    s.feed(at(3ms), frame(7, kPgnTpCm, kA, kB, cm(99, 0, 0, 0, 0, kPgn)));
    s.feed(at(3ms), cts(kB, kGlobal, 1, 1, kPgn));
    s.feed(at(3ms), conn_abort(kB, kGlobal, 1, kPgn));
    s.feed(at(3ms), eoma(kB, kGlobal, 1785, kPgn));
    CHECK_EQ(s.stats().orphan_control, 4u);
    CHECK_EQ(s.sniffer.active(), 2u);
    CHECK(s.heard.empty());
}

// --- the object ---------------------------------------------------------------------------------

TEST_CASE(sniffer_rejects_options_that_cannot_work_and_says_what_to_give)
{
    const auto make = [](auto change) {
        SnifferOptions options;
        change(options);
        return [options] { TransferSniffer sniffer(options); };
    };
    CHECK(throws_with<std::invalid_argument>(make([](SnifferOptions& o) { o.sessions = 0; }),
                                             "SnifferOptions::sessions is 0. Give the number of transfers to follow"));
    CHECK(throws_with<std::invalid_argument>(make([](SnifferOptions& o) { o.timeout = 0ms; }),
                                             "SnifferOptions::timeout is 0 ns. It must be greater than 0"));
    CHECK(throws_with<std::invalid_argument>(make([](SnifferOptions& o) { o.broadcast_timeout = -1ms; }),
                                             "SnifferOptions::broadcast_timeout is -1000000 ns. It must be greater than 0"));
    CHECK(throws_with<std::invalid_argument>(make([](SnifferOptions& o) { o.grace = -1ns; }),
                                             "SnifferOptions::grace is -1 ns. It must be 0 or more"));
    SnifferOptions fine;
    fine.sessions = 1;
    fine.grace = 0ms;
    TransferSniffer sniffer(fine);
    CHECK_EQ(sniffer.options().sessions, 1u);
    // The defaults are the engine's timeouts (left empty, the sniffer takes them from the
    // engine's default timing).
    CHECK(TransferSniffer{}.options().timeout == SimDuration{1250ms});
    CHECK(TransferSniffer{}.options().broadcast_timeout == SimDuration{750ms});
    CHECK(SnifferOptions{}.grace == 250ms);
    CHECK_EQ(SnifferOptions{}.sessions, 32u);
    CHECK(!SnifferOptions{}.broadcasts);
}

TEST_CASE(sniffer_handler_may_not_call_back_into_the_sniffer)
{
    TransferSniffer sniffer;
    std::string said;
    int calls = 0;
    sniffer.on_transfer_end([&](const SniffedTransfer&) {
        ++calls;
        try
        {
            sniffer.advance(at(10s));
        }
        catch (const std::logic_error& e)
        {
            said = e.what();
        }
        CHECK(throws_with<std::logic_error>([&] { sniffer.feed(TimedFrame{at(10s), to_can(rts(kA, kB, 30, kPgn))}); },
                                            "feed() was called from the on_transfer_end handler"));
        CHECK(throws_with<std::logic_error>([&] { sniffer.on_transfer_end({}); },
                                            "on_transfer_end() was called from the on_transfer_end handler"));
        CHECK_EQ(sniffer.active(), 0u); // the transfer is over when the handler hears of it
    });
    sniffer.feed(TimedFrame{at(0ms), to_can(rts(kA, kB, 30, kPgn))});
    sniffer.feed(TimedFrame{at(1ms), to_can(conn_abort(kA, kB, 2, kPgn))});
    CHECK_EQ(calls, 1);
    CHECK(said == "vehicle_sil::j1939::TransferSniffer: advance() was called from the on_transfer_end handler. "
                  "Copy what the handler needs and call it after feed() or advance() has returned");
    // Usable again afterwards, and without a handler transfers are only counted.
    sniffer.on_transfer_end({});
    sniffer.feed(TimedFrame{at(2ms), to_can(rts(kA, kB, 30, kPgn))});
    sniffer.advance(at(10s));
    CHECK_EQ(sniffer.statistics().timed_out, 1u);
    CHECK_EQ(calls, 1);
}

TEST_CASE(sniffer_handler_that_throws_leaves_the_sniffer_usable)
{
    TransferSniffer sniffer;
    int calls = 0;
    sniffer.on_transfer_end([&](const SniffedTransfer&) {
        throw std::runtime_error("handler " + std::to_string(++calls));
    });
    sniffer.feed(TimedFrame{at(0ms), to_can(rts(kA, kB, 30, kPgn))});
    sniffer.feed(TimedFrame{at(0ms), to_can(rts(kA, kC, 30, kPgn))});
    // Both transfers end in this call; the first exception leaves it when it is done.
    CHECK(throws_with<std::runtime_error>([&] { sniffer.advance(at(10s)); }, "handler 1"));
    CHECK_EQ(sniffer.active(), 0u);
    CHECK_EQ(calls, 2);
    CHECK_EQ(sniffer.statistics().timed_out, 2u);
    sniffer.advance(at(11s)); // nothing is left over
    CHECK_EQ(calls, 2);
}

TEST_CASE(sniffer_handles_the_frame_before_it_passes_on_what_the_handler_threw)
{
    // feed() ends two transfers before it handles its frame (one timed out, one is replaced)
    // and both handler calls throw: the frame is handled all the same, and the first exception
    // leaves feed() afterwards.
    Sniffer s;
    int calls = 0;
    std::vector<SniffResult> ends;
    Bytes data;
    s.sniffer.on_transfer_end([&](const SniffedTransfer& t) {
        ends.push_back(t.result);
        data.assign(t.data.begin(), t.data.end());
        if (t.result != SniffResult::Completed)
        {
            throw std::runtime_error("handler " + std::to_string(++calls));
        }
    });
    const Bytes message = payload(14);
    s.feed(at(0ms), rts(kA, kC, 30, kPgn)); // never answered
    s.feed(at(1400ms), rts(kA, kB, 30, kPgn));
    CHECK(throws_with<std::runtime_error>([&] { s.feed(at(1501ms), rts(kA, kB, 14, kPgn)); }, "handler 1"));
    CHECK(ends == (EndList{SniffResult::TimedOut, SniffResult::Replaced}));
    CHECK_EQ(s.sniffer.active(), 1u);
    CHECK_EQ(s.stats().started, 3u);
    // Nothing is left over for the next call, and the announcement is followed.
    s.feed(at(1510ms), cts(kB, kA, 2, 1, kPgn));
    s.feed(at(1520ms), dts(kA, kB, message, 1, 2));
    s.feed(at(1530ms), eoma(kB, kA, 14, kPgn));
    CHECK(ends == (EndList{SniffResult::TimedOut, SniffResult::Replaced, SniffResult::Completed}));
    CHECK(data == message);
    CHECK_EQ(s.stats().orphan_control, 0u);
    CHECK_EQ(s.stats().orphan_data, 0u);
}

// --- ending the transfers of an address ---------------------------------------------------------

TEST_CASE(sniffer_ends_the_transfers_from_and_to_an_address_as_lost)
{
    Sniffer s(with_broadcasts());
    s.feed(at(0ms), rts(kA, kB, 30, kPgn));   // from A
    s.feed(at(1ms), rts(kC, kA, 30, kPgn));   // to A
    s.feed(at(2ms), bam(kA, 30, kOther));     // a broadcast of A
    s.feed(at(3ms), rts(kB, kC, 30, kPgn));   // not A's
    CHECK_EQ(s.sniffer.active(), 4u);
    CHECK_EQ(s.sniffer.end_transfers_of(kA, at(5ms)), 3u);
    CHECK_EQ(s.sniffer.active(), 1u);
    CHECK(s.heard.size() == 3u);
    for (const Heard& h : s.heard)
    {
        CHECK(h.end == SniffResult::Lost);
        CHECK(h.time == at(5ms));
        CHECK(h.noticed == at(5ms));
        CHECK(h.sa == kA || h.da == kA);
        CHECK(h.data.empty());
    }
    CHECK(s.heard[0].sa == kA && s.heard[0].da == kB && s.heard[0].started == at(0ms));
    CHECK(s.heard[1].sa == kC && s.heard[1].da == kA);
    CHECK(s.heard[2].da == kGlobal);
    CHECK_EQ(s.stats().lost, 3u);
    // Nothing left to end, and the other transfer goes on to its end.
    CHECK_EQ(s.sniffer.end_transfers_of(kA, at(6ms)), 0u);
    const Bytes message = payload(30);
    s.feed(at(10ms), cts(kC, kB, 5, 1, kPgn));
    s.feed(at(20ms), dts(kB, kC, message, 1, 5));
    s.feed(at(30ms), eoma(kC, kB, 30, kPgn));
    CHECK(s.heard.size() == 4u);
    CHECK(s.heard[3].end == SniffResult::Completed);
    CHECK(s.heard[3].data == message);
    CHECK_EQ(s.stats().lost, 3u);
    // The frames of the ended transfers find none, and a new announcement is followed again.
    s.feed(at(40ms), cts(kB, kA, 5, 1, kPgn));
    CHECK_EQ(s.stats().orphan_control, 1u);
    s.feed(at(50ms), rts(kA, kB, 30, kPgn));
    CHECK_EQ(s.sniffer.active(), 1u);
}

TEST_CASE(sniffer_ending_the_transfers_of_an_address_forgets_the_announcement_that_waited)
{
    Sniffer s;
    open(s, 30);
    s.feed(at(20ms), rts(kA, kB, 14, kOther)); // ignored and remembered
    CHECK_EQ(s.stats().announcements_ignored, 1u);
    CHECK_EQ(s.sniffer.end_transfers_of(kB, at(25ms)), 1u);
    CHECK(s.ends() == (EndList{SniffResult::Lost}));
    CHECK_EQ(s.sniffer.active(), 0u);
    // The receiver's answer to the remembered announcement starts nothing.
    s.feed(at(30ms), cts(kB, kA, 2, 1, kOther));
    CHECK_EQ(s.sniffer.active(), 0u);
    CHECK_EQ(s.stats().started, 1u);
    CHECK_EQ(s.stats().orphan_control, 1u);
}

TEST_CASE(sniffer_ending_the_transfers_of_an_address_moves_the_time_first)
{
    // A transfer that had timed out before is TimedOut whether or not advance() was called
    // between, and an acknowledgement that waited is decided.
    for (const bool advanced : {false, true})
    {
        Sniffer s;
        s.feed(at(0ms), rts(kA, kB, 30, kPgn));
        s.feed(at(1000ms), rts(kA, kC, 30, kPgn));
        if (advanced)
        {
            s.sniffer.advance(at(1600ms));
        }
        CHECK_EQ(s.sniffer.end_transfers_of(kA, at(1600ms)), 1u);
        CHECK(s.heard.size() == 2u);
        CHECK(s.heard[0].end == SniffResult::TimedOut);
        CHECK(s.heard[0].time == at(1250ms));
        CHECK(s.heard[1].end == SniffResult::Lost);
        CHECK(s.heard[1].da == kC);
        CHECK(s.heard[1].time == at(1600ms));
    }
    {
        Sniffer s;
        open(s, 14);
        s.feed(at(20ms), eoma(kB, kA, 14, kPgn)); // before any packet
        CHECK_EQ(s.sniffer.end_transfers_of(kA, at(20ms)), 1u); // the same time: not decided yet
        CHECK(s.ends() == (EndList{SniffResult::Lost}));
    }
    {
        Sniffer s;
        open(s, 14);
        s.feed(at(20ms), eoma(kB, kA, 14, kPgn));
        CHECK_EQ(s.sniffer.end_transfers_of(kA, at(21ms)), 0u); // decided by the time
        CHECK(s.ends() == (EndList{SniffResult::Incomplete}));
        // An earlier time moves nothing back.
        s.feed(at(100ms), rts(kA, kB, 30, kPgn));
        CHECK_EQ(s.sniffer.end_transfers_of(kB, at(50ms)), 1u);
        CHECK(s.heard.back().time == at(50ms));
        CHECK(s.heard.back().noticed == at(100ms));
    }
}

TEST_CASE(sniffer_ending_the_transfers_of_an_address_follows_the_handler_rules)
{
    TransferSniffer sniffer;
    int calls = 0;
    sniffer.on_transfer_end([&](const SniffedTransfer&) {
        ++calls;
        CHECK(throws_with<std::logic_error>(
            [&] { static_cast<void>(sniffer.end_transfers_of(kA, at(1s))); },
            "vehicle_sil::j1939::TransferSniffer: end_transfers_of() was called from the on_transfer_end handler. Copy "
            "what the handler needs and call it after feed() or advance() has returned"));
        throw std::runtime_error("handler " + std::to_string(calls));
    });
    sniffer.feed(TimedFrame{at(0ms), to_can(rts(kA, kB, 30, kPgn))});
    sniffer.feed(TimedFrame{at(0ms), to_can(rts(kA, kC, 30, kPgn))});
    // Both end; the first exception leaves the call when it is done.
    CHECK(throws_with<std::runtime_error>([&] { static_cast<void>(sniffer.end_transfers_of(kA, at(1ms))); }, "handler 1"));
    CHECK_EQ(calls, 2);
    CHECK_EQ(sniffer.active(), 0u);
    CHECK_EQ(sniffer.statistics().lost, 2u);
    // Without transfers and without a handler it is a plain 0.
    sniffer.on_transfer_end({});
    CHECK_EQ(sniffer.end_transfers_of(kA, at(2ms)), 0u);
    TransferSniffer fresh;
    CHECK_EQ(fresh.end_transfers_of(kA, at(0ms)), 0u);
}

// --- frame event observer, tags, acknowledged_at, for_each_active & checkpoint/restore ----------

TEST_CASE(sniffer_frame_events_tags_and_acknowledged_at_metadata)
{
    using vehicle_sil::j1939::ActiveTransfer;
    using vehicle_sil::j1939::SniffFrameEvent;
    using vehicle_sil::j1939::SniffFrameRole;

    SnifferOptions opts = with_broadcasts();
    opts.sessions = 2;
    TransferSniffer sniffer(opts);

    std::vector<SniffFrameEvent> events;
    std::vector<SniffedTransfer> transfers;
    std::vector<Bytes> payloads;
    sniffer.on_frame_event([&](const SniffFrameEvent& ev) { events.push_back(ev); });
    sniffer.on_transfer_end([&](const SniffedTransfer& t) {
        transfers.push_back(t);
        payloads.emplace_back(t.data.begin(), t.data.end());
    });

    auto feed_tagged = [&](SimTime time, const J1939Frame& f, std::uint64_t tag) {
        const auto can_f = to_can(f);
        const auto id = vehicle_sil::j1939::Identifier::decode(can_f);
        CHECK(id.has_value());
        sniffer.feed(SniffFrame{time, id->pgn, id->priority, id->source, id->destination, can_f.payload(), tag});
    };

    const Bytes msg = payload(20);
    // Orphan data + orphan control + malformed announcement before any session starts.
    feed_tagged(at(1ms), dt(kA, kB, 1, Bytes(7, 0xAA)), 101);
    feed_tagged(at(2ms), eoma(kB, kA, 20, kPgn), 102);
    feed_tagged(at(3ms), rts(kA, kGlobal, 20, kPgn), 103); // RTS to global address -> malformed

    CHECK_EQ(events.size(), 3u);
    CHECK(events[0].role == SniffFrameRole::OrphanData && events[0].session_id == 0u && events[0].tag == 101u &&
          events[0].tp_seq == 1u);
    CHECK(events[1].role == SniffFrameRole::OrphanControl && events[1].session_id == 0u && events[1].tag == 102u &&
          events[1].from_responder);
    CHECK(events[2].role == SniffFrameRole::MalformedAnnouncement && events[2].session_id == 0u &&
          events[2].tag == 103u && events[2].bad_packet);

    // Full RTS/CTS with retransmit (conflicting bytes) + KeepRunning ignored waiting RTS promotion!
    events.clear();
    feed_tagged(at(10ms), rts(kA, kB, 20, kPgn), 201);
    feed_tagged(at(15ms), cts(kB, kA, 3, 1, kPgn), 202);
    const auto pkts = dts(kA, kB, msg, 1, 3);
    feed_tagged(at(20ms), pkts[0], 203);
    feed_tagged(at(25ms), pkts[1], 204);
    // Retransmit pkt 2 with conflicting byte
    J1939Frame bad_dup = pkts[1];
    bad_dup.data[1] ^= 0xFFu;
    feed_tagged(at(28ms), bad_dup, 205);
    feed_tagged(at(30ms), pkts[2], 206);
    // Second RTS on different PGN while KeepRunning -> ignored + remembered with tag 207
    feed_tagged(at(35ms), rts(kA, kB, 14, kOther), 207);
    // EOMA arrives at 50ms (distinct from last data at 30ms!) -> promotes waiting RTS with tag 207!
    feed_tagged(at(50ms), eoma(kB, kA, 20, kPgn), 208);

    CHECK_EQ(transfers.size(), 1u);
    CHECK(transfers[0].result == SniffResult::Completed);
    CHECK(transfers[0].session_id != 0u);
    CHECK(!transfers[0].broadcast);
    CHECK_EQ(transfers[0].packets, 3u);
    CHECK_EQ(transfers[0].packets_seen, 3u);
    CHECK_EQ(transfers[0].conflicting_packets, 1u);
    CHECK(transfers[0].time == at(30ms));
    CHECK(transfers[0].acknowledged_at == std::optional<SimTime>{at(50ms)});
    CHECK(payloads[0] == msg);

    // Verify frame events: RTS(201), CTS(202), DT1(203), DT2(204), DT2-conflict(205), DT3(206),
    // IgnoredAnnouncement(207), EOMA(208), promoted RTS(207)!
    CHECK_EQ(events.size(), 9u);
    const std::uint64_t sid1 = transfers[0].session_id;
    CHECK(events[0].role == SniffFrameRole::Rts && events[0].session_id == sid1 && events[0].tag == 201u);
    CHECK(events[1].role == SniffFrameRole::Cts && events[1].session_id == sid1 && events[1].tag == 202u &&
          events[1].from_responder);
    CHECK(events[4].role == SniffFrameRole::Data && events[4].session_id == sid1 && events[4].tag == 205u &&
          events[4].retransmit && events[4].conflicting);
    CHECK(events[6].role == SniffFrameRole::IgnoredAnnouncement && events[6].session_id == sid1 &&
          events[6].tag == 207u);
    CHECK(events[7].role == SniffFrameRole::EndOfMsgAck && events[7].session_id == sid1 && events[7].tag == 208u &&
          events[7].from_responder);
    // Promoted waiting RTS preserved tag 207 under a new session_id!
    CHECK(events[8].role == SniffFrameRole::Rts && events[8].session_id != 0u && events[8].session_id != sid1 &&
          events[8].tag == 207u);

    // Fill max_transfers=2 (1 already active from promoted RTS) then trigger NoSession!
    feed_tagged(at(60ms), bam(kC, 20, kPgn), 301);
    events.clear();
    feed_tagged(at(61ms), rts(kB, kC, 20, kPgn), 302);
    CHECK_EQ(events.size(), 1u);
    CHECK(events[0].role == SniffFrameRole::NoSession && events[0].session_id == 0u && events[0].tag == 302u);

    // for_each_active reports the 2 active sessions without advancing clock or mutating state
    std::vector<ActiveTransfer> active;
    sniffer.for_each_active([&](const ActiveTransfer& a) { active.push_back(a); });
    CHECK_EQ(active.size(), 2u);
    CHECK_EQ(sniffer.active(), 2u);
    CHECK(!active[0].broadcast && active[0].pgn.value() == kOther);
    CHECK(active[1].broadcast && active[1].pgn.value() == kPgn);
}

TEST_CASE(sniffer_checkpoint_restore_preserves_mid_transfer_state_identically)
{
    SnifferOptions opts = with_broadcasts();
    TransferSniffer live(opts);
    std::vector<SniffedTransfer> live_done;
    std::vector<Bytes> live_data;
    live.on_transfer_end([&](const SniffedTransfer& t) {
        live_done.push_back(t);
        live_data.emplace_back(t.data.begin(), t.data.end());
    });

    const Bytes bam_msg = payload(20);
    const Bytes rts_msg = payload(28);
    const auto bam_dts = dts(kA, kGlobal, bam_msg, 1, 3);
    const auto rts_dts = dts(kB, kC, rts_msg, 1, 4);

    // Start both a BAM and an RTS/CTS, feed partial data, then checkpoint!
    live.feed(TimedFrame{at(10ms), to_can(bam(kA, 20, kPgn))});
    live.feed(TimedFrame{at(15ms), to_can(bam_dts[0])});
    live.feed(TimedFrame{at(20ms), to_can(rts(kB, kC, 28, kOther))});
    live.feed(TimedFrame{at(25ms), to_can(cts(kC, kB, 4, 1, kOther))});
    live.feed(TimedFrame{at(30ms), to_can(rts_dts[0])});
    live.feed(TimedFrame{at(35ms), to_can(rts_dts[1])});

    const auto cp = live.checkpoint();
    CHECK_EQ(cp.sessions.size(), 2u);

    TransferSniffer restored(opts);
    std::vector<SniffedTransfer> restored_done;
    std::vector<Bytes> restored_data;
    restored.on_transfer_end([&](const SniffedTransfer& t) {
        restored_done.push_back(t);
        restored_data.emplace_back(t.data.begin(), t.data.end());
    });
    restored.restore(cp);
    CHECK_EQ(restored.active(), 2u);

    // Feed identical remaining frames to both live and restored sniffers.
    const std::vector<TimedFrame> tail = {
        TimedFrame{at(40ms), to_can(bam_dts[1])},
        TimedFrame{at(45ms), to_can(rts_dts[2])},
        TimedFrame{at(50ms), to_can(bam_dts[2])},
        TimedFrame{at(55ms), to_can(rts_dts[3])},
        TimedFrame{at(70ms), to_can(eoma(kC, kB, 28, kOther))},
    };
    for (const auto& f : tail)
    {
        live.feed(f);
        restored.feed(f);
    }

    CHECK_EQ(live_done.size(), 2u);
    CHECK_EQ(restored_done.size(), 2u);
    for (std::size_t i = 0; i < 2u; ++i)
    {
        CHECK(live_done[i].result == restored_done[i].result);
        CHECK_EQ(live_done[i].session_id, restored_done[i].session_id);
        CHECK_EQ(live_done[i].broadcast, restored_done[i].broadcast);
        CHECK_EQ(live_done[i].pgn.value(), restored_done[i].pgn.value());
        CHECK(live_done[i].started == restored_done[i].started);
        CHECK(live_done[i].time == restored_done[i].time);
        CHECK(live_done[i].acknowledged_at == restored_done[i].acknowledged_at);
        CHECK_EQ(live_done[i].packets, restored_done[i].packets);
        CHECK_EQ(live_done[i].packets_seen, restored_done[i].packets_seen);
        CHECK(live_data[i] == restored_data[i]);
    }
}
