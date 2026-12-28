// SPDX-License-Identifier: MIT
//
// Unit and real SIL Kit tests for RunCanRecorder's scenario-observation handoff:
// same-virtual-time FIFO bursts, cross-bus deterministic (at, net_idx) ordering, cutoff trim with
// zero evictions and exact CanRingLog + J1939 TransferSniffer seq parity, --record-can OFF zero
// CanRingLog allocation, after_scenario: pause handover contiguous seq, and ungated dynamic
// scenario canonical seq parity.

#include "test_harness.hpp"
#include "silkit_test_util.hpp"

#include "run_can_recorder.hpp"
#include "run_scenario_can.hpp"

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/can_log/j1939_messages.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/j1939/transfer_sniffer.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <silkit/services/can/ICanController.hpp>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include <type_traits>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::runner::detail;
namespace sk = SilKit::Services::Can;

namespace {

sk::CanFrameEvent make_can_event(std::int64_t at_ms, std::uint32_t can_id, bool extended,
                                 std::span<const std::uint8_t> payload)
{
    sk::CanFrameEvent ev{};
    ev.timestamp = std::chrono::milliseconds(at_ms);
    ev.frame.canId = can_id;
    if (extended)
    {
        ev.frame.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
    }
    ev.frame.dlc = static_cast<std::uint16_t>(payload.size());
    ev.frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
    return ev;
}

/// Encodes a J1939 29-bit CAN ID from priority, PGN, SA, and optional DA (for PDU1).
constexpr std::uint32_t make_j1939_id(std::uint8_t priority, std::uint32_t pgn, std::uint8_t sa,
                                      std::uint8_t da = 0) noexcept
{
    const std::uint32_t pf = (pgn >> 8) & 0xFFu;
    const std::uint32_t ps = pf < 240u ? da : (pgn & 0xFFu);
    const std::uint32_t dp = (pgn >> 16) & 0x3u;
    return (static_cast<std::uint32_t>(priority & 0x7u) << 26) | (dp << 24) | (pf << 16) | (ps << 8) | sa;
}

/// Encodes EEC1 (PGN 0xF004) 8-byte payload with engine speed in bytes 3..4 (0.125 rpm/bit).
std::array<std::uint8_t, 8> make_eec1_payload(std::uint16_t rpm) noexcept
{
    const std::uint16_t raw = static_cast<std::uint16_t>(rpm * 8u);
    return {0xFF, 0xFF, 0xFF, static_cast<std::uint8_t>(raw & 0xFFu), static_cast<std::uint8_t>((raw >> 8) & 0xFFu),
            0xFF, 0xFF, 0xFF};
}

std::uint16_t decode_eec1_rpm(const CapturedCanFrame& f) noexcept
{
    const std::uint16_t raw = static_cast<std::uint16_t>(f.data[3]) |
                              static_cast<std::uint16_t>(static_cast<std::uint16_t>(f.data[4]) << 8);
    return static_cast<std::uint16_t>(raw / 8u);
}

struct ObservedJ1939Message
{
    std::uint64_t first_seq = 0;
    std::uint64_t last_seq = 0;
    std::int64_t started_at_ns = 0;
    std::int64_t at_ns = 0;
    std::uint16_t net_idx = 0;
    std::uint32_t pgn = 0;
    std::uint8_t sa = 0;
    std::optional<std::uint8_t> da{};
    std::vector<std::uint8_t> data{};
};

/// Reconstructs J1939 single-frame and BAM messages directly from a scenario's observed frame
/// stream via `j1939::TransferSniffer` (one per bus), matching `can_log::query_j1939_messages()`.
std::vector<ObservedJ1939Message> reconstruct_j1939_from_stream(std::size_t net_count,
                                                                std::span<const CapturedCanFrame> frames)
{
    std::vector<ObservedJ1939Message> out;
    struct BusState
    {
        std::unique_ptr<j1939::TransferSniffer> sniffer;
        std::map<std::uint64_t, std::pair<std::uint64_t, std::uint64_t>> session_seqs;
    };
    std::vector<BusState> buses(net_count);
    for (std::size_t i = 0; i < net_count; ++i)
    {
        j1939::SnifferOptions opts;
        opts.broadcasts = true;
        opts.delivery = j1939::SniffDelivery::WhenAcknowledged;
        opts.other_group = j1939::SniffSecondAnnouncement::KeepRunning;
        buses[i].sniffer = std::make_unique<j1939::TransferSniffer>(opts);
        const auto net_idx = static_cast<std::uint16_t>(i);
        buses[i].sniffer->on_transfer_end([&out, &buses, net_idx](const j1939::SniffedTransfer& tr) {
            if (tr.result != j1939::SniffResult::Completed)
            {
                return;
            }
            const auto it = buses[net_idx].session_seqs.find(tr.session_id);
            ObservedJ1939Message msg;
            if (it != buses[net_idx].session_seqs.end())
            {
                msg.first_seq = it->second.first;
                msg.last_seq = it->second.second;
            }
            msg.started_at_ns = to_ns(tr.started);
            msg.at_ns = to_ns(tr.time);
            msg.net_idx = net_idx;
            msg.pgn = tr.pgn.value();
            msg.sa = tr.source;
            msg.da = tr.destination;
            msg.data.assign(tr.data.begin(), tr.data.end());
            out.push_back(std::move(msg));
        });
        buses[i].sniffer->on_frame_event([&buses, net_idx](const j1939::SniffFrameEvent& ev) {
            if (ev.session_id == 0)
            {
                return;
            }
            auto& bus = buses[net_idx];
            auto [it, inserted] = bus.session_seqs.try_emplace(ev.session_id, ev.tag, ev.tag);
            if (!inserted)
            {
                it->second.second = ev.tag;
            }
        });
    }

    for (const CapturedCanFrame& f : frames)
    {
        if (!f.extended() || f.rtr() || f.fd() || f.net_idx >= net_count)
        {
            continue;
        }
        const std::uint32_t pf = (f.id >> 16) & 0xFFu;
        const std::uint32_t ps = (f.id >> 8) & 0xFFu;
        const std::uint8_t sa = static_cast<std::uint8_t>(f.id & 0xFFu);
        const std::uint8_t prio = static_cast<std::uint8_t>((f.id >> 26) & 0x7u);
        const std::uint32_t pgn = can_log::can_j1939_pgn(f.id);
        const std::uint8_t da = pf < 240u ? static_cast<std::uint8_t>(ps) : j1939::kGlobalAddress;

        if (pgn == j1939::kPgnTransportControl.value() || pgn == j1939::kPgnTransportData.value())
        {
            j1939::SniffFrame sf{};
            sf.time = f.at;
            sf.pgn = j1939::Pgn{pgn};
            sf.priority = prio;
            sf.source = sa;
            sf.destination = da;
            sf.data = std::span<const std::uint8_t>(f.data.data(), f.data_len);
            sf.tag = f.seq;
            buses[f.net_idx].sniffer->feed(sf);
            continue;
        }

        ObservedJ1939Message single;
        single.first_seq = f.seq;
        single.last_seq = f.seq;
        single.started_at_ns = to_ns(f.at);
        single.at_ns = to_ns(f.at);
        single.net_idx = f.net_idx;
        single.pgn = pgn;
        single.sa = sa;
        if (pf < 240u)
        {
            single.da = static_cast<std::uint8_t>(ps);
        }
        single.data.assign(f.data.begin(), f.data.begin() + f.data_len);
        out.push_back(std::move(single));
    }

    std::sort(out.begin(), out.end(), [](const ObservedJ1939Message& a, const ObservedJ1939Message& b) {
        if (a.at_ns != b.at_ns)
        {
            return a.at_ns < b.at_ns;
        }
        return a.first_seq < b.first_seq;
    });
    return out;
}

} // namespace

TEST_CASE(run_can_recorder_scenario_same_time_burst_preserves_fifo_order)
{
    const std::uint32_t eec1_id = make_j1939_id(3, 0xF004u, 0x00u);
    const auto p1000 = make_eec1_payload(1000);
    const auto p3469 = make_eec1_payload(3469);

    // 1. Unit check: --record-can OFF vs ON preserve exact 1000 -> 3469 order at identical timestamp.
    for (const bool with_ring : {false, true})
    {
        auto ring = with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"J1939_CAN"}) : nullptr;
        RunCanRecorder rec;
        rec.initialize_for_test({"J1939_CAN"}, CanTapOptions{.scenario = true, .ring_log = ring});
        CHECK(rec.tapped());
        CHECK_EQ(rec.has_ring_log(), with_ring);
        if (with_ring)
        {
            rec.ring_begins(/*gated=*/true);
        }
        rec.scenario_begins(/*gated=*/true);

        rec.feed_for_test(0, make_can_event(20, eec1_id, true, p1000));
        rec.feed_for_test(0, make_can_event(20, eec1_id, true, p3469));
        rec.feed_for_test(0, make_can_event(30, eec1_id, true, p1000)); // >= cutoff (stays staged)

        const auto batch = rec.take_scenario_before(SimTime{30ms});
        CHECK_EQ(batch.size(), std::size_t{2});
        CHECK_EQ(batch[0].seq, std::uint64_t{1});
        CHECK(batch[0].at == SimTime{20ms});
        CHECK_EQ(decode_eec1_rpm(batch[0]), std::uint16_t{1000});
        CHECK_EQ(batch[1].seq, std::uint64_t{2});
        CHECK(batch[1].at == SimTime{20ms});
        CHECK_EQ(decode_eec1_rpm(batch[1]), std::uint16_t{3469});

        if (with_ring)
        {
            rec.flush_ring_before(SimTime{30ms});
            rec.scenario_ends();
            rec.ring_ends();

            can_log::CanQueryRequest q;
            q.allow_unbounded = true;
            const auto res = ring->query(q);
            CHECK_EQ(res.items.size(), std::size_t{2});
            CHECK_EQ(res.items[0].seq, std::uint64_t{1});
            CHECK_EQ(res.items[0].data[3], p1000[3]);
            CHECK_EQ(res.items[0].data[4], p1000[4]);
            CHECK_EQ(res.items[1].seq, std::uint64_t{2});
            CHECK_EQ(res.items[1].data[3], p3469[3]);
            CHECK_EQ(res.items[1].data[4], p3469[4]);
        }
        else
        {
            rec.scenario_ends();
            CHECK(rec.ring_log() == nullptr);
        }
    }

    // 2. Real SIL Kit check: coordinated ECU sends 1000 rpm then 3469 rpm in the same on_step(20ms).
    {
        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrl_opts;
        ctrl_opts.registry_uri = registry.uri;
        ctrl_opts.required_participants = {"BurstEcu"};
        ctrl_opts.time_control = TimeControlOptions{.step = 10ms};
        ctrl_opts.stop_at = 50ms;
        SimulationController controller(ctrl_opts);

        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"J1939_CAN"});
        RunCanRecorder recorder;
        recorder.tap(controller.runtime(), {"J1939_CAN"},
                     CanTapOptions{.live = true, .scenario = true, .ring_log = ring});
        CHECK(recorder.tapped());
        CHECK(recorder.has_ring_log());

        controller.guard_from(SimTime{});
        controller.set_start_window([&recorder](const StartWindow&) {
            recorder.ring_begins(/*gated=*/true);
            recorder.scenario_begins(/*gated=*/true);
            recorder.live_begins();
        });

        ParticipantRuntime ecu(
            vehicle_sil::unit::coordinated_options("BurstEcu", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        auto* can = ecu.participant().CreateCanController("CAN", "J1939_CAN");
        ecu.add_communication_ready_handler([can] { can->Start(); });
        ecu.set_step_handler([can, p1000, p3469](SimTime now, SimDuration) {
            if (now == SimTime{20ms})
            {
                sk::CanFrame f1{};
                f1.canId = eec1_id;
                f1.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
                f1.dlc = 8;
                f1.dataField = SilKit::Util::Span<const std::uint8_t>(p1000.data(), p1000.size());
                can->SendFrame(f1);

                sk::CanFrame f2{};
                f2.canId = eec1_id;
                f2.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
                f2.dlc = 8;
                f2.dataField = SilKit::Util::Span<const std::uint8_t>(p3469.data(), p3469.size());
                can->SendFrame(f2);
            }
        });

        vehicle_sil::unit::start_together(controller, {&ecu}, vehicle_sil::test::scaled_timeout(30s));

        std::vector<CapturedCanFrame> observed;
        while (true)
        {
            const auto waited = controller.wait_guarded_result(vehicle_sil::test::scaled_timeout(30s));
            if (waited.status == SimulationController::GuardWaitResult::Status::Ended)
            {
                break;
            }
            CHECK(waited.time.has_value());
            const SimTime p = *waited.time;
            auto batch = recorder.take_scenario_before(p);
            observed.insert(observed.end(), batch.begin(), batch.end());
            recorder.flush_ring_before(p);
            controller.guard_from(p + SimDuration(1));
        }
        recorder.scenario_ends();
        recorder.ring_ends();
        const auto live = recorder.take_live_and_end();
        recorder.untap();

        CHECK_EQ(observed.size(), std::size_t{2});
        CHECK_EQ(observed[0].seq, std::uint64_t{1});
        CHECK(observed[0].at == SimTime{20ms});
        CHECK_EQ(decode_eec1_rpm(observed[0]), std::uint16_t{1000});
        CHECK_EQ(observed[1].seq, std::uint64_t{2});
        CHECK(observed[1].at == SimTime{20ms});
        CHECK_EQ(decode_eec1_rpm(observed[1]), std::uint16_t{3469});

        CHECK_EQ(live.frames.size(), std::size_t{2});
        CHECK_EQ(live.frames[0].seq, std::uint64_t{1});
        CHECK_EQ(live.frames[1].seq, std::uint64_t{2});

        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto ring_res = ring->query(q);
        CHECK_EQ(ring_res.items.size(), std::size_t{2});
        CHECK_EQ(ring_res.items[0].seq, std::uint64_t{1});
        CHECK_EQ(ring_res.items[1].seq, std::uint64_t{2});
    }
}

TEST_CASE(run_can_recorder_scenario_cross_bus_deterministic_order_and_cutoff_j1939_parity)
{
    const std::uint32_t tp_cm_id = make_j1939_id(7, j1939::kPgnTransportControl.value(), 0x00u, 0xFFu);
    const std::uint32_t tp_dt_id = make_j1939_id(7, j1939::kPgnTransportData.value(), 0x00u, 0xFFu);
    const std::uint32_t single_a_id = make_j1939_id(3, 0xF004u, 0x00u);
    const std::uint32_t single_b_id = make_j1939_id(6, 0xFEF1u, 0x10u);

    // 20-byte BAM transfer for PGN 0xFECA (3 DT packets: 7 + 7 + 6 bytes).
    const std::array<std::uint8_t, 8> bam_cm{0x20, 20, 0, 3, 0xFF, 0xCA, 0xFE, 0x00};
    const std::array<std::uint8_t, 8> bam_dt1{1, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16};
    const std::array<std::uint8_t, 8> bam_dt2{2, 0x17, 0x18, 0x19, 0x1A, 0x1B, 0x1C, 0x1D};
    const std::array<std::uint8_t, 8> bam_dt3{3, 0x1E, 0x1F, 0x20, 0x21, 0x22, 0x23, 0xFF};
    const std::array<std::uint8_t, 8> data_a1{0xA1, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07};
    const std::array<std::uint8_t, 8> data_a2{0xA2, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07};
    const std::array<std::uint8_t, 8> data_b{0xB1, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70};

    // 1. Unit check: deliberately out-of-order cross-bus arrivals + cutoff trim (recorded_to = 160 ms < p = 200 ms)
    //    + 180-frame post-cutoff burst exceeding the 2500-byte CanRingLog budget.
    {
        can_log::CanRingOptions ring_opts;
        ring_opts.max_bytes = 2500;
        ring_opts.chunk_target_bytes = 512;
        auto ring_with_scenario = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A", "CAN_B"},
                                                                        ring_opts);
        auto ring_direct = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A", "CAN_B"}, ring_opts);

        RunCanRecorder rec_sc;
        rec_sc.initialize_for_test({"CAN_A", "CAN_B"},
                                   CanTapOptions{.live = true, .scenario = true, .ring_log = ring_with_scenario});
        rec_sc.ring_begins(/*gated=*/true);
        rec_sc.scenario_begins(/*gated=*/true);
        rec_sc.live_begins();

        // Direct recorder (no take_scenario_before): must produce byte-identical CanRingLog seq ordering.
        RunCanRecorder rec_direct;
        rec_direct.initialize_for_test({"CAN_A", "CAN_B"}, CanTapOptions{.ring_log = ring_direct});
        rec_direct.ring_begins(/*gated=*/true);

        const auto feed_both = [&](std::uint16_t net_idx, const sk::CanFrameEvent& ev) {
            rec_sc.feed_for_test(net_idx, ev);
            rec_direct.feed_for_test(net_idx, ev);
        };

        // Feed out of timestamp order AND out of net_idx order on timestamp ties!
        feed_both(1, make_can_event(160, single_b_id, true, data_b));   // CAN_B @ 160 ms (arrives first!)
        feed_both(0, make_can_event(10, tp_cm_id, true, bam_cm));       // CAN_A @ 10 ms (BAM announce)
        feed_both(1, make_can_event(10, single_b_id, true, data_b));    // CAN_B @ 10 ms (tie with CAN_A @ 10 ms)
        feed_both(0, make_can_event(10, single_a_id, true, data_a1));   // CAN_A @ 10 ms (FIFO #2 on CAN_A)
        feed_both(0, make_can_event(10, single_a_id, true, data_a2));   // CAN_A @ 10 ms (FIFO #3 on CAN_A)
        feed_both(0, make_can_event(110, tp_dt_id, true, bam_dt2));     // CAN_A @ 110 ms (arrives before 60 ms!)
        feed_both(0, make_can_event(60, tp_dt_id, true, bam_dt1));      // CAN_A @ 60 ms
        feed_both(0, make_can_event(160, tp_dt_id, true, bam_dt3));     // CAN_A @ 160 ms (completes BAM; tie with CAN_B @ 160)
        // Post-cutoff burst in (160 ms, 200 ms): 180 frames (> 2500 B ring budget if appended!).
        for (int i = 0; i < 180; ++i)
        {
            const std::int64_t ms = 161 + (i % 39);
            feed_both(static_cast<std::uint16_t>(i & 1), make_can_event(ms, single_a_id, true, data_a1));
        }

        // Scenario drains < 200 ms before tick(200 ms).
        const auto observed_all = rec_sc.take_scenario_before(SimTime{200ms});
        CHECK_EQ(observed_all.size(), std::size_t{188});

        // Verify deterministic (at, net_idx, arbitration_key) + same-ID FIFO order for the <= 160 ms
        // prefix (8 frames): at 10 ms on CAN_A, EEC1 (prio 3, 0x0CF00400) wins CAN arbitration over
        // TP.CM (prio 7, 0x1CECFF00), while the two identical-ID EEC1 frames preserve FIFO (0xA1 -> 0xA2).
        CHECK(observed_all[0].at == SimTime{10ms} && observed_all[0].net_idx == 0 && observed_all[0].id == single_a_id &&
              observed_all[0].data[0] == 0xA1);
        CHECK(observed_all[1].at == SimTime{10ms} && observed_all[1].net_idx == 0 && observed_all[1].id == single_a_id &&
              observed_all[1].data[0] == 0xA2);
        CHECK(observed_all[2].at == SimTime{10ms} && observed_all[2].net_idx == 0 && observed_all[2].id == tp_cm_id);
        CHECK(observed_all[3].at == SimTime{10ms} && observed_all[3].net_idx == 1 && observed_all[3].id == single_b_id);
        CHECK(observed_all[4].at == SimTime{60ms} && observed_all[4].net_idx == 0 && observed_all[4].id == tp_dt_id);
        CHECK(observed_all[5].at == SimTime{110ms} && observed_all[5].net_idx == 0 && observed_all[5].id == tp_dt_id);
        CHECK(observed_all[6].at == SimTime{160ms} && observed_all[6].net_idx == 0 && observed_all[6].id == tp_dt_id);
        CHECK(observed_all[7].at == SimTime{160ms} && observed_all[7].net_idx == 1 && observed_all[7].id == single_b_id);
        for (std::size_t i = 0; i < observed_all.size(); ++i)
        {
            CHECK_EQ(observed_all[i].seq, static_cast<std::uint64_t>(i + 1));
        }

        // tick(200 ms) finishes at recorded_to = 160 ms -> effective_before = 160 ms + 1 ns.
        const SimTime effective_before = SimTime{160ms} + SimDuration(1);
        rec_sc.flush_ring_before(effective_before);
        rec_sc.scenario_ends();
        rec_sc.ring_ends();

        // C10: post-ring_ends() frames must never leak into live or ring_log.
        rec_sc.feed_for_test(0, make_can_event(210, single_a_id, true, data_a1));
        sk::CanFrameEvent untimed{};
        untimed.timestamp = std::chrono::nanoseconds{-1};
        untimed.frame.canId = single_a_id;
        rec_sc.feed_for_test(0, untimed);

        const auto live = rec_sc.take_live_and_end();

        rec_direct.flush_ring_before(effective_before);
        rec_direct.ring_ends();

        can_log::CanCutoff cutoff{.max_at_ns = to_ns(SimTime{160ms}), .strict_before_ns = to_ns(SimTime{200ms})};
        ring_with_scenario->close(cutoff);
        ring_direct->close(cutoff);

        // Zero evictions despite 180-frame post-cutoff burst!
        const auto ret = ring_with_scenario->summary().retention;
        CHECK_EQ(ret.total_frames, std::uint64_t{8});
        CHECK_EQ(ret.retained_frames, std::uint64_t{8});
        CHECK_EQ(ret.dropped_frames, std::uint64_t{0});
        CHECK_EQ(ret.untimed_dropped, std::uint64_t{0});

        // 100% exact prefix seq parity with CanRingLog::query(), live, and direct flush_ring_before().
        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto ring_q = ring_with_scenario->query(q);
        const auto direct_q = ring_direct->query(q);
        CHECK_EQ(ring_q.items.size(), std::size_t{8});
        CHECK_EQ(direct_q.items.size(), std::size_t{8});
        CHECK_EQ(live.frames.size(), std::size_t{8});
        for (std::size_t i = 0; i < 8; ++i)
        {
            CHECK_EQ(ring_q.items[i].seq, observed_all[i].seq);
            CHECK_EQ(ring_q.items[i].at_ns, to_ns(observed_all[i].at));
            CHECK_EQ(ring_q.items[i].net_idx, observed_all[i].net_idx);
            CHECK_EQ(ring_q.items[i].id, observed_all[i].id);
            CHECK_EQ(ring_q.items[i].data_len, observed_all[i].data_len);
            CHECK(std::equal(ring_q.items[i].data.begin(), ring_q.items[i].data.begin() + ring_q.items[i].data_len,
                             observed_all[i].data.begin()));

            CHECK_EQ(direct_q.items[i].seq, ring_q.items[i].seq);
            CHECK_EQ(direct_q.items[i].at_ns, ring_q.items[i].at_ns);
            CHECK_EQ(direct_q.items[i].net_idx, ring_q.items[i].net_idx);
            CHECK_EQ(direct_q.items[i].id, ring_q.items[i].id);

            CHECK_EQ(live.frames[i].seq, ring_q.items[i].seq);
            CHECK_EQ(to_ns(live.frames[i].at), ring_q.items[i].at_ns);
            CHECK_EQ(live.frames[i].net_idx, ring_q.items[i].net_idx);
            CHECK_EQ(live.frames[i].id, ring_q.items[i].id);
        }

        // 100% exact J1939 message reconstruction parity (first_seq, last_seq, started_at_ns, at_ns, payload)
        // between TransferSniffer on the <= 160 ms scenario stream and can_log::query_j1939_messages(*ring).
        const auto scenario_msgs =
            reconstruct_j1939_from_stream(2, std::span<const CapturedCanFrame>(observed_all.data(), 8));
        can_log::CanJ1939MessagesRequest jq;
        jq.allow_unbounded = true;
        const auto ring_j1939 = can_log::query_j1939_messages(*ring_with_scenario, jq);
        CHECK_EQ(scenario_msgs.size(), ring_j1939.items.size());
        CHECK_EQ(scenario_msgs.size(), std::size_t{5}); // 4 single frames + 1 20-byte BAM
        bool saw_bam = false;
        for (std::size_t i = 0; i < scenario_msgs.size(); ++i)
        {
            CHECK_EQ(scenario_msgs[i].first_seq, ring_j1939.items[i].first_seq);
            CHECK_EQ(scenario_msgs[i].last_seq, ring_j1939.items[i].last_seq);
            CHECK_EQ(scenario_msgs[i].started_at_ns, ring_j1939.items[i].started_at_ns);
            CHECK_EQ(scenario_msgs[i].at_ns, ring_j1939.items[i].at_ns);
            CHECK_EQ(scenario_msgs[i].net_idx, ring_j1939.items[i].net_idx);
            CHECK_EQ(scenario_msgs[i].pgn, ring_j1939.items[i].pgn);
            CHECK_EQ(scenario_msgs[i].sa, ring_j1939.items[i].sa);
            CHECK(scenario_msgs[i].data == ring_j1939.items[i].data);
            if (scenario_msgs[i].pgn == 0xFECAu)
            {
                saw_bam = true;
                CHECK_EQ(scenario_msgs[i].first_seq, std::uint64_t{3});
                CHECK_EQ(scenario_msgs[i].last_seq, std::uint64_t{7});
                CHECK_EQ(scenario_msgs[i].started_at_ns, to_ns(SimTime{10ms}));
                CHECK_EQ(scenario_msgs[i].at_ns, to_ns(SimTime{160ms}));
                CHECK_EQ(scenario_msgs[i].data.size(), std::size_t{20});
            }
        }
        CHECK(saw_bam);
    }

    // 2. Real SIL Kit check: 2 coordinated ECUs on CAN_A and CAN_B (ctrl=50ms > ecu=10ms) with a 20-byte
    //    BAM transfer and post-cutoff burst; compare --record-can OFF vs ON and verify CanRingLog + J1939 parity.
    {
        const auto run_two_bus_silkit = [&](bool with_ring) {
            vehicle_sil::unit::InProcessRegistry registry;
            SimulationControllerOptions ctrl_opts;
            ctrl_opts.registry_uri = registry.uri;
            ctrl_opts.required_participants = {"EcuA", "EcuB"};
            ctrl_opts.time_control = TimeControlOptions{.step = 50ms};
            ctrl_opts.stop_at = 250ms;
            SimulationController controller(ctrl_opts);

            std::shared_ptr<can_log::CanRingLog> ring;
            if (with_ring)
            {
                can_log::CanRingOptions opts;
                opts.max_bytes = 2500;
                opts.chunk_target_bytes = 512;
                ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A", "CAN_B"}, opts);
            }
            RunCanRecorder recorder;
            recorder.tap(controller.runtime(), {"CAN_A", "CAN_B"},
                         CanTapOptions{.live = with_ring, .scenario = true, .ring_log = ring});
            CHECK(recorder.tapped());
            CHECK_EQ(recorder.has_ring_log(), with_ring);

            controller.guard_from(SimTime{});
            controller.set_start_window([&recorder, with_ring](const StartWindow&) {
                if (with_ring)
                {
                    recorder.ring_begins(/*gated=*/true);
                    recorder.live_begins();
                }
                recorder.scenario_begins(/*gated=*/true);
            });

            ParticipantRuntime ecu_a(
                vehicle_sil::unit::coordinated_options("EcuA", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
            auto* can_a = ecu_a.participant().CreateCanController("CAN_A", "CAN_A");
            ecu_a.add_communication_ready_handler([can_a] { can_a->Start(); });
            ecu_a.set_step_handler([can_a, bam_cm, bam_dt1, bam_dt2, bam_dt3,
                                    data_a1](SimTime now, SimDuration) {
                const auto send = [can_a](std::uint32_t id, const std::array<std::uint8_t, 8>& bytes) {
                    sk::CanFrame f{};
                    f.canId = id;
                    f.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
                    f.dlc = 8;
                    f.dataField = SilKit::Util::Span<const std::uint8_t>(bytes.data(), bytes.size());
                    can_a->SendFrame(f);
                };
                if (now == SimTime{10ms})
                {
                    send(tp_cm_id, bam_cm);
                }
                else if (now == SimTime{60ms})
                {
                    send(tp_dt_id, bam_dt1);
                }
                else if (now == SimTime{110ms})
                {
                    send(tp_dt_id, bam_dt2);
                }
                else if (now == SimTime{160ms})
                {
                    send(tp_dt_id, bam_dt3);
                }
                else if (now >= SimTime{170ms} && now < SimTime{200ms})
                {
                    for (int k = 0; k < 60; ++k)
                    {
                        send(single_a_id, data_a1);
                    }
                }
                else if (now < SimTime{160ms})
                {
                    send(single_a_id, data_a1);
                }
            });

            ParticipantRuntime ecu_b(
                vehicle_sil::unit::coordinated_options("EcuB", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
            auto* can_b = ecu_b.participant().CreateCanController("CAN_B", "CAN_B");
            ecu_b.add_communication_ready_handler([can_b] { can_b->Start(); });
            ecu_b.set_step_handler([can_b, data_b](SimTime now, SimDuration) {
                if (now <= SimTime{160ms})
                {
                    sk::CanFrame f{};
                    f.canId = single_b_id;
                    f.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
                    f.dlc = 8;
                    f.dataField = SilKit::Util::Span<const std::uint8_t>(data_b.data(), data_b.size());
                    can_b->SendFrame(f);
                }
            });

            vehicle_sil::unit::start_together(controller, {&ecu_a, &ecu_b}, 30s);

            std::vector<CapturedCanFrame> observed_prefix;
            while (true)
            {
                const auto waited = controller.wait_guarded_result(vehicle_sil::test::scaled_timeout(30s));
                if (waited.status == SimulationController::GuardWaitResult::Status::Ended)
                {
                    break;
                }
                CHECK(waited.time.has_value());
                const SimTime p = *waited.time;
                auto batch = recorder.take_scenario_before(p);
                for (const CapturedCanFrame& f : batch)
                {
                    if (f.at <= SimTime{160ms})
                    {
                        observed_prefix.push_back(f);
                    }
                }
                if (p >= SimTime{200ms})
                {
                    // Scenario ends at p=200ms with recorded_to=160ms (< p): trim post-cutoff burst!
                    if (with_ring)
                    {
                        recorder.flush_ring_before(SimTime{160ms} + SimDuration(1));
                    }
                    recorder.scenario_ends();
                    if (with_ring)
                    {
                        recorder.ring_ends();
                    }
                    controller.stop("scenario done");
                    break;
                }
                if (with_ring)
                {
                    recorder.flush_ring_before(p);
                }
                controller.guard_from(p + SimDuration(1));
            }
            const auto finished = controller.wait_until_finished(vehicle_sil::test::scaled_timeout(30s));
            CHECK(finished.has_value());

            if (with_ring)
            {
                const auto live = recorder.take_live_and_end();
                ring->close(can_log::CanCutoff{.max_at_ns = to_ns(SimTime{160ms}), .strict_before_ns = to_ns(SimTime{200ms})});
                const auto ret = ring->summary().retention;
                CHECK_EQ(ret.dropped_frames, std::uint64_t{0});
                CHECK_EQ(ret.total_frames, static_cast<std::uint64_t>(observed_prefix.size()));
                CHECK_EQ(ret.retained_frames, static_cast<std::uint64_t>(observed_prefix.size()));
                CHECK_EQ(live.frames.size(), observed_prefix.size());

                can_log::CanQueryRequest q;
                q.allow_unbounded = true;
                const auto rq = ring->query(q);
                CHECK_EQ(rq.items.size(), observed_prefix.size());
                for (std::size_t i = 0; i < observed_prefix.size(); ++i)
                {
                    CHECK_EQ(rq.items[i].seq, observed_prefix[i].seq);
                    CHECK_EQ(rq.items[i].at_ns, to_ns(observed_prefix[i].at));
                    CHECK_EQ(rq.items[i].net_idx, observed_prefix[i].net_idx);
                    CHECK_EQ(rq.items[i].id, observed_prefix[i].id);
                    CHECK_EQ(live.frames[i].seq, observed_prefix[i].seq);
                }

                const auto sc_msgs = reconstruct_j1939_from_stream(2, observed_prefix);
                can_log::CanJ1939MessagesRequest jq;
                jq.allow_unbounded = true;
                const auto rj = can_log::query_j1939_messages(*ring, jq);
                CHECK_EQ(sc_msgs.size(), rj.items.size());
                bool found_bam = false;
                for (std::size_t i = 0; i < sc_msgs.size(); ++i)
                {
                    CHECK_EQ(sc_msgs[i].first_seq, rj.items[i].first_seq);
                    CHECK_EQ(sc_msgs[i].last_seq, rj.items[i].last_seq);
                    CHECK_EQ(sc_msgs[i].started_at_ns, rj.items[i].started_at_ns);
                    CHECK_EQ(sc_msgs[i].at_ns, rj.items[i].at_ns);
                    CHECK_EQ(sc_msgs[i].pgn, rj.items[i].pgn);
                    CHECK(sc_msgs[i].data == rj.items[i].data);
                    if (sc_msgs[i].pgn == 0xFECAu)
                    {
                        found_bam = true;
                        CHECK_EQ(sc_msgs[i].data.size(), std::size_t{20});
                        CHECK_EQ(sc_msgs[i].started_at_ns, to_ns(SimTime{10ms}));
                        CHECK_EQ(sc_msgs[i].at_ns, to_ns(SimTime{160ms}));
                    }
                }
                CHECK(found_bam);
            }
            recorder.untap();
            return observed_prefix;
        };

        const auto frames_off = run_two_bus_silkit(/*with_ring=*/false);
        const auto frames_on = run_two_bus_silkit(/*with_ring=*/true);
        CHECK(!frames_off.empty());
        CHECK_EQ(frames_off.size(), frames_on.size());
        for (std::size_t i = 0; i < frames_off.size(); ++i)
        {
            CHECK_EQ(frames_off[i].seq, frames_on[i].seq);
            CHECK(frames_off[i].at == frames_on[i].at);
            CHECK_EQ(frames_off[i].net_idx, frames_on[i].net_idx);
            CHECK_EQ(frames_off[i].id, frames_on[i].id);
            CHECK_EQ(frames_off[i].data_len, frames_on[i].data_len);
            CHECK(std::equal(frames_off[i].data.begin(), frames_off[i].data.begin() + frames_off[i].data_len,
                             frames_on[i].data.begin()));
        }
    }
}

TEST_CASE(run_can_recorder_scenario_off_zero_ring_allocation_and_scenario_from_filter)
{
    const std::array<std::uint8_t, 4> payload{1, 2, 3, 4};

    // 1. scenario=true alone (live=false, ring_log=nullptr): taps with zero CanRingLog allocation.
    {
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN0"}, CanTapOptions{.scenario = true});
        CHECK(rec.tapped());
        CHECK(!rec.has_ring_log());
        CHECK(rec.ring_log() == nullptr);
        CHECK(!rec.recording());
        CHECK(!rec.live_recording());
        CHECK(!rec.ring_recording());
        CHECK(!rec.scenario_recording());

        // Dynamic scenario #1 with origin = 60 ms: pre-origin frames (< 60 ms) filtered BEFORE seq++!
        rec.scenario_begins(/*gated=*/true, /*from=*/SimTime{60ms});
        CHECK(rec.recording());
        CHECK(rec.scenario_recording());

        rec.feed_for_test(0, make_can_event(40, 0x100u, false, payload));
        rec.feed_for_test(0, make_can_event(50, 0x101u, false, payload));
        rec.feed_for_test(0, make_can_event(60, 0x102u, false, payload));
        rec.feed_for_test(0, make_can_event(70, 0x103u, false, payload));
        rec.feed_for_test(0, make_can_event(80, 0x104u, false, payload));
        rec.feed_for_test(0, make_can_event(90, 0x105u, false, payload));
        rec.feed_for_test(0, make_can_event(100, 0x106u, false, payload)); // >= cutoff

        const auto run1 = rec.take_scenario_before(SimTime{100ms});
        CHECK_EQ(run1.size(), std::size_t{4});
        for (std::size_t i = 0; i < 4; ++i)
        {
            CHECK_EQ(run1[i].seq, static_cast<std::uint64_t>(i + 1));
            CHECK(run1[i].at == SimTime{std::chrono::milliseconds(60 + static_cast<int>(i) * 10)});
            CHECK_EQ(run1[i].id, static_cast<std::uint32_t>(0x102u + i));
        }

        rec.scenario_ends();
        CHECK(!rec.scenario_recording());
        CHECK(!rec.recording());
        CHECK(rec.take_scenario_before(SimTime{200ms}).empty());

        // Dynamic scenario #2 restarts cleanly at seq = 1.
        rec.scenario_begins(/*gated=*/true, /*from=*/SimTime{120ms});
        rec.feed_for_test(0, make_can_event(110, 0x200u, false, payload));
        rec.feed_for_test(0, make_can_event(120, 0x201u, false, payload));
        rec.feed_for_test(0, make_can_event(130, 0x202u, false, payload));
        const auto run2 = rec.take_scenario_before(SimTime{140ms});
        CHECK_EQ(run2.size(), std::size_t{2});
        CHECK_EQ(run2[0].seq, std::uint64_t{1});
        CHECK_EQ(run2[0].id, 0x201u);
        CHECK_EQ(run2[1].seq, std::uint64_t{2});
        CHECK_EQ(run2[1].id, 0x202u);
        rec.scenario_ends();
    }

    // 2. --record-can OFF with live=true + scenario=true: live stream is not starved during gated scenario.
    {
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN0"}, CanTapOptions{.live = true, .scenario = true});
        CHECK(!rec.has_ring_log());
        rec.live_begins();
        rec.scenario_begins(/*gated=*/true, /*from=*/SimTime{20ms});
        rec.feed_for_test(0, make_can_event(10, 0x10u, false, payload));
        rec.feed_for_test(0, make_can_event(20, 0x20u, false, payload));

        const auto sc = rec.take_scenario_before(SimTime{30ms});
        CHECK_EQ(sc.size(), std::size_t{1});
        CHECK_EQ(sc[0].seq, std::uint64_t{1});
        CHECK_EQ(sc[0].id, 0x20u);

        const auto live = rec.take_live();
        CHECK_EQ(live.frames.size(), std::size_t{2});
        CHECK_EQ(live.frames[0].id, 0x10u);
        CHECK_EQ(live.frames[1].id, 0x20u);
        rec.scenario_ends();
        rec.live_ends();
    }
}

TEST_CASE(run_can_recorder_scenario_after_scenario_pause_handover_contiguous_seq)
{
    const std::array<std::uint8_t, 4> payload{0xCA, 0xFE, 0xBA, 0xBE};

    // Test both teardown/handover call orders:
    //   false -> release_ring_gating(true) then scenario_ends()
    //   true  -> scenario_ends() then release_ring_gating(true)
    for (const bool end_scenario_first : {false, true})
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN0", "CAN1"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN0", "CAN1"}, CanTapOptions{.live = true, .scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/true);
        rec.scenario_begins(/*gated=*/true);
        rec.live_begins();

        // Feed frames 0..90 ms (< p = 100 ms) plus staged post-p frames at 100 ms & 110 ms (out of bus order at 100ms).
        for (int ms = 0; ms <= 90; ms += 10)
        {
            rec.feed_for_test(0, make_can_event(ms, static_cast<std::uint32_t>(0x100 + ms), false, payload));
        }
        rec.feed_for_test(1, make_can_event(100, 0x201u, false, payload));
        rec.feed_for_test(0, make_can_event(100, 0x200u, false, payload));
        rec.feed_for_test(0, make_can_event(110, 0x210u, false, payload));

        // Scenario drains < 100 ms (seq 1..10 moved to pending_commit); 100..110 ms remain in ring_staged.
        const auto observed = rec.take_scenario_before(SimTime{100ms});
        CHECK_EQ(observed.size(), std::size_t{10});
        CHECK_EQ(observed.front().seq, std::uint64_t{1});
        CHECK_EQ(observed.back().seq, std::uint64_t{10});

        // Scenario finishes at recorded_to = 70 ms < p = 100 ms: flush only <= 70 ms (seq 1..8) for frozen preview.
        rec.flush_ring_before(SimTime{70ms} + SimDuration(1));
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{8});

        // Handover to interactive pause: remaining pending_commit (80, 90 ms -> seq 9, 10) must flush
        // BEFORE sorted ring_staged (100 ms CAN0 -> seq 11, 100 ms CAN1 -> seq 12, 110 ms -> seq 13).
        if (end_scenario_first)
        {
            rec.scenario_ends();
            rec.release_ring_gating(/*flush_staged=*/true);
        }
        else
        {
            rec.release_ring_gating(/*flush_staged=*/true);
            rec.scenario_ends();
        }
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{13});

        // Post-handover direct appends resume seamlessly at seq 14, 15.
        rec.feed_for_test(0, make_can_event(120, 0x300u, false, payload));
        rec.feed_for_test(0, make_can_event(130, 0x310u, false, payload));
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{15});

        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto rq = ring->query(q);
        const auto live = rec.take_live();
        CHECK_EQ(rq.items.size(), std::size_t{15});
        CHECK_EQ(live.frames.size(), std::size_t{15});
        for (std::size_t i = 0; i < 15; ++i)
        {
            CHECK_EQ(rq.items[i].seq, static_cast<std::uint64_t>(i + 1));
            CHECK_EQ(live.frames[i].seq, static_cast<std::uint64_t>(i + 1));
            CHECK_EQ(to_ns(live.frames[i].at), rq.items[i].at_ns);
            CHECK_EQ(live.frames[i].id, rq.items[i].id);
        }
        // Verify deterministic bus ordering at t == 100 ms (seq 11 = CAN0 0x200, seq 12 = CAN1 0x201).
        CHECK_EQ(rq.items[10].at_ns, to_ns(SimTime{100ms}));
        CHECK_EQ(rq.items[10].net_idx, std::uint16_t{0});
        CHECK_EQ(rq.items[10].id, 0x200u);
        CHECK_EQ(rq.items[11].at_ns, to_ns(SimTime{100ms}));
        CHECK_EQ(rq.items[11].net_idx, std::uint16_t{1});
        CHECK_EQ(rq.items[11].id, 0x201u);

        rec.ring_ends();
        rec.live_ends();
    }
}

TEST_CASE(run_can_recorder_scenario_ungated_dynamic_canonical_seq_parity)
{
    const std::array<std::uint8_t, 4> payload{0xDE, 0xAD, 0xBE, 0xEF};

    auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN0", "CAN1"});
    RunCanRecorder rec;
    rec.initialize_for_test({"CAN0", "CAN1"}, CanTapOptions{.live = true, .scenario = true, .ring_log = ring});
    rec.ring_begins(/*gated=*/false);
    rec.live_begins();

    // Pre-scenario traffic in serve mode: canonical seq 1..6.
    for (int ms = 0; ms <= 50; ms += 10)
    {
        rec.feed_for_test(0, make_can_event(ms, static_cast<std::uint32_t>(0x10 + ms), false, payload));
    }
    CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{6});

    // Dynamic scenario starts at origin = 60 ms (ungated).
    rec.scenario_begins(/*gated=*/false, /*from=*/SimTime{60ms});
    CHECK(rec.scenario_recording());

    // Pre-origin frame at 55 ms enters CanRingLog as seq 7, but must be excluded from scenario view.
    rec.feed_for_test(0, make_can_event(55, 0x55u, false, payload));
    // Out-of-order cross-bus arrivals in [60, 100) ms:
    rec.feed_for_test(1, make_can_event(80, 0x80u, false, payload)); // canonical seq 8
    rec.feed_for_test(0, make_can_event(60, 0x60u, false, payload)); // canonical seq 9
    rec.feed_for_test(0, make_can_event(80, 0x81u, false, payload)); // canonical seq 10 (net_idx 0 < net_idx 1 at 80 ms)
    rec.feed_for_test(0, make_can_event(90, 0x90u, false, payload)); // canonical seq 11
    rec.feed_for_test(0, make_can_event(100, 0xA0u, false, payload)); // canonical seq 12 (>= cutoff)

    const auto batch = rec.take_scenario_before(SimTime{100ms});
    CHECK_EQ(batch.size(), std::size_t{4});
    // Stable-sorted by (at, net_idx, arbitration_key, seq) with canonical CanRingLog seq preserved verbatim:
    CHECK(batch[0].at == SimTime{60ms} && batch[0].seq == 9 && batch[0].id == 0x60u);
    CHECK(batch[1].at == SimTime{80ms} && batch[1].seq == 10 && batch[1].id == 0x81u);
    CHECK(batch[2].at == SimTime{80ms} && batch[2].seq == 8 && batch[2].id == 0x80u);
    CHECK(batch[3].at == SimTime{90ms} && batch[3].seq == 11 && batch[3].id == 0x90u);

    // scenario_ends() must leave ungated CanRingLog active for subsequent serve traffic!
    rec.scenario_ends();
    CHECK(!rec.scenario_recording());
    CHECK(rec.ring_recording());

    rec.feed_for_test(0, make_can_event(110, 0xB0u, false, payload)); // canonical seq 13
    rec.feed_for_test(0, make_can_event(120, 0xC0u, false, payload)); // canonical seq 14
    CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{14});

    // Second dynamic scenario in the same ungated serve session observes canonical seq 15..16.
    rec.scenario_begins(/*gated=*/false, /*from=*/SimTime{130ms});
    rec.feed_for_test(0, make_can_event(130, 0xD0u, false, payload)); // canonical seq 15
    rec.feed_for_test(0, make_can_event(140, 0xE0u, false, payload)); // canonical seq 16
    const auto batch2 = rec.take_scenario_before(SimTime{150ms});
    CHECK_EQ(batch2.size(), std::size_t{2});
    CHECK_EQ(batch2[0].seq, std::uint64_t{15});
    CHECK_EQ(batch2[1].seq, std::uint64_t{16});
    rec.scenario_ends();

    can_log::CanQueryRequest q;
    q.allow_unbounded = true;
    const auto rq = ring->query(q);
    CHECK_EQ(rq.items.size(), std::size_t{16});
    // Cross-check every observed frame in batch & batch2 against CanRingLog by canonical seq.
    for (const CapturedCanFrame& f : batch)
    {
        const auto& rec_row = rq.items[static_cast<std::size_t>(f.seq - 1)];
        CHECK_EQ(rec_row.seq, f.seq);
        CHECK_EQ(rec_row.at_ns, to_ns(f.at));
        CHECK_EQ(rec_row.net_idx, f.net_idx);
        CHECK_EQ(rec_row.id, f.id);
    }
    for (const CapturedCanFrame& f : batch2)
    {
        const auto& rec_row = rq.items[static_cast<std::size_t>(f.seq - 1)];
        CHECK_EQ(rec_row.seq, f.seq);
        CHECK_EQ(rec_row.at_ns, to_ns(f.at));
        CHECK_EQ(rec_row.id, f.id);
    }

    rec.ring_ends();
    const auto live = rec.take_live_and_end();
    CHECK_EQ(live.frames.size(), std::size_t{16});
    CHECK_EQ(live.frames.front().seq, std::uint64_t{1});
    CHECK_EQ(live.frames.back().seq, std::uint64_t{16});
}

TEST_CASE(run_scenario_can_bridge_selective_sniffer_and_non_completed_suppression)
{
    // Build a Scenario referencing J1939 on CAN_J1939 and Raw on CAN_RAW, leaving CAN_UNUSED untouched.
    scenario::Scenario sc;
    {
        scenario::ScenarioStep s1;
        s1.kind = scenario::StepKind::ExpectCan;
        s1.at_ms = 0;
        s1.within_ms = 200;
        scenario::ScenarioCanExpect ce1;
        ce1.network = "CAN_J1939";
        ce1.kind = can_codec::MatchKind::J1939;
        ce1.match = scenario::CanMatchMode::First;
        ce1.pgn = 0xFF20u;
        ce1.sa = 0x10u;
        s1.can_expect = ce1;
        sc.steps.push_back(std::move(s1));

        scenario::ScenarioStep s2;
        s2.kind = scenario::StepKind::ExpectCan;
        s2.after_ms = 0;
        s2.within_ms = 200;
        scenario::ScenarioCanExpect ce2;
        ce2.network = "CAN_RAW";
        ce2.kind = can_codec::MatchKind::Raw;
        ce2.match = scenario::CanMatchMode::First;
        ce2.can_id = 0x123u;
        ce2.extended = false;
        s2.can_expect = ce2;
        sc.steps.push_back(std::move(s2));
    }

    const std::vector<std::string> nets{"CAN_J1939", "CAN_RAW", "CAN_UNUSED"};
    RunScenarioCanBridge bridge_off(sc, nets, /*has_ring_log=*/false);
    CHECK(bridge_off.active());
    CHECK(bridge_off.has_j1939_sniffer("CAN_J1939"));
    CHECK(!bridge_off.has_j1939_sniffer("CAN_RAW"));
    CHECK(!bridge_off.has_j1939_sniffer("CAN_UNUSED"));

    // Verify zero tap when all TapOptions are false.
    {
        RunCanRecorder untapped;
        untapped.initialize_for_test(nets, CanTapOptions{});
        CHECK(!untapped.tapped());
        CHECK(!untapped.has_ring_log());
    }

    // Feed an aborted RTS/CTS, a timed-out BAM, and a refused PGN (0xEA00 Request via TP) on CAN_J1939:
    // none may complete or satisfy the expect_can step; only a real Completed BAM satisfies it.
    struct NullPort final : scenario::ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 0; }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
        std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
    } port;

    for (const bool with_ring : {false, true})
    {
        RunScenarioCanBridge bridge(sc, nets, /*has_ring_log=*/with_ring);
        scenario::ScenarioEngine engine(sc, 10ms, port);
        engine.begin({});

        const auto make_captured = [](std::int64_t at_ms, std::uint64_t seq, std::uint16_t net_idx, std::uint32_t id,
                                      bool ext, std::span<const std::uint8_t> data) {
            CapturedCanFrame f{};
            f.at = SimTime{std::chrono::milliseconds(at_ms)};
            f.seq = seq;
            f.net_idx = net_idx;
            f.id = id;
            f.flags = ext ? CapturedCanFrame::kFlagExtended : 0u;
            f.dlc = static_cast<std::uint8_t>(data.size());
            f.data_len = static_cast<std::uint8_t>(data.size());
            std::copy_n(data.begin(), data.size(), f.data.begin());
            return f;
        };

        const std::uint32_t rts_id = make_j1939_id(7, 0xEC00u, 0x10u, 0x20u);
        const std::uint32_t dt_id = make_j1939_id(7, 0xEB00u, 0x10u, 0x20u);
        const std::uint32_t bam_cm_id = make_j1939_id(7, 0xEC00u, 0x10u, 0xFFu);
        const std::uint32_t bam_dt_id = make_j1939_id(7, 0xEB00u, 0x10u, 0xFFu);

        const std::array<std::uint8_t, 8> rts_20{0x10, 20, 0, 3, 3, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
        const std::array<std::uint8_t, 8> abort_cm{0xFF, 1, 0xFF, 0xFF, 0xFF, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> bam_20{0x20, 20, 0, 3, 0xFF, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
        const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};
        const std::array<std::uint8_t, 8> raw_bytes{0x55, 0, 0, 0, 0, 0, 0, 0};

        // Tick 10..30: aborted RTS/CTS for PGN 0xFF20 must NOT satisfy step 1.
        std::vector<CapturedCanFrame> batch1{
            make_captured(10, 1, 0, rts_id, true, rts_20),
            make_captured(10, 2, 0, dt_id, true, dt1),
            make_captured(20, 3, 0, rts_id, true, abort_cm),
        };
        bridge.feed(batch1, engine);
        bridge.advance(SimTime{30ms}, engine);
        CHECK(!engine.tick(SimTime{30ms}));
        CHECK(engine.run().steps[0].status == scenario::StepStatus::Running);

        // Tick 40..70: completed BAM for PGN 0xFF20 (seq 4..7) passes step 1 at 60 ms!
        std::vector<CapturedCanFrame> batch2{
            make_captured(40, 4, 0, bam_cm_id, true, bam_20),
            make_captured(40, 5, 0, bam_dt_id, true, dt1),
            make_captured(50, 6, 0, bam_dt_id, true, dt2),
            make_captured(60, 7, 0, bam_dt_id, true, dt3),
        };
        bridge.feed(batch2, engine);
        bridge.advance(SimTime{70ms}, engine);
        CHECK(!engine.tick(SimTime{70ms}));
        CHECK(engine.run().steps[0].status == scenario::StepStatus::Passed);
        CHECK(engine.run().steps[0].at == SimTime{60ms});
        CHECK(engine.run().steps[0].can_evidence.has_value());
        CHECK(!engine.run().steps[0].can_evidence->da.has_value()); // PDU2 BAM must omit da
        if (with_ring)
        {
            CHECK(engine.run().steps[0].can_evidence->seq == std::optional<std::uint64_t>{4});
            CHECK(engine.run().steps[0].can_evidence->last_seq == std::optional<std::uint64_t>{7});
        }
        else
        {
            CHECK(!engine.run().steps[0].can_evidence->seq.has_value());
            CHECK(!engine.run().steps[0].can_evidence->last_seq.has_value());
        }

        // Tick 90: Raw CAN frame on CAN_RAW (net_idx=1, seq=8) at 80 ms passes step 2!
        std::vector<CapturedCanFrame> batch3{
            make_captured(80, 8, 1, 0x123u, false, raw_bytes),
        };
        bridge.feed(batch3, engine);
        bridge.advance(SimTime{90ms}, engine);
        CHECK(engine.tick(SimTime{90ms}));
        CHECK(engine.run().status == scenario::ScenarioStatus::Passed);
        CHECK(engine.run().steps[1].status == scenario::StepStatus::Passed);
        CHECK(engine.run().steps[1].at == SimTime{80ms});
        CHECK(!engine.run().steps[1].can_evidence->last_seq.has_value()); // Raw CAN omits redundant last_seq
        if (with_ring)
        {
            CHECK(engine.run().steps[1].can_evidence->seq == std::optional<std::uint64_t>{8});
        }
        else
        {
            CHECK(!engine.run().steps[1].can_evidence->seq.has_value());
        }
    }
}

TEST_CASE(run_can_recorder_arbitration_order_and_flush_safety)
{
    const std::uint32_t id_sa10 = make_j1939_id(6, 0xEF00u, 0x10u, 0x20u); // 0x18EF2010
    const std::uint32_t id_sa11 = make_j1939_id(6, 0xEF00u, 0x11u, 0x20u); // 0x18EF2011
    const auto p1000 = make_eec1_payload(1000);
    const auto p3469 = make_eec1_payload(3469);
    const std::array<std::uint8_t, 8> p_std{0x11, 0, 0, 0, 0, 0, 0, 0};
    const std::array<std::uint8_t, 8> p_ext{0x22, 0, 0, 0, 0, 0, 0, 0};

    // 1. Same-at_ns frames from different CAN IDs always order by CAN arbitration_key regardless of
    //    socket arrival order, while identical CAN IDs preserve FIFO order (gated ON/OFF & ungated).
    for (const bool reverse_arrival : {false, true})
    {
        for (const bool with_ring : {false, true})
        {
            auto ring =
                with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"}) : nullptr;
            RunCanRecorder rec;
            rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
            if (with_ring)
            {
                rec.ring_begins(/*gated=*/true);
            }
            rec.scenario_begins(/*gated=*/true);

            // Standard 11-bit ID 0x100 wins arbitration over Extended 29-bit ID with same 11-bit base (0x100 << 18).
            if (!reverse_arrival)
            {
                rec.feed_for_test(0, make_can_event(50, 0x100u, false, p_std));
                rec.feed_for_test(0, make_can_event(50, 0x100u << 18, true, p_ext));
                rec.feed_for_test(0, make_can_event(50, id_sa10, true, p1000));
                rec.feed_for_test(0, make_can_event(50, id_sa10, true, p3469));
                rec.feed_for_test(0, make_can_event(50, id_sa11, true, p3469));
            }
            else
            {
                rec.feed_for_test(0, make_can_event(50, id_sa11, true, p3469));
                rec.feed_for_test(0, make_can_event(50, id_sa10, true, p1000));
                rec.feed_for_test(0, make_can_event(50, id_sa10, true, p3469));
                rec.feed_for_test(0, make_can_event(50, 0x100u << 18, true, p_ext));
                rec.feed_for_test(0, make_can_event(50, 0x100u, false, p_std));
            }

            const auto batch = rec.take_scenario_before(SimTime{60ms});
            CHECK_EQ(batch.size(), std::size_t{5});
            CHECK(!batch[0].extended() && batch[0].id == 0x100u);
            CHECK(batch[1].extended() && batch[1].id == (0x100u << 18));
            CHECK(batch[2].extended() && batch[2].id == id_sa10 && decode_eec1_rpm(batch[2]) == 1000u);
            CHECK(batch[3].extended() && batch[3].id == id_sa10 && decode_eec1_rpm(batch[3]) == 3469u);
            CHECK(batch[4].extended() && batch[4].id == id_sa11 && decode_eec1_rpm(batch[4]) == 3469u);

            if (with_ring)
            {
                rec.flush_ring_before(SimTime{60ms});
                rec.scenario_ends();
                rec.ring_ends();
                can_log::CanQueryRequest q;
                q.allow_unbounded = true;
                const auto rq = ring->query(q);
                CHECK_EQ(rq.items.size(), std::size_t{5});
                for (std::size_t i = 0; i < 5; ++i)
                {
                    CHECK_EQ(rq.items[i].seq, batch[i].seq);
                    CHECK_EQ(rq.items[i].id, batch[i].id);
                    CHECK_EQ(rq.items[i].extended(), batch[i].extended());
                }
            }
            else
            {
                rec.scenario_ends();
            }
        }
    }

    // 2. Ungated dynamic path also orders same-at_ns different CAN IDs by arbitration_key.
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/false);
        rec.scenario_begins(/*gated=*/false, /*from=*/SimTime{50ms});

        rec.feed_for_test(0, make_can_event(50, id_sa11, true, p3469)); // seq 1
        rec.feed_for_test(0, make_can_event(50, id_sa10, true, p1000)); // seq 2
        rec.feed_for_test(0, make_can_event(50, id_sa10, true, p3469)); // seq 3

        const auto batch = rec.take_scenario_before(SimTime{60ms});
        CHECK_EQ(batch.size(), std::size_t{3});
        CHECK(batch[0].id == id_sa10 && batch[0].seq == 2 && decode_eec1_rpm(batch[0]) == 1000u);
        CHECK(batch[1].id == id_sa10 && batch[1].seq == 3 && decode_eec1_rpm(batch[1]) == 3469u);
        CHECK(batch[2].id == id_sa11 && batch[2].seq == 1 && decode_eec1_rpm(batch[2]) == 3469u);
        rec.scenario_ends();
        rec.ring_ends();
    }

    // 3. flush_ring_before() safety: must NOT commit `< before` ring_staged frames ahead of
    //    retained `>= before` pending_commit entries (preserves strictly monotonic seq).
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/true);
        rec.scenario_begins(/*gated=*/true);

        rec.feed_for_test(0, make_can_event(10, 0x101u, false, p_std));
        rec.feed_for_test(0, make_can_event(80, 0x102u, false, p_std));
        rec.feed_for_test(0, make_can_event(90, 0x103u, false, p_std));
        const auto taken = rec.take_scenario_before(SimTime{100ms});
        CHECK_EQ(taken.size(), std::size_t{3}); // pending_commit holds seq 1 (10ms), 2 (80ms), 3 (90ms)

        // Direct out-of-order frame lands in ring_staged with at = 50ms < 70ms cutoff.
        rec.feed_for_test(0, make_can_event(50, 0x104u, false, p_std));

        // Partial flush `< 70ms`: commits seq 1 (10ms) and retains seq 2 & 3; must defer 50ms.
        rec.flush_ring_before(SimTime{70ms});
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{1});

        // Releasing gating commits seq 2 (80ms), seq 3 (90ms), then seq 4 (50ms) with no assert.
        rec.scenario_ends();
        rec.release_ring_gating(/*flush_staged=*/true);
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{4});

        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto rq = ring->query(q);
        CHECK_EQ(rq.items.size(), std::size_t{4});
        for (std::size_t i = 0; i < 4; ++i)
        {
            CHECK_EQ(rq.items[i].seq, static_cast<std::uint64_t>(i + 1));
        }
        CHECK_EQ(rq.items[0].id, 0x101u);
        CHECK_EQ(rq.items[1].id, 0x102u);
        CHECK_EQ(rq.items[2].id, 0x103u);
        CHECK_EQ(rq.items[3].id, 0x104u);
        rec.ring_ends();
    }
}

TEST_CASE(run_can_recorder_tp_history_seeds_dynamic_bridge_across_origin)
{
    scenario::Scenario sc;
    {
        scenario::ScenarioStep s1;
        s1.kind = scenario::StepKind::ExpectCan;
        s1.at_ms = 0;
        s1.within_ms = 100;
        scenario::ScenarioCanExpect ce;
        ce.network = "CAN_MAIN";
        ce.kind = can_codec::MatchKind::J1939;
        ce.match = scenario::CanMatchMode::First;
        ce.pgn = 0xFF20u;
        ce.sa = 0x10u;
        s1.can_expect = ce;
        sc.steps.push_back(std::move(s1));
    }

    struct NullPort final : scenario::ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 0; }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
        std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
    } port;

    const std::uint32_t bam_cm_id = make_j1939_id(7, 0xEC00u, 0x10u, 0xFFu);
    const std::uint32_t bam_dt_id = make_j1939_id(7, 0xEB00u, 0x10u, 0xFFu);
    const std::array<std::uint8_t, 8> bam_20{0x20, 20, 0, 3, 0xFF, 0x20, 0xFF, 0x00};
    const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
    const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
    const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};

    for (const bool with_ring : {false, true})
    {
        auto ring = with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"}) : nullptr;
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
        if (with_ring)
        {
            rec.ring_begins(/*gated=*/false);
        }
        rec.tp_history_begins();

        // Transfer #1 completes BEFORE origin (10..20 ms): must NOT trigger dynamic scenario at origin = 60 ms.
        rec.feed_for_test(0, make_can_event(10, bam_cm_id, true, bam_20)); // seq 1
        rec.feed_for_test(0, make_can_event(10, bam_dt_id, true, dt1));    // seq 2
        rec.feed_for_test(0, make_can_event(15, bam_dt_id, true, dt2));    // seq 3
        rec.feed_for_test(0, make_can_event(20, bam_dt_id, true, dt3));    // seq 4

        // Transfer #2 starts BEFORE origin (30, 40 ms) and completes AFTER origin (60, 70 ms).
        rec.feed_for_test(0, make_can_event(30, bam_cm_id, true, bam_20)); // seq 5
        rec.feed_for_test(0, make_can_event(40, bam_dt_id, true, dt1));    // seq 6

        // Dynamic scenario starts at p = 50 ms, origin = 60 ms.
        const SimTime origin{60ms};
        rec.scenario_begins(/*gated=*/!rec.ring_recording(), /*from=*/origin);
        RunScenarioCanBridge bridge(sc, rec.can_networks(), rec.has_ring_log());
        scenario::ScenarioEngine engine(sc, 10ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                        origin);
        engine.begin_at(SimTime{50ms}, {}, {});

        // Seed pre-origin TP session state (< 60 ms), then feed post-origin frames (60, 70 ms).
        // Transfer #1 (completed at 20 ms) was already retired; only Transfer #2 is active!
        CHECK_EQ(rec.active_tp_sessions(0), std::size_t{1});
        const auto tp_seed = rec.snapshot_tp_before(origin);
        CHECK_EQ(tp_seed.size(), std::size_t{1});
        CHECK_EQ(tp_seed[0].sniffer.sessions.size(), std::size_t{1});
        bridge.seed_tp_state(tp_seed, origin);
        CHECK(!engine.tick(origin));
        // Pre-origin completed Transfer #1 must NOT have passed or failed the step.
        CHECK(engine.run().steps[0].status == scenario::StepStatus::NotRun);

        rec.feed_for_test(0, make_can_event(60, bam_dt_id, true, dt2)); // seq 7
        rec.feed_for_test(0, make_can_event(70, bam_dt_id, true, dt3)); // seq 8
        const auto post_origin = rec.take_scenario_before(SimTime{80ms});
        CHECK_EQ(post_origin.size(), std::size_t{2});
        bridge.feed(post_origin, engine);
        bridge.advance(SimTime{80ms}, engine);

        CHECK(engine.tick(SimTime{80ms}));
        CHECK(engine.run().status == scenario::ScenarioStatus::Passed);
        const auto& step = engine.run().steps[0];
        CHECK(step.at == SimTime{70ms});
        CHECK(step.can_evidence.has_value());
        CHECK(step.can_evidence->started_at == SimTime{30ms});
        CHECK(step.can_evidence->at == SimTime{70ms});
        CHECK(step.can_evidence->observable_at == SimTime{70ms});
        CHECK(!step.can_evidence->da.has_value());
        if (with_ring)
        {
            CHECK(step.can_evidence->seq == std::optional<std::uint64_t>{5});
            CHECK(step.can_evidence->last_seq == std::optional<std::uint64_t>{8});
        }
        else
        {
            CHECK(!step.can_evidence->seq.has_value());
            CHECK(!step.can_evidence->last_seq.has_value());
        }
        rec.scenario_ends();
        rec.tp_history_ends();
        if (with_ring)
        {
            rec.ring_ends();
        }
    }
}

TEST_CASE(run_can_recorder_dynamic_seq_parity_and_mid_run_gating)
{
    scenario::Scenario sc_tp;
    {
        scenario::ScenarioStep s1;
        s1.kind = scenario::StepKind::ExpectCan;
        s1.at_ms = 0;
        s1.within_ms = 100;
        scenario::ScenarioCanExpect ce;
        ce.network = "CAN_MAIN";
        ce.kind = can_codec::MatchKind::J1939;
        ce.match = scenario::CanMatchMode::First;
        ce.pgn = 0xFF20u;
        ce.sa = 0x10u;
        s1.can_expect = ce;
        sc_tp.steps.push_back(std::move(s1));
    }

    struct NullPort final : scenario::ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 0; }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
        std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
    } port;

    // 1. Ungated dynamic scenario with out-of-order EOMA (seq=5) arriving before DT#3 (seq=6) at 70 ms:
    //    RunScenarioCanBridge::on_frame_event must keep max(last_seq)=6, matching CanRingLog::query_j1939_messages().
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/false);
        rec.tp_history_begins();

        const std::uint32_t cm_tx_id = make_j1939_id(7, 0xEC00u, 0x10u, 0x20u); // Sender -> Receiver
        const std::uint32_t cm_rx_id = make_j1939_id(7, 0xEC00u, 0x20u, 0x10u); // Receiver -> Sender
        const std::uint32_t dt_tx_id = make_j1939_id(7, 0xEB00u, 0x10u, 0x20u); // Sender -> Receiver
        const std::array<std::uint8_t, 8> rts{0x10, 20, 0, 3, 3, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> cts{0x11, 3, 1, 0xFF, 0xFF, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
        const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
        const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};
        const std::array<std::uint8_t, 8> eoma{0x13, 20, 0, 3, 0xFF, 0x20, 0xFF, 0x00};

        rec.feed_for_test(0, make_can_event(20, cm_tx_id, true, rts)); // seq 1
        rec.feed_for_test(0, make_can_event(30, cm_rx_id, true, cts)); // seq 2
        rec.feed_for_test(0, make_can_event(40, dt_tx_id, true, dt1)); // seq 3
        rec.feed_for_test(0, make_can_event(50, dt_tx_id, true, dt2)); // seq 4

        const SimTime origin{60ms};
        rec.scenario_begins(/*gated=*/false, /*from=*/origin);
        RunScenarioCanBridge bridge(sc_tp, rec.can_networks(), rec.has_ring_log());
        scenario::ScenarioEngine engine(sc_tp, 10ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                        origin);
        engine.begin_at(SimTime{50ms}, {}, {});
        bridge.seed_tp_state(rec.snapshot_tp_before(origin), origin);
        CHECK(!engine.tick(origin));

        // Socket race at 70 ms: Receiver EOMA arrives BEFORE Sender DT#3!
        rec.feed_for_test(0, make_can_event(70, cm_rx_id, true, eoma)); // seq 5
        rec.feed_for_test(0, make_can_event(70, dt_tx_id, true, dt3));  // seq 6

        const auto post = rec.take_scenario_before(SimTime{80ms});
        CHECK_EQ(post.size(), std::size_t{2});
        // Re-sorted by arbitration_key: DT#3 (0x1CEB2010, seq=6) precedes EOMA (0x1CEC1020, seq=5).
        CHECK_EQ(post[0].seq, std::uint64_t{6});
        CHECK_EQ(post[1].seq, std::uint64_t{5});
        bridge.feed(post, engine);
        bridge.advance(SimTime{80ms}, engine);
        CHECK(engine.tick(SimTime{80ms}));

        const auto& step = engine.run().steps[0];
        CHECK(step.status == scenario::StepStatus::Passed);
        CHECK(step.can_evidence.has_value());
        CHECK(step.can_evidence->seq == std::optional<std::uint64_t>{1});
        CHECK(step.can_evidence->last_seq == std::optional<std::uint64_t>{6});

        can_log::CanJ1939MessagesRequest jq;
        jq.allow_unbounded = true;
        const auto msgs = can_log::query_j1939_messages(*ring, jq);
        CHECK_EQ(msgs.items.size(), std::size_t{1});
        CHECK_EQ(msgs.items[0].first_seq, std::uint64_t{1});
        CHECK_EQ(msgs.items[0].last_seq, std::uint64_t{6});

        rec.scenario_ends();
        rec.tp_history_ends();
        rec.ring_ends();
    }

    // 2. Mid-run enable_ring_gating(): synchronizes next_gated_seq after ungated frames, stages
    //    pre-origin and in-scenario frames in arbitration_key order, updates tp_history on commit,
    //    and resumes ungated appends cleanly after release_ring_gating(true).
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.live = true, .scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/false);
        rec.live_begins();
        rec.tp_history_begins();

        const std::uint32_t bam_cm_id = make_j1939_id(7, 0xEC00u, 0x10u, 0xFFu);
        const std::uint32_t bam_dt_id = make_j1939_id(7, 0xEB00u, 0x10u, 0xFFu);
        const std::array<std::uint8_t, 8> bam_20{0x20, 20, 0, 3, 0xFF, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
        const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
        const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};
        const std::uint32_t id_sa10 = make_j1939_id(6, 0xEF00u, 0x10u, 0x20u);
        const std::uint32_t id_sa11 = make_j1939_id(6, 0xEF00u, 0x11u, 0x20u);
        const std::array<std::uint8_t, 8> p{1, 2, 3, 4, 5, 6, 7, 8};

        // Pre-scenario ungated frames: seq 1, 2.
        rec.feed_for_test(0, make_can_event(30, bam_cm_id, true, bam_20)); // seq 1
        rec.feed_for_test(0, make_can_event(40, bam_dt_id, true, dt1));    // seq 2

        // Dynamic scenario begins at p=50ms, origin=60ms with mid-run ring gating enabled.
        const SimTime origin{60ms};
        rec.enable_ring_gating();
        rec.scenario_begins(/*gated=*/true, /*from=*/origin);

        // Pre-origin frame at t=50ms arrives while ring_gated=true.
        rec.feed_for_test(0, make_can_event(50, bam_dt_id, true, dt2));
        // snapshot_tp_before(origin) flushes < origin (seq 3) into CanRingLog + live + TP session tracker!
        const auto seeded = rec.snapshot_tp_before(origin);
        CHECK_EQ(seeded.size(), std::size_t{1});
        CHECK_EQ(seeded[0].sniffer.sessions.size(), std::size_t{1});
        CHECK_EQ(seeded[0].sniffer.sessions[0].seen, std::uint16_t{2});
        std::uint64_t tracked_first = 0;
        std::uint64_t tracked_last = 0;
        for (const auto& slot : seeded[0].session_seqs)
        {
            if (slot.session_id == seeded[0].sniffer.sessions[0].id)
            {
                tracked_first = slot.first_seq;
                tracked_last = slot.last_seq;
            }
        }
        CHECK_EQ(tracked_first, std::uint64_t{1});
        CHECK_EQ(tracked_last, std::uint64_t{3});

        // In-scenario same-at_ns burst at 60ms in reverse socket order: SA=0x11 before SA=0x10.
        rec.feed_for_test(0, make_can_event(60, id_sa11, true, p));
        rec.feed_for_test(0, make_can_event(60, id_sa10, true, p));
        rec.feed_for_test(0, make_can_event(65, bam_dt_id, true, dt3));
        const auto batch = rec.take_scenario_before(SimTime{70ms});
        CHECK_EQ(batch.size(), std::size_t{3});
        CHECK(batch[0].id == id_sa10 && batch[0].seq == 4);
        CHECK(batch[1].id == id_sa11 && batch[1].seq == 5);
        CHECK(batch[2].id == bam_dt_id && batch[2].seq == 6);
        rec.flush_ring_before(SimTime{70ms});

        // Release gating on dynamic scenario completion, then verify ungated seq continues at 7.
        rec.scenario_ends();
        rec.release_ring_gating(/*flush_staged=*/true);
        rec.feed_for_test(0, make_can_event(80, id_sa10, true, p)); // seq 7

        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto rq = ring->query(q);
        CHECK_EQ(rq.items.size(), std::size_t{7});
        CHECK(rq.items[3].seq == 4 && rq.items[3].id == id_sa10);
        CHECK(rq.items[4].seq == 5 && rq.items[4].id == id_sa11);
        CHECK(rq.items[5].seq == 6 && rq.items[5].id == bam_dt_id);
        CHECK(rq.items[6].seq == 7 && rq.items[6].id == id_sa10);

        const auto live = rec.take_live_and_end();
        CHECK_EQ(live.frames.size(), std::size_t{7});
        CHECK(live.frames[3].seq == 4 && live.frames[3].id == id_sa10);
        CHECK(live.frames[4].seq == 5 && live.frames[4].id == id_sa11);

        // Verify dt3 (seq 6) committed during ring_gated retired the completed BAM session immediately.
        CHECK_EQ(rec.active_tp_sessions(0), std::size_t{0});

        rec.tp_history_ends();
        rec.ring_ends();
    }
}

TEST_CASE(run_can_recorder_tp_history_per_bus_isolation_and_window_pruning)
{
    scenario::Scenario sc;
    {
        scenario::ScenarioStep s1;
        s1.kind = scenario::StepKind::ExpectCan;
        s1.at_ms = 0;
        s1.within_ms = 100;
        scenario::ScenarioCanExpect ce;
        ce.network = "CAN_MAIN";
        ce.kind = can_codec::MatchKind::J1939;
        ce.match = scenario::CanMatchMode::First;
        ce.pgn = 0xFF20u;
        ce.sa = 0x10u;
        s1.can_expect = ce;
        sc.steps.push_back(std::move(s1));
    }

    struct NullPort final : scenario::ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 0; }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
        std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
    } port;

    const std::uint32_t bam_cm_id = make_j1939_id(7, 0xEC00u, 0x10u, 0xFFu);
    const std::uint32_t bam_dt_id = make_j1939_id(7, 0xEB00u, 0x10u, 0xFFu);
    const std::array<std::uint8_t, 8> bam_20{0x20, 20, 0, 3, 0xFF, 0x20, 0xFF, 0x00};
    const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
    const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
    const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};

    // 1. A 4,096-frame TP flood on CAN_AUX (net_idx=1) must NOT evict an in-flight pre-origin BAM
    //    on CAN_MAIN (net_idx=0).
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN", "CAN_AUX"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_MAIN", "CAN_AUX"}, CanTapOptions{.scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/false);
        rec.tp_history_begins();

        rec.feed_for_test(0, make_can_event(100, bam_cm_id, true, bam_20)); // CAN_MAIN seq 1
        rec.feed_for_test(0, make_can_event(105, bam_dt_id, true, dt1));    // CAN_MAIN seq 2

        const std::uint32_t aux_dt_id = make_j1939_id(7, 0xEB00u, 0x33u, 0xFFu);
        constexpr std::size_t kAuxFloodFrames = 4096;
        for (std::size_t i = 0; i < kAuxFloodFrames; ++i)
        {
            rec.feed_for_test(1, make_can_event(110, aux_dt_id, true, dt1));
        }

        const SimTime origin{120ms};
        rec.enable_ring_gating();
        rec.scenario_begins(/*gated=*/true, /*from=*/origin);
        RunScenarioCanBridge bridge(sc, rec.can_networks(), rec.has_ring_log());
        scenario::ScenarioEngine engine(sc, 10ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                        origin);
        engine.begin_at(SimTime{110ms}, {}, {});

        bridge.seed_tp_state(rec.snapshot_tp_before(origin), origin);
        CHECK(!engine.tick(origin));

        rec.feed_for_test(0, make_can_event(130, bam_dt_id, true, dt2));
        rec.feed_for_test(0, make_can_event(140, bam_dt_id, true, dt3));
        const auto post = rec.take_scenario_before(SimTime{150ms});
        bridge.feed(post, engine);
        bridge.advance(SimTime{150ms}, engine);
        CHECK(engine.tick(SimTime{150ms}));
        rec.flush_ring_before(SimTime{150ms});

        const auto& step = engine.run().steps[0];
        CHECK(step.status == scenario::StepStatus::Passed);
        CHECK(step.can_evidence.has_value());
        CHECK(step.can_evidence->seq == std::optional<std::uint64_t>{1});
        CHECK(step.can_evidence->last_seq == std::optional<std::uint64_t>{kAuxFloodFrames + 4});

        can_log::CanJ1939MessagesRequest jq;
        jq.filter.can_networks = {"CAN_MAIN"};
        jq.allow_unbounded = true;
        const auto msgs = can_log::query_j1939_messages(*ring, jq);
        CHECK_EQ(msgs.items.size(), std::size_t{1});
        CHECK_EQ(msgs.items[0].first_seq, std::uint64_t{1});
        CHECK_EQ(msgs.items[0].last_seq, static_cast<std::uint64_t>(kAuxFloodFrames + 4));

        rec.scenario_ends();
        rec.release_ring_gating(/*flush_staged=*/true);
        rec.tp_history_ends();
        rec.ring_ends();
    }

    // 2. Per-bus session lifecycle: a timed-out BAM (> 750 ms silence gap) on CAN_MAIN is retired
    //    when a later TP frame arrives on CAN_MAIN without disturbing an active BAM on CAN_AUX.
    {
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_MAIN", "CAN_AUX"}, CanTapOptions{.scenario = true});
        rec.tp_history_begins();

        rec.feed_for_test(0, make_can_event(100, bam_cm_id, true, bam_20));
        rec.feed_for_test(0, make_can_event(200, bam_dt_id, true, dt1));
        rec.feed_for_test(1, make_can_event(100, bam_cm_id, true, bam_20));
        CHECK_EQ(rec.active_tp_sessions(0), std::size_t{1});
        CHECK_EQ(rec.active_tp_sessions(1), std::size_t{1});

        // 1700 - 200 = 1500 ms > 750 ms BAM timeout -> CAN_MAIN session times out & dt2 is orphan,
        // leaving 0 active sessions on CAN_MAIN while CAN_AUX remains active until advanced.
        rec.feed_for_test(0, make_can_event(1700, bam_dt_id, true, dt2));
        CHECK_EQ(rec.active_tp_sessions(0), std::size_t{0});
        CHECK_EQ(rec.active_tp_sessions(1), std::size_t{1});
        rec.tp_history_ends();
    }
}

TEST_CASE(run_can_recorder_long_bam_cts_hold_and_same_bus_flood_dynamic_parity)
{
    scenario::Scenario sc;
    {
        scenario::ScenarioStep s1;
        s1.kind = scenario::StepKind::ExpectCan;
        s1.at_ms = 0;
        s1.within_ms = 3500;
        scenario::ScenarioCanExpect ce;
        ce.network = "CAN_MAIN";
        ce.kind = can_codec::MatchKind::J1939;
        ce.match = scenario::CanMatchMode::First;
        ce.pgn = 0xFF20u;
        ce.sa = 0x10u;
        s1.can_expect = ce;
        sc.steps.push_back(std::move(s1));
    }

    struct NullPort final : scenario::ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 0; }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
        std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
    } port;

    const std::uint32_t bam_cm_id = make_j1939_id(7, 0xEC00u, 0x10u, 0xFFu);
    const std::uint32_t bam_dt_id = make_j1939_id(7, 0xEB00u, 0x10u, 0xFFu);

    // 1. K-1: 50 ms BAM across 31, 32, 60, and full 255 packets (> 1500 ms, up to 12,750 ms / 1,785 B),
    //    both mid-transfer dynamic attach (right before final DT) and early-attach control,
    //    with --record-can OFF and ON.
    for (const std::uint8_t total_pkts : {std::uint8_t{31}, std::uint8_t{32}, std::uint8_t{60}, std::uint8_t{255}})
    {
        const std::uint16_t byte_len = static_cast<std::uint16_t>(total_pkts) * 7u;
        const std::array<std::uint8_t, 8> bam_cm{
            0x20u,
            static_cast<std::uint8_t>(byte_len & 0xFFu),
            static_cast<std::uint8_t>((byte_len >> 8) & 0xFFu),
            total_pkts,
            0xFFu,
            0x20u,
            0xFFu,
            0x00u,
        };
        auto make_pkt = [](std::uint8_t seq) {
            return std::array<std::uint8_t, 8>{
                seq,
                static_cast<std::uint8_t>(seq ^ 0xA5u),
                1u,
                2u,
                3u,
                4u,
                5u,
                6u,
            };
        };

        for (const bool early_attach : {false, true})
        {
            scenario::Scenario sc_case = sc;
            sc_case.steps[0].within_ms = early_attach ? 15000 : 200;

            for (const bool with_ring : {false, true})
            {
                auto ring =
                    with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"}) : nullptr;
                RunCanRecorder rec;
                rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
                if (with_ring)
                {
                    rec.ring_begins(/*gated=*/false);
                }
                rec.tp_history_begins();

                const std::int64_t cm_ms = 50;
                const std::int64_t last_dt_ms = cm_ms + static_cast<std::int64_t>(total_pkts) * 50;
                const std::int64_t pause_ms = early_attach ? 10 : (last_dt_ms - 40);
                const std::int64_t origin_ms = pause_ms + 10;
                const SimTime origin{std::chrono::milliseconds(origin_ms)};

                if (!early_attach)
                {
                    rec.feed_for_test(0, make_can_event(cm_ms, bam_cm_id, true, bam_cm));
                    for (std::uint16_t pkt = 1; pkt < total_pkts; ++pkt)
                    {
                        rec.feed_for_test(0, make_can_event(cm_ms + static_cast<std::int64_t>(pkt) * 50, bam_dt_id,
                                                            true, make_pkt(static_cast<std::uint8_t>(pkt))));
                    }
                    CHECK_EQ(rec.active_tp_sessions(0), std::size_t{1});
                }

                if (with_ring)
                {
                    rec.enable_ring_gating();
                }
                rec.scenario_begins(/*gated=*/true, /*from=*/origin);
                RunScenarioCanBridge bridge(sc_case, rec.can_networks(), rec.has_ring_log());
                scenario::ScenarioEngine engine(sc_case, 10ms, port, {}, nullptr, std::nullopt,
                                                std::chrono::milliseconds(0), origin);
                engine.begin_at(SimTime{std::chrono::milliseconds(pause_ms)}, {}, {});
                bridge.seed_tp_state(rec.snapshot_tp_before(origin), origin);
                CHECK(!engine.tick(origin));

                if (early_attach)
                {
                    rec.feed_for_test(0, make_can_event(cm_ms, bam_cm_id, true, bam_cm));
                    for (std::uint16_t pkt = 1; pkt <= total_pkts; ++pkt)
                    {
                        rec.feed_for_test(0, make_can_event(cm_ms + static_cast<std::int64_t>(pkt) * 50, bam_dt_id,
                                                            true, make_pkt(static_cast<std::uint8_t>(pkt))));
                    }
                }
                else
                {
                    rec.feed_for_test(0, make_can_event(last_dt_ms, bam_dt_id, true, make_pkt(total_pkts)));
                }

                const SimTime end_tick{std::chrono::milliseconds(last_dt_ms + 10)};
                const auto post = rec.take_scenario_before(end_tick);
                bridge.feed(post, engine);
                bridge.advance(end_tick, engine);
                CHECK(engine.tick(end_tick));
                if (with_ring)
                {
                    rec.flush_ring_before(end_tick);
                }

                CHECK(engine.run().status == scenario::ScenarioStatus::Passed);
                const auto& step = engine.run().steps[0];
                CHECK(step.at == SimTime{std::chrono::milliseconds(last_dt_ms)});
                CHECK(step.can_evidence.has_value());
                CHECK(step.can_evidence->started_at == SimTime{std::chrono::milliseconds(cm_ms)});
                CHECK(step.can_evidence->at == SimTime{std::chrono::milliseconds(last_dt_ms)});
                CHECK_EQ(rec.active_tp_sessions(0), std::size_t{0});

                if (with_ring)
                {
                    const auto expected_last_seq = static_cast<std::uint64_t>(total_pkts) + 1u;
                    CHECK(step.can_evidence->seq == std::optional<std::uint64_t>{1});
                    CHECK(step.can_evidence->last_seq == std::optional<std::uint64_t>{expected_last_seq});

                    can_log::CanJ1939MessagesRequest jq;
                    jq.allow_unbounded = true;
                    const auto msgs = can_log::query_j1939_messages(*ring, jq);
                    CHECK_EQ(msgs.items.size(), std::size_t{1});
                    CHECK(msgs.items[0].status == can_log::CanJ1939MessageStatus::Complete);
                    CHECK_EQ(msgs.items[0].first_seq, std::uint64_t{1});
                    CHECK_EQ(msgs.items[0].last_seq, expected_last_seq);
                    CHECK_EQ(msgs.items[0].length, static_cast<std::uint32_t>(byte_len));
                    rec.release_ring_gating(/*flush_staged=*/true);
                    rec.ring_ends();
                }
                else
                {
                    CHECK(!step.can_evidence->seq.has_value());
                    CHECK(!step.can_evidence->last_seq.has_value());
                }
                rec.scenario_ends();
                rec.tp_history_ends();
            }
        }
    }

    // 2. F-1a: RTS/CTS with 4 x 400 ms legal CTS(0) holds exceeding 1500 ms total duration
    //    (RTS@50ms, CTS(0)@200,600,1000,1400ms, CTS(3,1)@1700ms, DT#1..3@1740..1800ms, EOMA@1850ms),
    //    mid-transfer attach at origin=1720ms and early-attach control at origin=20ms, record_can OFF/ON.
    for (const bool early_attach : {false, true})
    {
        for (const bool with_ring : {false, true})
        {
            auto ring =
                with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"}) : nullptr;
            RunCanRecorder rec;
            rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
            if (with_ring)
            {
                rec.ring_begins(/*gated=*/false);
            }
            rec.tp_history_begins();

            const std::uint32_t cm_tx_id = make_j1939_id(7, 0xEC00u, 0x10u, 0x20u);
            const std::uint32_t cm_rx_id = make_j1939_id(7, 0xEC00u, 0x20u, 0x10u);
            const std::uint32_t dt_tx_id = make_j1939_id(7, 0xEB00u, 0x10u, 0x20u);
            const std::array<std::uint8_t, 8> rts{0x10, 20, 0, 3, 3, 0x20, 0xFF, 0x00};
            const std::array<std::uint8_t, 8> cts_hold{0x11, 0, 0xFF, 0xFF, 0xFF, 0x20, 0xFF, 0x00};
            const std::array<std::uint8_t, 8> cts_go{0x11, 3, 1, 0xFF, 0xFF, 0x20, 0xFF, 0x00};
            const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
            const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
            const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};
            const std::array<std::uint8_t, 8> eoma{0x13, 20, 0, 3, 0xFF, 0x20, 0xFF, 0x00};

            const std::int64_t pause_ms = early_attach ? 10 : 1710;
            const SimTime origin{std::chrono::milliseconds(pause_ms + 10)};

            auto feed_pre = [&]() {
                rec.feed_for_test(0, make_can_event(50, cm_tx_id, true, rts));        // seq 1
                rec.feed_for_test(0, make_can_event(200, cm_rx_id, true, cts_hold));  // seq 2
                rec.feed_for_test(0, make_can_event(600, cm_rx_id, true, cts_hold));  // seq 3
                rec.feed_for_test(0, make_can_event(1000, cm_rx_id, true, cts_hold)); // seq 4
                rec.feed_for_test(0, make_can_event(1400, cm_rx_id, true, cts_hold)); // seq 5
                rec.feed_for_test(0, make_can_event(1700, cm_rx_id, true, cts_go));   // seq 6 (1700 - 50 = 1650 > 1500!)
            };
            auto feed_post = [&]() {
                rec.feed_for_test(0, make_can_event(1740, dt_tx_id, true, dt1));  // seq 7
                rec.feed_for_test(0, make_can_event(1770, dt_tx_id, true, dt2));  // seq 8
                rec.feed_for_test(0, make_can_event(1800, dt_tx_id, true, dt3));  // seq 9
                rec.feed_for_test(0, make_can_event(1850, cm_rx_id, true, eoma)); // seq 10
            };

            if (!early_attach)
            {
                feed_pre();
                CHECK_EQ(rec.active_tp_sessions(0), std::size_t{1});
            }
            if (with_ring)
            {
                rec.enable_ring_gating();
            }
            rec.scenario_begins(/*gated=*/true, /*from=*/origin);
            RunScenarioCanBridge bridge(sc, rec.can_networks(), rec.has_ring_log());
            scenario::ScenarioEngine engine(sc, 10ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                            origin);
            engine.begin_at(SimTime{std::chrono::milliseconds(pause_ms)}, {}, {});
            bridge.seed_tp_state(rec.snapshot_tp_before(origin), origin);
            CHECK(!engine.tick(origin));

            if (early_attach)
            {
                feed_pre();
            }
            feed_post();

            const SimTime end_tick{1860ms};
            const auto post = rec.take_scenario_before(end_tick);
            bridge.feed(post, engine);
            bridge.advance(end_tick, engine);
            CHECK(engine.tick(end_tick));
            if (with_ring)
            {
                rec.flush_ring_before(end_tick);
            }

            CHECK(engine.run().status == scenario::ScenarioStatus::Passed);
            const auto& step = engine.run().steps[0];
            CHECK(step.at == SimTime{1850ms});
            CHECK(step.can_evidence.has_value());
            CHECK(step.can_evidence->started_at == SimTime{50ms});
            CHECK(step.can_evidence->at == SimTime{1800ms});
            CHECK(step.can_evidence->ack_at == SimTime{1850ms});
            CHECK(step.can_evidence->observable_at == SimTime{1850ms});
            if (with_ring)
            {
                CHECK(step.can_evidence->seq == std::optional<std::uint64_t>{1});
                CHECK(step.can_evidence->last_seq == std::optional<std::uint64_t>{10});
                can_log::CanJ1939MessagesRequest jq;
                jq.allow_unbounded = true;
                const auto msgs = can_log::query_j1939_messages(*ring, jq);
                CHECK_EQ(msgs.items.size(), std::size_t{1});
                CHECK(msgs.items[0].status == can_log::CanJ1939MessageStatus::Complete);
                CHECK_EQ(msgs.items[0].first_seq, std::uint64_t{1});
                CHECK_EQ(msgs.items[0].last_seq, std::uint64_t{10});
                CHECK_EQ(msgs.items[0].at_ns, to_ns(SimTime{1800ms}));
                CHECK(msgs.items[0].ack_at_ns == std::optional<std::int64_t>{to_ns(SimTime{1850ms})});
                rec.release_ring_gating(/*flush_staged=*/true);
                rec.ring_ends();
            }
            rec.scenario_ends();
            rec.tp_history_ends();
        }
    }

    // 3. F-1b: Short 3-packet BAM (730 ms < 1500 ms) on CAN_MAIN SA=0x10 concurrent with > 4,096
    //    other-SA TP frames on the SAME bus (CAN_MAIN SA=0x30: 4,093 boundary & 5,000 frames)
    //    with record_can OFF and ON.
    for (const std::size_t noise_tp_frames : {std::size_t{4093}, std::size_t{4094}, std::size_t{5000}})
    {
        for (const bool with_ring : {false, true})
        {
            auto ring =
                with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"}) : nullptr;
            RunCanRecorder rec;
            rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
            if (with_ring)
            {
                rec.ring_begins(/*gated=*/false);
            }
            rec.tp_history_begins();

            const std::array<std::uint8_t, 8> bam_20{0x20, 20, 0, 3, 0xFF, 0x20, 0xFF, 0x00};
            const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
            const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
            const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};
            const std::uint32_t noise_cm_id = make_j1939_id(7, 0xEC00u, 0x30u, 0xFFu);
            const std::uint32_t noise_dt_id = make_j1939_id(7, 0xEB00u, 0x30u, 0xFFu);
            const std::array<std::uint8_t, 8> noise_bam9{0x20, 9, 0, 2, 0xFF, 0x21, 0xFF, 0x00};

            rec.feed_for_test(0, make_can_event(50, bam_cm_id, true, bam_20)); // seq 1
            rec.feed_for_test(0, make_can_event(300, bam_dt_id, true, dt1));   // seq 2
            for (std::size_t i = 0; i < noise_tp_frames; ++i)
            {
                const std::int64_t t_ms = 310 + static_cast<std::int64_t>((i * 400) / noise_tp_frames);
                if (i % 3 == 0)
                {
                    rec.feed_for_test(0, make_can_event(t_ms, noise_cm_id, true, noise_bam9));
                }
                else
                {
                    const auto seq_byte = static_cast<std::uint8_t>(i % 3);
                    const std::array<std::uint8_t, 8> ndt{seq_byte, 0xAA, 0xBB, 0, 0, 0, 0, 0};
                    rec.feed_for_test(0, make_can_event(t_ms, noise_dt_id, true, ndt));
                }
            }
            rec.feed_for_test(0, make_can_event(740, bam_dt_id, true, dt2)); // seq noise_tp_frames + 3

            const SimTime origin{760ms};
            if (with_ring)
            {
                rec.enable_ring_gating();
            }
            rec.scenario_begins(/*gated=*/true, /*from=*/origin);
            RunScenarioCanBridge bridge(sc, rec.can_networks(), rec.has_ring_log());
            scenario::ScenarioEngine engine(sc, 10ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                            origin);
            engine.begin_at(SimTime{750ms}, {}, {});
            bridge.seed_tp_state(rec.snapshot_tp_before(origin), origin);
            CHECK(!engine.tick(origin));

            rec.feed_for_test(0, make_can_event(780, bam_dt_id, true, dt3)); // seq noise_tp_frames + 4
            const auto post = rec.take_scenario_before(SimTime{790ms});
            bridge.feed(post, engine);
            bridge.advance(SimTime{790ms}, engine);
            CHECK(engine.tick(SimTime{790ms}));
            if (with_ring)
            {
                rec.flush_ring_before(SimTime{790ms});
            }

            CHECK(engine.run().status == scenario::ScenarioStatus::Passed);
            const auto& step = engine.run().steps[0];
            CHECK(step.at == SimTime{780ms});
            CHECK(step.can_evidence.has_value());
            CHECK(step.can_evidence->started_at == SimTime{50ms});
            if (with_ring)
            {
                const auto expected_last = static_cast<std::uint64_t>(noise_tp_frames + 4);
                CHECK(step.can_evidence->seq == std::optional<std::uint64_t>{1});
                CHECK(step.can_evidence->last_seq == std::optional<std::uint64_t>{expected_last});

                can_log::CanJ1939MessagesRequest jq;
                jq.filter.pgns = {0xFF20u};
                jq.filter.sas = {0x10u};
                jq.allow_unbounded = true;
                const auto msgs = can_log::query_j1939_messages(*ring, jq);
                CHECK_EQ(msgs.items.size(), std::size_t{1});
                CHECK_EQ(msgs.items[0].first_seq, std::uint64_t{1});
                CHECK_EQ(msgs.items[0].last_seq, expected_last);
                rec.release_ring_gating(/*flush_staged=*/true);
                rec.ring_ends();
            }
            rec.scenario_ends();
            rec.tp_history_ends();
        }
    }

    // 4. Gated p < TP.CM < origin & consecutive Dynamic Scenario #1 -> Dynamic Scenario #2 handoff
    //    with --record-can OFF (`!with_ring`) and ON (`with_ring`).
    for (const bool with_ring : {false, true})
    {
        auto ring = with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"}) : nullptr;
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
        if (with_ring)
        {
            rec.ring_begins(/*gated=*/false);
        }
        rec.tp_history_begins();

        const std::array<std::uint8_t, 8> bam_20{0x20, 20, 0, 3, 0xFF, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
        const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
        const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};

        // Dynamic #1 starts at p=100ms, origin=150ms (time_step=50ms); TP.CM arrives at 110ms (< origin)
        // AND post-origin DT#1 arrives at 150ms BEFORE snapshot_tp_before(150ms) runs!
        const SimTime origin1{150ms};
        if (with_ring)
        {
            rec.enable_ring_gating();
        }
        rec.scenario_begins(/*gated=*/true, /*from=*/origin1);
        rec.feed_for_test(0, make_can_event(110, bam_cm_id, true, bam_20)); // seq 1 (< origin1)
        rec.feed_for_test(0, make_can_event(150, bam_dt_id, true, dt1));    // seq 2 (== origin1, must stay staged!)

        RunScenarioCanBridge bridge1(sc, rec.can_networks(), rec.has_ring_log());
        scenario::ScenarioEngine engine1(sc, 50ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                         origin1);
        engine1.begin_at(SimTime{100ms}, {}, {});
        bridge1.seed_tp_state(rec.snapshot_tp_before(origin1), origin1);
        CHECK(rec.take_scenario_before(origin1).empty());
        CHECK(!engine1.tick(origin1));

        rec.feed_for_test(0, make_can_event(160, bam_dt_id, true, dt2)); // seq 3
        rec.feed_for_test(0, make_can_event(170, bam_dt_id, true, dt3)); // seq 4 (completes BAM #1)
        // Also start BAM #2 at 190ms while Dynamic #1 is still gated!
        rec.feed_for_test(0, make_can_event(190, bam_cm_id, true, bam_20)); // seq 5

        const auto post1 = rec.take_scenario_before(SimTime{200ms});
        bridge1.feed(post1, engine1);
        bridge1.advance(SimTime{200ms}, engine1);
        CHECK(engine1.tick(SimTime{200ms}));
        if (with_ring)
        {
            rec.flush_ring_before(SimTime{200ms});
        }
        CHECK(engine1.run().status == scenario::ScenarioStatus::Passed);
        CHECK(engine1.run().steps[0].can_evidence->started_at == SimTime{110ms});
        if (with_ring)
        {
            CHECK(engine1.run().steps[0].can_evidence->seq == std::optional<std::uint64_t>{1});
            CHECK(engine1.run().steps[0].can_evidence->last_seq == std::optional<std::uint64_t>{4});
        }

        // Dynamic #1 finishes at 200ms while DT#1 of BAM #2 (at 200ms) is still in ring_staged!
        rec.feed_for_test(0, make_can_event(200, bam_dt_id, true, dt1)); // seq 6
        rec.scenario_ends();
        if (with_ring)
        {
            rec.release_ring_gating(/*flush_staged=*/true);
        }
        CHECK_EQ(rec.active_tp_sessions(0), std::size_t{1});

        // Dynamic #2 attaches at p=210ms, origin2=220ms and catches BAM #2 completing at 230ms!
        const SimTime origin2{220ms};
        if (with_ring)
        {
            rec.enable_ring_gating();
        }
        rec.scenario_begins(/*gated=*/true, /*from=*/origin2);
        RunScenarioCanBridge bridge2(sc, rec.can_networks(), rec.has_ring_log());
        scenario::ScenarioEngine engine2(sc, 10ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                         origin2);
        engine2.begin_at(SimTime{210ms}, {}, {});
        bridge2.seed_tp_state(rec.snapshot_tp_before(origin2), origin2);
        CHECK(!engine2.tick(origin2));

        rec.feed_for_test(0, make_can_event(220, bam_dt_id, true, dt2)); // seq 7
        rec.feed_for_test(0, make_can_event(230, bam_dt_id, true, dt3)); // seq 8
        const auto post2 = rec.take_scenario_before(SimTime{240ms});
        bridge2.feed(post2, engine2);
        bridge2.advance(SimTime{240ms}, engine2);
        CHECK(engine2.tick(SimTime{240ms}));
        if (with_ring)
        {
            rec.flush_ring_before(SimTime{240ms});
        }
        CHECK(engine2.run().status == scenario::ScenarioStatus::Passed);
        CHECK(engine2.run().steps[0].can_evidence->started_at == SimTime{190ms});
        if (with_ring)
        {
            CHECK(engine2.run().steps[0].can_evidence->seq == std::optional<std::uint64_t>{5});
            CHECK(engine2.run().steps[0].can_evidence->last_seq == std::optional<std::uint64_t>{8});
            rec.release_ring_gating(/*flush_staged=*/true);
            rec.ring_ends();
        }
        rec.scenario_ends();
        rec.tp_history_ends();
    }
}

TEST_CASE(run_can_recorder_tp_slot_exhaustion_ignored_announcement_promotion_and_concurrent_tsan)
{
    static_assert(!std::is_copy_constructible_v<RunScenarioCanBridge>);
    static_assert(!std::is_copy_assignable_v<RunScenarioCanBridge>);
    static_assert(!std::is_move_constructible_v<RunScenarioCanBridge>);
    static_assert(!std::is_move_assignable_v<RunScenarioCanBridge>);

    struct NullPort final : scenario::ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 0; }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
        std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
    } port;

    // 1. >32 concurrent TP sessions (40 RTS announcements -> 32 occupy slots, 8 hit NoSession),
    //    scattered pre-origin aborts & slot reuse, and dynamic-origin handoff with --record-can OFF/ON.
    {
        scenario::Scenario sc;
        scenario::ScenarioStep s1;
        s1.kind = scenario::StepKind::ExpectCan;
        s1.at_ms = 0;
        s1.within_ms = 100;
        scenario::ScenarioCanExpect ce;
        ce.network = "CAN_MAIN";
        ce.kind = can_codec::MatchKind::J1939;
        ce.match = scenario::CanMatchMode::First;
        ce.pgn = 0xEF00u;
        ce.sa = 0x10u;
        ce.da = 0x20u;
        s1.can_expect = ce;
        sc.steps.push_back(std::move(s1));

        const std::array<std::uint8_t, 8> rts_decoy{0x10, 20, 0, 3, 3, 0x10, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> abort_decoy{0xFF, 1, 0xFF, 0xFF, 0xFF, 0x10, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> rts_target{0x10, 20, 0, 3, 3, 0x00, 0xEF, 0x00};
        const std::array<std::uint8_t, 8> cts_target{0x11, 3, 1, 0xFF, 0xFF, 0x00, 0xEF, 0x00};
        const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
        const std::array<std::uint8_t, 8> dt2{2, 8, 9, 10, 11, 12, 13, 14};
        const std::array<std::uint8_t, 8> dt3{3, 15, 16, 17, 18, 19, 20, 0xFF};
        const std::array<std::uint8_t, 8> eoma_target{0x13, 20, 0, 3, 0xFF, 0x00, 0xEF, 0x00};

        std::optional<scenario::CanEvidence> ev_off;
        std::optional<scenario::CanEvidence> ev_on;

        for (const bool with_ring : {false, true})
        {
            auto ring =
                with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"}) : nullptr;
            RunCanRecorder rec;
            rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
            if (with_ring)
            {
                rec.ring_begins(/*gated=*/false);
            }
            rec.tp_history_begins();

            // seq 1..40: 40 concurrent RTS sessions (> 32 slot limit).
            for (std::uint8_t k = 0; k < 40; ++k)
            {
                const auto sa = static_cast<std::uint8_t>(0x40u + k);
                rec.feed_for_test(0, make_can_event(10, make_j1939_id(7, 0xEC00u, sa, 0x20u), true, rts_decoy));
            }
            CHECK_EQ(rec.active_tp_sessions(0), std::size_t{32});

            // seq 41..49: abort 9 scattered slots (indices 2, 5, 8, 11, 14, 17, 20, 23, 26).
            for (std::uint8_t idx = 2; idx < 29; idx = static_cast<std::uint8_t>(idx + 3))
            {
                const auto sa = static_cast<std::uint8_t>(0x40u + idx);
                rec.feed_for_test(0, make_can_event(20, make_j1939_id(7, 0xEC00u, sa, 0x20u), true, abort_decoy));
            }
            CHECK_EQ(rec.active_tp_sessions(0), std::size_t{23});

            // seq 50..52: target RTS/CTS starts before origin (30ms, 40ms, 50ms).
            const std::uint32_t cm_tx = make_j1939_id(7, 0xEC00u, 0x10u, 0x20u);
            const std::uint32_t cm_rx = make_j1939_id(7, 0xEC00u, 0x20u, 0x10u);
            const std::uint32_t dt_tx = make_j1939_id(7, 0xEB00u, 0x10u, 0x20u);
            rec.feed_for_test(0, make_can_event(30, cm_tx, true, rts_target)); // seq 50
            rec.feed_for_test(0, make_can_event(40, cm_rx, true, cts_target)); // seq 51
            rec.feed_for_test(0, make_can_event(50, dt_tx, true, dt1));        // seq 52
            CHECK_EQ(rec.active_tp_sessions(0), std::size_t{24});

            const SimTime origin{60ms};
            if (with_ring)
            {
                rec.enable_ring_gating();
            }
            rec.scenario_begins(/*gated=*/true, /*from=*/origin);
            RunScenarioCanBridge bridge(sc, rec.can_networks(), rec.has_ring_log());
            scenario::ScenarioEngine engine(sc, 10ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                            origin);
            engine.begin_at(SimTime{50ms}, {}, {});

            const auto tp_seed = rec.snapshot_tp_before(origin);
            CHECK_EQ(tp_seed.size(), std::size_t{1});
            CHECK_EQ(tp_seed[0].sniffer.sessions.size(), std::size_t{24});
            CHECK_EQ(tp_seed[0].session_seqs.size(), std::size_t{24});
            for (std::size_t i = 1; i < tp_seed[0].session_seqs.size(); ++i)
            {
                CHECK(tp_seed[0].session_seqs[i - 1].session_id < tp_seed[0].session_seqs[i].session_id);
            }
            bridge.seed_tp_state(tp_seed, origin);
            CHECK(!engine.tick(origin));

            // seq 53..55: complete target transfer after origin (DT#2@65ms, DT#3@70ms, EOMA@80ms).
            rec.feed_for_test(0, make_can_event(65, dt_tx, true, dt2));       // seq 53
            rec.feed_for_test(0, make_can_event(70, dt_tx, true, dt3));       // seq 54
            rec.feed_for_test(0, make_can_event(80, cm_rx, true, eoma_target)); // seq 55

            const auto post = rec.take_scenario_before(SimTime{90ms});
            bridge.feed(post, engine);
            bridge.advance(SimTime{90ms}, engine);
            CHECK(engine.tick(SimTime{90ms}));
            if (with_ring)
            {
                rec.flush_ring_before(SimTime{90ms});
            }

            CHECK(engine.run().status == scenario::ScenarioStatus::Passed);
            const auto& step = engine.run().steps[0];
            CHECK(step.can_evidence.has_value());
            CHECK(step.can_evidence->started_at == SimTime{30ms});
            CHECK(step.can_evidence->at == SimTime{70ms});
            CHECK(step.can_evidence->ack_at == SimTime{80ms});
            CHECK(step.can_evidence->observable_at == SimTime{80ms});
            CHECK(step.can_evidence->da == std::optional<std::uint8_t>{0x20});

            if (with_ring)
            {
                ev_on = step.can_evidence;
                CHECK(ev_on->seq == std::optional<std::uint64_t>{50});
                CHECK(ev_on->last_seq == std::optional<std::uint64_t>{55});

                can_log::CanJ1939MessagesRequest jq;
                jq.filter.pgns = {0xEF00u};
                jq.allow_unbounded = true;
                const auto msgs = can_log::query_j1939_messages(*ring, jq);
                CHECK_EQ(msgs.items.size(), std::size_t{1});
                CHECK_EQ(msgs.items[0].first_seq, std::uint64_t{50});
                CHECK_EQ(msgs.items[0].last_seq, std::uint64_t{55});
                CHECK_EQ(msgs.items[0].data.size(), std::size_t{20});
                for (std::size_t b = 0; b < 20; ++b)
                {
                    CHECK_EQ(msgs.items[0].data[b], static_cast<std::uint8_t>(b + 1));
                }
                rec.release_ring_gating(/*flush_staged=*/true);
                rec.ring_ends();
            }
            else
            {
                ev_off = step.can_evidence;
                CHECK(!ev_off->seq.has_value());
                CHECK(!ev_off->last_seq.has_value());
            }
            rec.scenario_ends();
            rec.tp_history_ends();
        }
        CHECK(ev_off.has_value() && ev_on.has_value());
        CHECK(ev_off->pgn == ev_on->pgn);
        CHECK(ev_off->sa == ev_on->sa);
        CHECK(ev_off->da == ev_on->da);
        CHECK(ev_off->started_at == ev_on->started_at);
        CHECK(ev_off->at == ev_on->at);
        CHECK(ev_off->ack_at == ev_on->ack_at);
        CHECK(ev_off->observable_at == ev_on->observable_at);
        CHECK_EQ(ev_off->matched_count, ev_on->matched_count);
    }

    // 2. KeepRunning IgnoredAnnouncement promotion across dynamic origin (both via CTS for the
    //    waiting PGN and via Receiver Abort of the first PGN) with --record-can OFF and ON.
    for (const bool promote_by_abort : {false, true})
    {
        scenario::Scenario sc;
        scenario::ScenarioStep s1;
        s1.kind = scenario::StepKind::ExpectCan;
        s1.at_ms = 0;
        s1.within_ms = 100;
        scenario::ScenarioCanExpect ce;
        ce.network = "CAN_MAIN";
        ce.kind = can_codec::MatchKind::J1939;
        ce.match = scenario::CanMatchMode::First;
        ce.pgn = 0xFF20u;
        ce.sa = 0x10u;
        s1.can_expect = ce;
        sc.steps.push_back(std::move(s1));

        const std::uint32_t cm_tx = make_j1939_id(7, 0xEC00u, 0x10u, 0x20u);
        const std::uint32_t cm_rx = make_j1939_id(7, 0xEC00u, 0x20u, 0x10u);
        const std::uint32_t dt_tx = make_j1939_id(7, 0xEB00u, 0x10u, 0x20u);
        const std::array<std::uint8_t, 8> rts1{0x10, 9, 0, 2, 2, 0x10, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> rts2{0x10, 14, 0, 2, 2, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> abort1_rx{0xFF, 1, 0xFF, 0xFF, 0xFF, 0x10, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> cts2{0x11, 2, 1, 0xFF, 0xFF, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> dt1{1, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7};
        const std::array<std::uint8_t, 8> dt2{2, 0xB1, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0xB7};
        const std::array<std::uint8_t, 8> eoma2{0x13, 14, 0, 2, 0xFF, 0x20, 0xFF, 0x00};

        for (const bool with_ring : {false, true})
        {
            auto ring =
                with_ring ? std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_MAIN"}) : nullptr;
            RunCanRecorder rec;
            rec.initialize_for_test({"CAN_MAIN"}, CanTapOptions{.scenario = true, .ring_log = ring});
            if (with_ring)
            {
                rec.ring_begins(/*gated=*/false);
            }
            rec.tp_history_begins();

            // Pre-origin: RTS #1 (seq=1 @ 10ms), then RTS #2 for another PGN (seq=2 @ 20ms -> IgnoredAnnouncement).
            rec.feed_for_test(0, make_can_event(10, cm_tx, true, rts1)); // seq 1
            rec.feed_for_test(0, make_can_event(20, cm_tx, true, rts2)); // seq 2 (waiting.tag = 2)

            const SimTime origin{30ms};
            if (with_ring)
            {
                rec.enable_ring_gating();
            }
            rec.scenario_begins(/*gated=*/true, /*from=*/origin);
            RunScenarioCanBridge bridge(sc, rec.can_networks(), rec.has_ring_log());
            scenario::ScenarioEngine engine(sc, 10ms, port, {}, nullptr, std::nullopt, std::chrono::milliseconds(0),
                                            origin);
            engine.begin_at(SimTime{20ms}, {}, {});
            bridge.seed_tp_state(rec.snapshot_tp_before(origin), origin);
            CHECK(!engine.tick(origin));

            if (promote_by_abort)
            {
                rec.feed_for_test(0, make_can_event(32, cm_rx, true, abort1_rx)); // seq 3
            }
            rec.feed_for_test(0, make_can_event(35, cm_rx, true, cts2));  // seq 3 or 4
            rec.feed_for_test(0, make_can_event(40, dt_tx, true, dt1));   // seq 4 or 5
            rec.feed_for_test(0, make_can_event(50, dt_tx, true, dt2));   // seq 5 or 6
            rec.feed_for_test(0, make_can_event(60, cm_rx, true, eoma2)); // seq 6 or 7

            const auto post = rec.take_scenario_before(SimTime{70ms});
            bridge.feed(post, engine);
            bridge.advance(SimTime{70ms}, engine);
            CHECK(engine.tick(SimTime{70ms}));
            if (with_ring)
            {
                rec.flush_ring_before(SimTime{70ms});
            }

            CHECK(engine.run().status == scenario::ScenarioStatus::Passed);
            const auto& step = engine.run().steps[0];
            CHECK(step.can_evidence.has_value());
            CHECK(step.can_evidence->started_at == SimTime{20ms});
            CHECK(step.can_evidence->at == SimTime{50ms});
            CHECK(step.can_evidence->ack_at == SimTime{60ms});
            CHECK(step.can_evidence->observable_at == SimTime{60ms});

            const std::uint64_t expected_last_seq = promote_by_abort ? 7u : 6u;
            if (with_ring)
            {
                CHECK(step.can_evidence->seq == std::optional<std::uint64_t>{2});
                CHECK(step.can_evidence->last_seq == std::optional<std::uint64_t>{expected_last_seq});

                can_log::CanJ1939MessagesRequest jq;
                jq.filter.pgns = {0xFF20u};
                jq.allow_unbounded = true;
                const auto msgs = can_log::query_j1939_messages(*ring, jq);
                CHECK_EQ(msgs.items.size(), std::size_t{1});
                CHECK_EQ(msgs.items[0].first_seq, std::uint64_t{2});
                CHECK_EQ(msgs.items[0].last_seq, expected_last_seq);
                rec.release_ring_gating(/*flush_staged=*/true);
                rec.ring_ends();
            }
            else
            {
                CHECK(!step.can_evidence->seq.has_value());
                CHECK(!step.can_evidence->last_seq.has_value());
            }
            rec.scenario_ends();
            rec.tp_history_ends();
        }
    }

    // 3. Multi-threaded TSan stress: concurrent on_frame (feed_for_test) + snapshot_tp_before +
    //    enable_ring_gating / release_ring_gating + take_scenario_before + flush_ring_before +
    //    take_live + untap() preserving State::mutex -> CanRingLog::mutex_ lock order.
    for (int round = 0; round < 6; ++round)
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A", "CAN_B"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A", "CAN_B"}, CanTapOptions{.live = true, .scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/false);
        rec.live_begins();
        rec.tp_history_begins();

        const std::array<std::uint8_t, 8> bam_9{0x20, 9, 0, 2, 0xFF, 0x20, 0xFF, 0x00};
        const std::array<std::uint8_t, 8> dt1{1, 1, 2, 3, 4, 5, 6, 7};
        const std::array<std::uint8_t, 8> dt2{2, 8, 9, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
        const std::array<std::uint8_t, 8> single_p{1, 2, 3, 4, 5, 6, 7, 8};

        std::atomic<bool> start{false};
        std::atomic<bool> producers_done{false};

        auto producer_fn = [&](std::uint16_t net_idx, std::uint8_t base_sa) {
            while (!start.load(std::memory_order_acquire))
            {
                std::this_thread::yield();
            }
            for (int i = 0; i < 120; ++i)
            {
                const auto sa = static_cast<std::uint8_t>(base_sa + (i % 8));
                const std::int64_t t_ms = 10 + i;
                rec.feed_for_test(net_idx, make_can_event(t_ms, make_j1939_id(7, 0xEC00u, sa, 0xFFu), true, bam_9));
                rec.feed_for_test(net_idx, make_can_event(t_ms, make_j1939_id(7, 0xEB00u, sa, 0xFFu), true, dt1));
                rec.feed_for_test(net_idx, make_can_event(t_ms, make_j1939_id(3, 0xF004u, sa), true, single_p));
                if ((i % 3) != 0)
                {
                    rec.feed_for_test(net_idx, make_can_event(t_ms, make_j1939_id(7, 0xEB00u, sa, 0xFFu), true, dt2));
                }
            }
        };

        std::thread prod0(producer_fn, std::uint16_t{0}, std::uint8_t{0x10});
        std::thread prod1(producer_fn, std::uint16_t{1}, std::uint8_t{0x30});

        std::thread controller_thread([&]() {
            while (!start.load(std::memory_order_acquire))
            {
                std::this_thread::yield();
            }
            for (int step = 0; step < 16 && !producers_done.load(std::memory_order_acquire); ++step)
            {
                const SimTime origin{std::chrono::milliseconds(20 + step * 8)};
                rec.enable_ring_gating();
                rec.scenario_begins(/*gated=*/true, /*from=*/origin);
                const auto snap = rec.snapshot_tp_before(origin);
                (void)snap;
                (void)rec.active_tp_sessions(0);
                const SimTime cutoff = origin + 5ms;
                const auto batch = rec.take_scenario_before(cutoff);
                (void)batch;
                rec.flush_ring_before(cutoff);
                rec.scenario_ends();
                rec.release_ring_gating(/*flush_staged=*/true);
            }
        });

        std::thread reader_thread([&]() {
            while (!start.load(std::memory_order_acquire))
            {
                std::this_thread::yield();
            }
            can_log::J1939IndexCache cache;
            while (!producers_done.load(std::memory_order_acquire))
            {
                (void)rec.take_live(64);
                can_log::CanJ1939MessagesRequest jq;
                jq.limit = 16;
                (void)can_log::query_j1939_messages(*ring, jq, &cache);
                std::this_thread::yield();
            }
        });

        start.store(true, std::memory_order_release);
        if (round == 5)
        {
            // Exercise concurrent untap() teardown while producers and readers are mid-flight.
            std::this_thread::yield();
            rec.untap();
        }
        prod0.join();
        prod1.join();
        producers_done.store(true, std::memory_order_release);
        controller_thread.join();
        reader_thread.join();
        rec.untap();
        CHECK(!rec.tapped());
    }
}

TEST_CASE(run_can_recorder_out_of_range_net_idx_guarded_in_gated_mode)
{
    const std::array<std::uint8_t, 8> payload_a{0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88};
    const std::array<std::uint8_t, 8> payload_b{0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7, 0xA8};
    const std::array<std::uint8_t, 8> bam_cm{0x20, 14, 0, 2, 0xFF, 0xCA, 0xFE, 0x00};
    const std::uint32_t tp_cm_id = make_j1939_id(7, j1939::kPgnTransportControl.value(), 0x10u, 0xFFu);
    const std::uint16_t max_u16 = std::numeric_limits<std::uint16_t>::max();

    sk::CanFrameEvent untimed{};
    untimed.timestamp = std::chrono::nanoseconds{-1};
    untimed.frame.canId = 0x123u;
    untimed.frame.dlc = 8;
    untimed.frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload_a.data(), payload_a.size());

    // 1. Gated CanRingLog + scenario_begins(true) + live + tp_history:
    //    out-of-range net_idx before, between, and on timestamp ties with valid frames must not
    //    enter ring_staged, increment next_gated_seq, trigger committed_seq == expected_seq,
    //    touch drop counters, or leak into live / TP trackers.
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A"}, CanTapOptions{.live = true, .scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/true);
        rec.scenario_begins(/*gated=*/true);
        rec.live_begins();
        rec.tp_history_begins();

        rec.feed_for_test(1, make_can_event(5, 0x100u, false, payload_b));
        rec.feed_for_test(max_u16, make_can_event(8, tp_cm_id, true, bam_cm));
        rec.feed_for_test(1, untimed);
        rec.feed_for_test(max_u16, untimed);
        rec.feed_for_test(0, make_can_event(10, 0x200u, false, payload_a));
        rec.feed_for_test(1, make_can_event(10, 0x101u, false, payload_b));
        rec.feed_for_test(5, make_can_event(15, tp_cm_id, true, bam_cm));
        rec.feed_for_test(0, make_can_event(20, 0x201u, false, payload_a));
        rec.feed_for_test(1, make_can_event(25, 0x102u, false, payload_b));
        rec.feed_for_test(0, make_can_event(30, 0x202u, false, payload_a));
        rec.feed_for_test(1, make_can_event(40, 0x103u, false, payload_b));
        rec.feed_for_test(0, make_can_event(40, 0x203u, false, payload_a));

        const auto batch = rec.take_scenario_before(SimTime{40ms});
        CHECK_EQ(batch.size(), std::size_t{3});
        for (std::size_t i = 0; i < 3; ++i)
        {
            CHECK_EQ(batch[i].seq, static_cast<std::uint64_t>(i + 1));
            CHECK_EQ(batch[i].net_idx, std::uint16_t{0});
            CHECK_EQ(batch[i].id, static_cast<std::uint32_t>(0x200u + i));
        }

        // Must commit seq 1..3 without triggering committed_seq == expected_seq assertion.
        rec.flush_ring_before(SimTime{40ms});
        rec.release_ring_gating(/*flush_staged=*/true);
        rec.scenario_ends();
        rec.ring_ends();

        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto res = ring->query(q);
        CHECK_EQ(res.items.size(), std::size_t{4});
        for (std::size_t i = 0; i < 4; ++i)
        {
            CHECK_EQ(res.items[i].seq, static_cast<std::uint64_t>(i + 1));
            CHECK_EQ(res.items[i].net_idx, std::uint16_t{0});
            CHECK_EQ(res.items[i].id, static_cast<std::uint32_t>(0x200u + i));
        }
        const auto summary = ring->summary();
        CHECK_EQ(summary.retention.total_frames, std::uint64_t{4});
        CHECK_EQ(summary.retention.untimed_dropped, std::uint64_t{0});

        const auto live = rec.take_live_and_end();
        CHECK_EQ(live.frames.size(), std::size_t{4});
        CHECK(!live.has_drops());
        for (std::size_t i = 0; i < 4; ++i)
        {
            CHECK_EQ(live.frames[i].seq, static_cast<std::uint64_t>(i + 1));
            CHECK_EQ(live.frames[i].net_idx, std::uint16_t{0});
            CHECK_EQ(live.frames[i].id, static_cast<std::uint32_t>(0x200u + i));
        }

        const auto tp_snaps = rec.snapshot_tp_before(SimTime{50ms});
        CHECK_EQ(tp_snaps.size(), std::size_t{1});
        CHECK(tp_snaps[0].session_seqs.empty());
        CHECK_EQ(rec.active_tp_sessions(0), std::size_t{0});
        CHECK_EQ(rec.active_tp_sessions(1), std::size_t{0});
        CHECK_EQ(rec.active_tp_sessions(max_u16), std::size_t{0});
        CHECK(rec.network_name(1).empty());
        CHECK(rec.network_name(max_u16).empty());
        rec.tp_history_ends();
    }

    // 2. Direct gated ring_begins(true) without take_scenario_before() (flushed from ring_staged).
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A"}, CanTapOptions{.ring_log = ring});
        rec.ring_begins(/*gated=*/true);

        rec.feed_for_test(1, make_can_event(10, 0x100u, false, payload_b));
        rec.feed_for_test(0, make_can_event(10, 0x200u, false, payload_a));
        rec.feed_for_test(2, make_can_event(20, 0x101u, false, payload_b));
        rec.feed_for_test(0, make_can_event(20, 0x201u, false, payload_a));

        rec.flush_ring_before(SimTime{30ms});
        rec.ring_ends();

        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto res = ring->query(q);
        CHECK_EQ(res.items.size(), std::size_t{2});
        CHECK_EQ(res.items[0].seq, std::uint64_t{1});
        CHECK_EQ(res.items[0].id, 0x200u);
        CHECK_EQ(res.items[1].seq, std::uint64_t{2});
        CHECK_EQ(res.items[1].id, 0x201u);
    }

    // 3. Gated scenario_begins(true) without ring_log (live=true, scenario=true):
    //    out-of-range net_idx must not enter scenario batch or live consumer.
    {
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A"}, CanTapOptions{.live = true, .scenario = true});
        rec.live_begins();
        rec.scenario_begins(/*gated=*/true);

        rec.feed_for_test(1, make_can_event(10, 0x100u, false, payload_b));
        rec.feed_for_test(0, make_can_event(10, 0x200u, false, payload_a));
        rec.feed_for_test(max_u16, make_can_event(20, 0x101u, false, payload_b));
        rec.feed_for_test(0, make_can_event(20, 0x201u, false, payload_a));

        const auto sc = rec.take_scenario_before(SimTime{30ms});
        CHECK_EQ(sc.size(), std::size_t{2});
        CHECK_EQ(sc[0].seq, std::uint64_t{1});
        CHECK_EQ(sc[0].id, 0x200u);
        CHECK_EQ(sc[1].seq, std::uint64_t{2});
        CHECK_EQ(sc[1].id, 0x201u);

        const auto live = rec.take_live_and_end();
        CHECK_EQ(live.frames.size(), std::size_t{2});
        CHECK_EQ(live.frames[0].id, 0x200u);
        CHECK_EQ(live.frames[1].id, 0x201u);
        CHECK(!live.has_drops());
        rec.scenario_ends();
    }

    // 4. Defensive check: ring_log with fewer networks than recorder networks still prevents
    //    next_gated_seq desync when a net_idx exceeds ring_log->networks().size().
    {
        auto small_ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A", "CAN_B"}, CanTapOptions{.scenario = true, .ring_log = small_ring});
        rec.ring_begins(/*gated=*/true);
        rec.scenario_begins(/*gated=*/true);

        rec.feed_for_test(1, make_can_event(10, 0x100u, false, payload_b));
        rec.feed_for_test(0, make_can_event(20, 0x200u, false, payload_a));

        const auto sc = rec.take_scenario_before(SimTime{30ms});
        CHECK_EQ(sc.size(), std::size_t{1});
        CHECK_EQ(sc[0].seq, std::uint64_t{1});
        CHECK_EQ(sc[0].net_idx, std::uint16_t{0});
        CHECK_EQ(sc[0].id, 0x200u);

        rec.flush_ring_before(SimTime{30ms});
        rec.scenario_ends();
        rec.ring_ends();

        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto res = small_ring->query(q);
        CHECK_EQ(res.items.size(), std::size_t{1});
        CHECK_EQ(res.items[0].seq, std::uint64_t{1});
        CHECK_EQ(res.items[0].id, 0x200u);
    }
}

TEST_CASE(run_can_recorder_out_of_range_net_idx_guarded_in_ungated_live_and_tp_modes)
{
    const std::array<std::uint8_t, 8> payload_a{0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88};
    const std::array<std::uint8_t, 8> payload_b{0xB1, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6, 0xB7, 0xB8};
    const std::array<std::uint8_t, 8> bam_cm{0x20, 14, 0, 2, 0xFF, 0xCA, 0xFE, 0x00};
    const std::uint32_t tp_cm_id = make_j1939_id(7, j1939::kPgnTransportControl.value(), 0x10u, 0xFFu);
    const std::uint16_t max_u16 = std::numeric_limits<std::uint16_t>::max();

    sk::CanFrameEvent untimed{};
    untimed.timestamp = std::chrono::nanoseconds{-1};
    untimed.frame.canId = 0x321u;
    untimed.frame.dlc = 8;
    untimed.frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload_a.data(), payload_a.size());

    // 1. Ungated CanRingLog + scenario_begins(false) + live + tp_history_begins():
    //    out-of-range timed and untimed frames must not leak into scenario_ungated, live,
    //    ring_log, drop counters, or TP trackers.
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A", "CAN_B"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A", "CAN_B"}, CanTapOptions{.live = true, .scenario = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/false);
        rec.scenario_begins(/*gated=*/false);
        rec.live_begins();
        rec.tp_history_begins();

        rec.feed_for_test(0, make_can_event(10, 0x200u, false, payload_a));
        rec.feed_for_test(2, make_can_event(12, 0x100u, false, payload_b));
        rec.feed_for_test(2, make_can_event(14, tp_cm_id, true, bam_cm));
        rec.feed_for_test(max_u16, make_can_event(15, tp_cm_id, true, bam_cm));
        rec.feed_for_test(2, untimed);
        rec.feed_for_test(max_u16, untimed);
        rec.feed_for_test(1, untimed); // valid untimed drop on net_idx=1
        rec.feed_for_test(1, make_can_event(20, 0x201u, false, payload_a));

        const auto sc = rec.take_scenario_before(SimTime{30ms});
        CHECK_EQ(sc.size(), std::size_t{2});
        CHECK_EQ(sc[0].seq, std::uint64_t{1});
        CHECK_EQ(sc[0].net_idx, std::uint16_t{0});
        CHECK_EQ(sc[0].id, 0x200u);
        CHECK_EQ(sc[1].seq, std::uint64_t{2});
        CHECK_EQ(sc[1].net_idx, std::uint16_t{1});
        CHECK_EQ(sc[1].id, 0x201u);

        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto rq = ring->query(q);
        CHECK_EQ(rq.items.size(), std::size_t{2});
        CHECK_EQ(rq.items[0].seq, std::uint64_t{1});
        CHECK_EQ(rq.items[1].seq, std::uint64_t{2});

        const auto summary = ring->summary();
        CHECK_EQ(summary.retention.total_frames, std::uint64_t{2});
        CHECK_EQ(summary.retention.untimed_dropped, std::uint64_t{1});
        CHECK_EQ(summary.can_networks.size(), std::size_t{2});
        CHECK_EQ(summary.can_networks[0].untimed_dropped, std::uint64_t{0});
        CHECK_EQ(summary.can_networks[1].untimed_dropped, std::uint64_t{1});

        const auto live = rec.take_live_and_end();
        CHECK_EQ(live.frames.size(), std::size_t{2});
        CHECK_EQ(live.frames[0].seq, std::uint64_t{1});
        CHECK_EQ(live.frames[1].seq, std::uint64_t{2});
        CHECK_EQ(live.untimed_dropped.size(), std::size_t{2});
        CHECK_EQ(live.untimed_dropped[0], std::uint64_t{0});
        CHECK_EQ(live.untimed_dropped[1], std::uint64_t{1});
        CHECK_EQ(live.queue_dropped[0], std::uint64_t{0});
        CHECK_EQ(live.queue_dropped[1], std::uint64_t{0});

        const auto tp_snaps = rec.snapshot_tp_before(SimTime{30ms});
        CHECK_EQ(tp_snaps.size(), std::size_t{2});
        CHECK(tp_snaps[0].session_seqs.empty());
        CHECK(tp_snaps[1].session_seqs.empty());
        CHECK_EQ(rec.active_tp_sessions(0), std::size_t{0});
        CHECK_EQ(rec.active_tp_sessions(1), std::size_t{0});
        CHECK_EQ(rec.active_tp_sessions(2), std::size_t{0});
        CHECK_EQ(rec.active_tp_sessions(max_u16), std::size_t{0});

        rec.scenario_ends();
        rec.ring_ends();
        rec.tp_history_ends();
    }

    // 2. Live-only consumer (ring_log == nullptr): out-of-range net_idx must not enter live,
    //    must not increment untimed_dropped, and must not evict valid frames from a full ring.
    {
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A"}, CanTapOptions{.live = true, .accept_untimed = false});
        rec.live_begins();

        for (std::size_t i = 0; i < RunCanRecorder::kLiveRingCapacity; ++i)
        {
            rec.feed_for_test(0, make_can_event(static_cast<std::int64_t>(i + 1), 0x300u, false, payload_a));
        }
        // Ring is now full: out-of-range timed and untimed frames must be ignored without evicting
        // any valid frame or mutating queue_dropped / queue_dropped_from / untimed_dropped.
        rec.feed_for_test(1, make_can_event(99999, 0x100u, false, payload_b));
        rec.feed_for_test(max_u16, make_can_event(100000, 0x101u, false, payload_b));
        rec.feed_for_test(1, untimed);
        rec.feed_for_test(max_u16, untimed);

        const auto live = rec.take_live_and_end();
        CHECK_EQ(live.frames.size(), RunCanRecorder::kLiveRingCapacity);
        CHECK(!live.has_drops());
        CHECK_EQ(live.queue_dropped.size(), std::size_t{1});
        CHECK_EQ(live.queue_dropped[0], std::uint64_t{0});
        CHECK(!live.queue_dropped_from[0].has_value());
        CHECK_EQ(live.untimed_dropped[0], std::uint64_t{0});
        CHECK(live.frames.front().at == SimTime{1ms});
        CHECK(live.frames.back().at == SimTime{std::chrono::milliseconds(RunCanRecorder::kLiveRingCapacity)});
    }

    // 3. Live consumer with accept_untimed = true: out-of-range untimed frames must still be ignored.
    {
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A"}, CanTapOptions{.live = true, .accept_untimed = true});
        rec.live_begins();

        rec.feed_for_test(1, untimed);
        rec.feed_for_test(max_u16, untimed);
        rec.feed_for_test(0, untimed);

        const auto live = rec.take_live_and_end();
        CHECK_EQ(live.frames.size(), std::size_t{1});
        CHECK_EQ(live.frames[0].net_idx, std::uint16_t{0});
        CHECK(live.frames[0].untimed());
        CHECK(!live.has_drops());
    }

    // 4. scenario_begins(false) without ring_log + tp_history_begins():
    //    out-of-range frames must not leak into scenario_ungated or TP trackers while valid frames work.
    {
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN_A"}, CanTapOptions{.scenario = true});
        rec.scenario_begins(/*gated=*/false);
        rec.tp_history_begins();

        rec.feed_for_test(1, make_can_event(10, tp_cm_id, true, bam_cm));
        rec.feed_for_test(max_u16, make_can_event(15, 0x100u, false, payload_b));
        rec.feed_for_test(0, make_can_event(20, tp_cm_id, true, bam_cm));

        const auto sc = rec.take_scenario_before(SimTime{30ms});
        CHECK_EQ(sc.size(), std::size_t{1});
        CHECK_EQ(sc[0].net_idx, std::uint16_t{0});
        CHECK_EQ(sc[0].id, tp_cm_id);
        CHECK_EQ(rec.active_tp_sessions(0), std::size_t{1});
        CHECK_EQ(rec.active_tp_sessions(1), std::size_t{0});
        CHECK_EQ(rec.active_tp_sessions(max_u16), std::size_t{0});

        const auto tp_snaps = rec.snapshot_tp_before(SimTime{30ms});
        CHECK_EQ(tp_snaps.size(), std::size_t{1});
        CHECK_EQ(tp_snaps[0].session_seqs.size(), std::size_t{1});

        rec.scenario_ends();
        rec.tp_history_ends();
    }
}
