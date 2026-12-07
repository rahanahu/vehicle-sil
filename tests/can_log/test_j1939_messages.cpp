// SPDX-License-Identifier: MIT
//
// Comprehensive unit tests for C++ J1939 1-message=1-row CAN trace reconstruction, chunk caching,
// context lookback, eviction handling, C ABI v4, and live CanRingLog == saved .canlog parity.
#include "test_harness.hpp"

#include "vehicle_sil/can_log/c_api.h"
#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/can_log/j1939_messages.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <initializer_list>
#include <stdexcept>
#include <string>
#include <thread>
#include <type_traits>
#include <vector>

namespace {

using namespace vehicle_sil;
using namespace vehicle_sil::can_log;

struct TempDir
{
    std::filesystem::path path;
    explicit TempDir(const char* tag)
    {
        static std::atomic<std::uint64_t> counter{0};
        const auto id = counter.fetch_add(1, std::memory_order_relaxed);
        path = std::filesystem::temp_directory_path() /
               ("vsl_j1939_msgs_test_" + std::string(tag) + "_" + std::to_string(id));
        std::filesystem::remove_all(path);
        std::filesystem::create_directories(path);
    }
    ~TempDir()
    {
        std::error_code ec;
        std::filesystem::remove_all(path, ec);
    }
};

SimTime ms(std::int64_t m) noexcept { return SimTime{SimDuration{m * 1'000'000LL}}; }

std::uint32_t j1939_id(std::uint8_t prio, std::uint32_t pgn, std::uint8_t da, std::uint8_t sa) noexcept
{
    const std::uint32_t pf = (pgn >> 8) & 0xFFu;
    const std::uint32_t ps = (pf < 240u) ? da : (pgn & 0xFFu);
    const std::uint32_t dp_edp = (pgn >> 16) & 0x3u;
    return (static_cast<std::uint32_t>(prio & 0x7u) << 26) | (dp_edp << 24) | (pf << 16) | (ps << 8) | sa;
}

std::array<std::uint8_t, 8> make_bam_cm(std::uint16_t size, std::uint8_t pkts, std::uint32_t pgn) noexcept
{
    return {0x20u,
            static_cast<std::uint8_t>(size & 0xFFu),
            static_cast<std::uint8_t>((size >> 8) & 0xFFu),
            pkts,
            0xFFu,
            static_cast<std::uint8_t>(pgn & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 16) & 0xFFu)};
}

std::array<std::uint8_t, 8> make_rts_cm(std::uint16_t size, std::uint8_t pkts, std::uint8_t max_pkts,
                                        std::uint32_t pgn) noexcept
{
    return {0x10u,
            static_cast<std::uint8_t>(size & 0xFFu),
            static_cast<std::uint8_t>((size >> 8) & 0xFFu),
            pkts,
            max_pkts,
            static_cast<std::uint8_t>(pgn & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 16) & 0xFFu)};
}

std::array<std::uint8_t, 8> make_cts_cm(std::uint8_t count, std::uint8_t next_pkt, std::uint32_t pgn) noexcept
{
    return {0x11u,
            count,
            next_pkt,
            0xFFu,
            0xFFu,
            static_cast<std::uint8_t>(pgn & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 16) & 0xFFu)};
}

std::array<std::uint8_t, 8> make_eoma_cm(std::uint16_t size, std::uint8_t pkts, std::uint32_t pgn) noexcept
{
    return {0x13u,
            static_cast<std::uint8_t>(size & 0xFFu),
            static_cast<std::uint8_t>((size >> 8) & 0xFFu),
            pkts,
            0xFFu,
            static_cast<std::uint8_t>(pgn & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 16) & 0xFFu)};
}

std::array<std::uint8_t, 8> make_abort_cm(std::uint8_t reason, std::uint32_t pgn) noexcept
{
    return {0xFFu,
            reason,
            0xFFu,
            0xFFu,
            0xFFu,
            static_cast<std::uint8_t>(pgn & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 8) & 0xFFu),
            static_cast<std::uint8_t>((pgn >> 16) & 0xFFu)};
}

std::array<std::uint8_t, 8> make_dt(std::uint8_t seq, const std::vector<std::uint8_t>& payload) noexcept
{
    std::array<std::uint8_t, 8> out;
    out.fill(0xFFu);
    out[0] = seq;
    const std::size_t off = static_cast<std::size_t>(seq - 1) * 7u;
    for (std::size_t i = 0; i < 7u && off + i < payload.size(); ++i)
    {
        out[1 + i] = payload[off + i];
    }
    return out;
}

void check_messages_equal(const CanJ1939Message& a, const CanJ1939Message& b)
{
    CHECK_EQ(a.first_seq, b.first_seq);
    CHECK_EQ(a.last_seq, b.last_seq);
    CHECK_EQ(a.at_ns, b.at_ns);
    CHECK_EQ(a.started_at_ns, b.started_at_ns);
    CHECK(a.ack_at_ns == b.ack_at_ns);
    CHECK_EQ(a.net_idx, b.net_idx);
    CHECK(a.transport == b.transport);
    CHECK(a.status == b.status);
    CHECK_EQ(a.abort_reason, b.abort_reason);
    CHECK_EQ(a.priority, b.priority);
    CHECK_EQ(a.pgn, b.pgn);
    CHECK_EQ(a.has_pgn, b.has_pgn);
    CHECK_EQ(a.pdu1, b.pdu1);
    CHECK_EQ(a.sa, b.sa);
    CHECK(a.da == b.da);
    CHECK(a.da_kind == b.da_kind);
    CHECK_EQ(a.length, b.length);
    CHECK_EQ(a.expected_length, b.expected_length);
    CHECK_EQ(a.packets_expected, b.packets_expected);
    CHECK_EQ(a.packets_received, b.packets_received);
    CHECK_EQ(a.frame_count, b.frame_count);
    CHECK_EQ(a.retransmit_count, b.retransmit_count);
    CHECK_EQ(a.conflicting_packets, b.conflicting_packets);
    CHECK(a.data == b.data);
}

} // namespace

// 1. Wave-5 20-byte BAM fixture across chunks/pages + cross-bus same-SA isolation + live == replay parity.
TEST_CASE(j1939_wave5_20b_bam_cross_page_cross_bus_and_live_replay_parity)
{
    // Exact Wave-5 20-byte BAM payload (0x10..0x23) and 9 interleaved frames from test_can_log_unit.py:2428-2463.
    std::vector<std::uint8_t> bam_payload(20);
    for (std::size_t i = 0; i < 20; ++i)
    {
        bam_payload[i] = static_cast<std::uint8_t>(0x10u + i);
    }

    // Small chunk target (256 B) + padding frames so BAM announcement (seq 1) and TP.DT packets land on
    // separate chunks, testing chunk-boundary checkpoint carryover.
    CanRingOptions opts;
    opts.max_bytes = 1024 * 1024;
    opts.chunk_target_bytes = kMinCanChunkTargetBytes; // 256 bytes (~10 frames per chunk)
    CanRingLog ring({"CAN1", "CAN2"}, opts);

    auto append_ext = [&](std::int64_t t_ms, std::uint16_t net, std::uint32_t cid,
                          const std::array<std::uint8_t, 8>& data) {
        return ring.append(ms(t_ms), net, cid, true, false, false, 8, data);
    };

    const std::array<std::uint8_t, 8> pad_aa{0xAA, 0xAA, 0xAA, 0xAA, 0xAA, 0xAA, 0xAA, 0xAA};
    const std::array<std::uint8_t, 8> pad_bb{0xBB, 0xBB, 0xBB, 0xBB, 0xBB, 0xBB, 0xBB, 0xBB};
    const std::array<std::uint8_t, 8> pad_cc{0xCC, 0xCC, 0xCC, 0xCC, 0xCC, 0xCC, 0xCC, 0xCC};

    // seq 1 (CAN1): TP.CM BAM (20 B, 3 pkts, PGN 0xFECA, SA 0x21)
    const std::uint64_t seq_bam = append_ext(1, 0, 0x1CECFF21u, make_bam_cm(20, 3, 0xFECA));
    // Interleave 12 same-SA CAN2 single frames so chunk 0 seals BEFORE TP.DT #1!
    for (int i = 0; i < 12; ++i)
    {
        append_ext(2, 1, 0x0CF00421u, pad_aa);
    }
    // CAN2: same-SA decoy orphan TP.DT #1
    const std::uint64_t seq_decoy_dt =
        append_ext(3, 1, 0x1CEBFF21u, {0x01, 0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x00, 0x00});
    // CAN1: TP.DT #1 (on chunk 1!)
    const std::uint64_t seq_dt1 = append_ext(4, 0, 0x1CEBFF21u, make_dt(1, bam_payload));
    for (int i = 0; i < 12; ++i)
    {
        append_ext(5, 1, 0x18FEF121u, pad_bb);
    }
    // CAN1: TP.DT #2 (on chunk 2!)
    const std::uint64_t seq_dt2 = append_ext(6, 0, 0x1CEBFF21u, make_dt(2, bam_payload));
    // CAN2: same-SA decoy TP.CM BAM (9 B, 2 pkts, PGN 0xFEEB) with no DTs -> InProgress at EOF
    const std::uint64_t seq_decoy_bam = append_ext(7, 1, 0x1CECFF21u, make_bam_cm(9, 2, 0xFEEB));
    for (int i = 0; i < 12; ++i)
    {
        append_ext(7, 1, 0x18FEF221u, pad_bb);
    }
    // CAN1: TP.DT #3 (on chunk 3!) -> completes 20 B BAM at 8 ms
    const std::uint64_t seq_dt3 = append_ext(8, 0, 0x1CEBFF21u, make_dt(3, bam_payload));
    append_ext(9, 1, 0x18FEFF21u, pad_cc);

    CHECK(ring.summary().retention.chunk_count >= 4u);

    // Save to .canlog while also testing live ring before close.
    TempDir tmp("wave5_bam");
    const auto log_path = tmp.path / "wave5_bam.canlog";
    ring.close();
    CHECK(ring.write_file(log_path).empty());

    CanLogFileReader reader;
    CHECK(reader.open(log_path).empty());

    J1939IndexCache live_cache;
    J1939IndexCache file_cache;

    // Post-reconstruction search by original PGN 0xFECA (exact & prefix "FEC") -> 1 exact 20-byte row!
    for (const auto& pgn_prefix : std::initializer_list<std::string>{"", "FEC", "0xFECA"})
    {
        CanJ1939MessagesRequest req;
        if (pgn_prefix.empty())
        {
            req.filter.pgns = {0xFECA};
        }
        else
        {
            req.filter.pgn_prefix = pgn_prefix;
        }
        const auto live_res = query_j1939_messages(ring, req, &live_cache);
        const auto file_res = query_j1939_messages(reader, req, &file_cache);
        CHECK_EQ(live_res.items.size(), 1u);
        CHECK_EQ(file_res.items.size(), 1u);
        check_messages_equal(live_res.items[0], file_res.items[0]);

        const auto& m = file_res.items[0];
        CHECK_EQ(m.first_seq, seq_bam);
        CHECK_EQ(m.last_seq, seq_dt3);
        CHECK_EQ(m.at_ns, 8'000'000LL);
        CHECK_EQ(m.started_at_ns, 1'000'000LL);
        CHECK(!m.ack_at_ns.has_value());
        CHECK_EQ(m.net_idx, 0u); // CAN1
        CHECK(m.transport == CanJ1939Transport::Bam);
        CHECK(m.status == CanJ1939MessageStatus::Complete);
        CHECK_EQ(m.pgn, 0xFECAu);
        CHECK(m.has_pgn);
        CHECK(!m.pdu1);
        CHECK_EQ(m.sa, 0x21u);
        CHECK(m.da.has_value() && *m.da == 0xFFu);
        CHECK(m.da_kind == CanDaKind::Global);
        CHECK_EQ(m.length, 20u);
        CHECK_EQ(m.expected_length, 20u);
        CHECK_EQ(m.packets_expected, 3u);
        CHECK_EQ(m.packets_received, 3u);
        CHECK_EQ(m.frame_count, 4u);
        CHECK(m.data == bam_payload);
    }

    // Detail lookup traces exact 4 constituent frames across chunks [seq_bam, seq_dt1, seq_dt2, seq_dt3].
    const auto live_det = get_j1939_message_detail(ring, seq_bam, &live_cache);
    const auto file_det = get_j1939_message_detail(reader, seq_bam, &file_cache);
    CHECK(live_det.found && file_det.found);
    CHECK(!live_det.evicted && !file_det.evicted);
    CHECK(!live_det.partial_frames_evicted && !file_det.partial_frames_evicted);
    check_messages_equal(live_det.message, file_det.message);
    CHECK_EQ(file_det.frames.size(), 4u);
    CHECK_EQ(file_det.frames[0].frame.seq, seq_bam);
    CHECK(file_det.frames[0].role == CanJ1939FrameRole::Bam);
    CHECK(!file_det.frames[0].tp_seq.has_value());
    CHECK_EQ(file_det.frames[1].frame.seq, seq_dt1);
    CHECK(file_det.frames[1].role == CanJ1939FrameRole::Data);
    CHECK(file_det.frames[1].tp_seq == std::optional<std::uint8_t>{1});
    CHECK_EQ(file_det.frames[2].frame.seq, seq_dt2);
    CHECK(file_det.frames[2].tp_seq == std::optional<std::uint8_t>{2});
    CHECK_EQ(file_det.frames[3].frame.seq, seq_dt3);
    CHECK(file_det.frames[3].tp_seq == std::optional<std::uint8_t>{3});

    // CAN2 decoy orphan DT and decoy in-progress BAM are isolated and non-complete with empty data.
    const auto orphan_det = get_j1939_message_detail(reader, seq_decoy_dt, &file_cache);
    CHECK(orphan_det.found);
    CHECK(orphan_det.message.status == CanJ1939MessageStatus::Orphan);
    CHECK_EQ(orphan_det.message.length, 0u);
    CHECK(orphan_det.message.data.empty());
    CHECK(!orphan_det.message.has_pgn);
    CHECK_EQ(orphan_det.frames.size(), 1u);
    CHECK(orphan_det.frames[0].role == CanJ1939FrameRole::OrphanData);

    const auto inprog_det = get_j1939_message_detail(reader, seq_decoy_bam, &file_cache);
    CHECK(inprog_det.found);
    CHECK(inprog_det.message.status == CanJ1939MessageStatus::InProgress);
    CHECK_EQ(inprog_det.message.pgn, 0xFEEBu);
    CHECK_EQ(inprog_det.message.length, 0u);
    CHECK_EQ(inprog_det.message.expected_length, 9u);
    CHECK(inprog_det.message.data.empty());

    // Forward & backward limit=2 paging matches single bulk scan identically (both cached & uncached).
    CanJ1939MessagesRequest bulk_req;
    bulk_req.limit = 500;
    const auto bulk = query_j1939_messages(reader, bulk_req, nullptr);
    const auto bulk_cached = query_j1939_messages(reader, bulk_req, &file_cache);
    CHECK_EQ(bulk.items.size(), bulk_cached.items.size());
    for (std::size_t i = 0; i < bulk.items.size(); ++i)
    {
        check_messages_equal(bulk.items[i], bulk_cached.items[i]);
    }

    std::vector<CanJ1939Message> fwd_all;
    std::optional<std::int64_t> after_at;
    std::optional<std::uint64_t> after_seq;
    while (true)
    {
        CanJ1939MessagesRequest pr;
        pr.direction = CanScanDirection::Forward;
        pr.limit = 2;
        pr.after_at_ns = after_at;
        pr.after_seq = after_seq;
        const auto pg = query_j1939_messages(reader, pr, &file_cache);
        fwd_all.insert(fwd_all.end(), pg.items.begin(), pg.items.end());
        if (!pg.has_more)
        {
            break;
        }
        CHECK(pg.cursor_at_ns.has_value() && pg.cursor_seq.has_value());
        after_at = pg.cursor_at_ns;
        after_seq = pg.cursor_seq;
    }
    CHECK_EQ(fwd_all.size(), bulk.items.size());
    for (std::size_t i = 0; i < bulk.items.size(); ++i)
    {
        check_messages_equal(fwd_all[i], bulk.items[i]);
    }

    std::vector<CanJ1939Message> bwd_all;
    std::optional<std::int64_t> before_at;
    std::optional<std::uint64_t> before_seq;
    while (true)
    {
        CanJ1939MessagesRequest pr;
        pr.direction = CanScanDirection::Backward;
        pr.limit = 2;
        pr.before_at_ns = before_at;
        pr.before_seq = before_seq;
        const auto pg = query_j1939_messages(reader, pr, &file_cache);
        bwd_all.insert(bwd_all.begin(), pg.items.begin(), pg.items.end());
        if (!pg.has_more)
        {
            break;
        }
        CHECK(pg.cursor_at_ns.has_value() && pg.cursor_seq.has_value());
        before_at = pg.cursor_at_ns;
        before_seq = pg.cursor_seq;
    }
    CHECK_EQ(bwd_all.size(), bulk.items.size());
    for (std::size_t i = 0; i < bulk.items.size(); ++i)
    {
        check_messages_equal(bwd_all[i], bulk.items[i]);
    }
}

// 2. Single frames (PDU1 specific/global vs PDU2 no-DA), BAM vs PDU2 DA filter, and non-J1939 skipping.
TEST_CASE(j1939_single_frames_pdu1_pdu2_bam_da_distinction_and_non_j1939_skip)
{
    CanRingLog ring({"CAN0"});
    const std::array<std::uint8_t, 8> d1{1, 2, 3, 4, 5, 6, 7, 8};
    const std::array<std::uint8_t, 8> d2{9, 8, 7, 6, 5, 4, 3, 2};
    const std::array<std::uint8_t, 12> fd_data{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12};

    // Non-J1939 frames: 11-bit standard, RTR, CAN FD -> skipped & counted.
    ring.append(ms(1), 0, 0x123u, false, false, false, 8, d1);
    ring.append(ms(2), 0, 0x18F00400u, true, true, false, 0, {});
    ring.append(ms(3), 0, 0x18F00400u, true, false, true, 12, fd_data);

    // 8-byte PDU1 specific (PGN 0xEF00, DA 0x20, SA 0x10)
    ring.append(ms(10), 0, j1939_id(6, 0xEF00, 0x20, 0x10), true, false, false, 8, d1);
    // 8-byte PDU1 global (PGN 0xEA00, DA 0xFF, SA 0x10)
    ring.append(ms(11), 0, j1939_id(6, 0xEA00, 0xFF, 0x10), true, false, false, 3, std::span(d1).subspan(0, 3));
    // 8-byte PDU2 (PGN 0xF004, no DA field, SA 0x10)
    ring.append(ms(12), 0, j1939_id(3, 0xF004, 0x00, 0x10), true, false, false, 8, d2);
    // 9-byte BAM (original PGN 0xFECA is PDU2, but BAM broadcast has da=0xFF, da_kind=Global!)
    std::vector<std::uint8_t> bam9{1, 2, 3, 4, 5, 6, 7, 8, 9};
    ring.append(ms(20), 0, j1939_id(7, 0xEC00, 0xFF, 0x10), true, false, false, 8, make_bam_cm(9, 2, 0xFECA));
    ring.append(ms(25), 0, j1939_id(7, 0xEB00, 0xFF, 0x10), true, false, false, 8, make_dt(1, bam9));
    ring.append(ms(30), 0, j1939_id(7, 0xEB00, 0xFF, 0x10), true, false, false, 8, make_dt(2, bam9));
    ring.close();

    const auto all = query_j1939_messages(ring, {});
    CHECK_EQ(all.skipped_non_j1939_frames, 3u);
    CHECK_EQ(all.items.size(), 4u);

    CHECK(all.items[0].pdu1 && all.items[0].da == std::optional<std::uint8_t>{0x20} &&
          all.items[0].da_kind == CanDaKind::Specific);
    CHECK(all.items[1].pdu1 && all.items[1].da == std::optional<std::uint8_t>{0xFF} &&
          all.items[1].da_kind == CanDaKind::Global && all.items[1].length == 3u);
    CHECK(!all.items[2].pdu1 && !all.items[2].da.has_value() && all.items[2].da_kind == CanDaKind::None);
    CHECK(all.items[3].transport == CanJ1939Transport::Bam && !all.items[3].pdu1 &&
          all.items[3].da == std::optional<std::uint8_t>{0xFF} && all.items[3].da_kind == CanDaKind::Global);

    // Filter da_kind=None returns ONLY PDU2 single frame (NOT BAM!).
    CanJ1939MessagesRequest req_none;
    req_none.filter.da_kind = CanDaKind::None;
    const auto r_none = query_j1939_messages(ring, req_none);
    CHECK_EQ(r_none.items.size(), 1u);
    CHECK_EQ(r_none.items[0].pgn, 0xF004u);

    // Filter da_kind=Global returns PDU1 global single frame + BAM.
    CanJ1939MessagesRequest req_global;
    req_global.filter.da_kind = CanDaKind::Global;
    const auto r_global = query_j1939_messages(ring, req_global);
    CHECK_EQ(r_global.items.size(), 2u);
    CHECK_EQ(r_global.items[0].pgn, 0xEA00u);
    CHECK_EQ(r_global.items[1].pgn, 0xFECAu);
}

// 3. RTS/CTS before & after ACK, at_ns != ack_at_ns, intervening frame ordering, to_ns lookahead,
//    reverse-direction CTS/EOMA, retransmissions, and conflicting packet detection.
TEST_CASE(j1939_rts_cts_ack_time_retransmits_conflict_and_to_ns_lookahead)
{
    std::vector<std::uint8_t> msg(20);
    for (std::size_t i = 0; i < 20; ++i)
    {
        msg[i] = static_cast<std::uint8_t>(0x30u + i);
    }

    CanRingLog ring({"BUS0"});
    // RTS at 10ms (SA 0x10 -> DA 0x20, PGN 0xEF00)
    const auto seq_rts = ring.append(ms(10), 0, j1939_id(5, 0xEC00, 0x20, 0x10), true, false, false, 8,
                                     make_rts_cm(20, 3, 3, 0xEF00));
    // Reverse CTS at 12ms (SA 0x20 -> DA 0x10)
    const auto seq_cts1 =
        ring.append(ms(12), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_cts_cm(3, 1, 0xEF00));
    // DT1 at 14ms, DT3 at 16ms (packet 2 missed!)
    const auto seq_dt1 = ring.append(ms(14), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(1, msg));
    const auto seq_dt3 = ring.append(ms(16), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(3, msg));
    // Reverse CTS requesting retransmission of pkts 2..3 at 18ms
    const auto seq_cts2 =
        ring.append(ms(18), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_cts_cm(2, 2, 0xEF00));
    // Retransmitted DT2 at 20ms, retransmitted DT3 at 22ms (with conflicting byte!)
    const auto seq_dt2 = ring.append(ms(20), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(2, msg));
    auto bad_dt3 = make_dt(3, msg);
    bad_dt3[1] ^= 0xFFu;
    const auto seq_dt3_dup = ring.append(ms(22), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, bad_dt3);
    // Intervening single frame at 25ms (between DT3=22ms and EOMA=30ms!)
    const std::array<std::uint8_t, 8> sf{1, 2, 3, 4, 5, 6, 7, 8};
    const auto seq_sf = ring.append(ms(25), 0, j1939_id(6, 0xF004, 0x00, 0x01), true, false, false, 8, sf);

    // BEFORE EOMA arrives: live ring shows RTS/CTS as InProgress (NEVER Complete!) with empty data.
    {
        const auto pre = query_j1939_messages(ring, {});
        CHECK_EQ(pre.items.size(), 2u);
        const auto it = std::find_if(pre.items.begin(), pre.items.end(),
                                     [&](const CanJ1939Message& m) { return m.first_seq == seq_rts; });
        CHECK(it != pre.items.end());
        CHECK(it->status == CanJ1939MessageStatus::InProgress);
        CHECK(it->data.empty());
        CHECK_EQ(it->length, 0u);
        CHECK_EQ(it->expected_length, 20u);
    }

    // Reverse EOMA at 30ms -> completes RTS/CTS with SniffedTransfer::time = 22ms, ack_at_ns = 30ms!
    const auto seq_eoma =
        ring.append(ms(30), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_eoma_cm(20, 3, 0xEF00));
    ring.close();

    // Canonical order: RTS/CTS (at_ns=22ms) appears BEFORE single frame (at_ns=25ms)!
    const auto post = query_j1939_messages(ring, {});
    CHECK_EQ(post.items.size(), 2u);
    CHECK_EQ(post.items[0].first_seq, seq_rts);
    CHECK_EQ(post.items[0].at_ns, 22'000'000LL);
    CHECK(post.items[0].ack_at_ns == std::optional<std::int64_t>{30'000'000LL});
    CHECK_EQ(post.items[0].started_at_ns, 10'000'000LL);
    CHECK(post.items[0].status == CanJ1939MessageStatus::Complete);
    CHECK(post.items[0].transport == CanJ1939Transport::RtsCts);
    CHECK_EQ(post.items[0].priority, 5u);
    CHECK_EQ(post.items[0].conflicting_packets, 1u);
    CHECK_EQ(post.items[0].retransmit_count, 2u); // cts2 + dt3_dup
    CHECK(post.items[0].data == msg);             // sniffer keeps first copy
    CHECK_EQ(post.items[1].first_seq, seq_sf);
    CHECK_EQ(post.items[1].at_ns, 25'000'000LL);

    // Bounded to_ns lookahead: querying to_ns=25ms still resolves the 22ms RTS/CTS as Complete!
    CanJ1939MessagesRequest lookahead_req;
    lookahead_req.filter.to_ns = 25'000'000LL;
    const auto la = query_j1939_messages(ring, lookahead_req);
    CHECK_EQ(la.items.size(), 2u);
    CHECK(la.items[0].status == CanJ1939MessageStatus::Complete);
    CHECK_EQ(la.items[0].at_ns, 22'000'000LL);
    CHECK(la.items[0].ack_at_ns == std::optional<std::int64_t>{30'000'000LL});

    // Detail traces all 8 constituent frames in exact recorded order (including reverse CTS/EOMA & retransmits).
    const auto det = get_j1939_message_detail(ring, seq_rts);
    CHECK(det.found);
    CHECK_EQ(det.frames.size(), 8u);
    const std::vector<std::uint64_t> expected_seqs{
        seq_rts, seq_cts1, seq_dt1, seq_dt3, seq_cts2, seq_dt2, seq_dt3_dup, seq_eoma};
    for (std::size_t i = 0; i < expected_seqs.size(); ++i)
    {
        CHECK_EQ(det.frames[i].frame.seq, expected_seqs[i]);
    }
    CHECK(det.frames[0].role == CanJ1939FrameRole::Rts && !det.frames[0].from_responder);
    CHECK(det.frames[1].role == CanJ1939FrameRole::Cts && det.frames[1].from_responder && !det.frames[1].retransmit);
    CHECK(det.frames[4].role == CanJ1939FrameRole::Cts && det.frames[4].from_responder && det.frames[4].retransmit);
    CHECK(det.frames[6].role == CanJ1939FrameRole::Data && det.frames[6].retransmit && det.frames[6].conflicting);
    CHECK(det.frames[7].role == CanJ1939FrameRole::EndOfMsgAck && det.frames[7].from_responder);
}

// 4. All non-complete statuses: Incomplete, AbortedBySender, AbortedByReceiver, TimedOut, Replaced, Lost, Refused.
TEST_CASE(j1939_all_non_complete_statuses_never_complete_and_have_empty_payload)
{
    std::vector<std::uint8_t> p20(20, 0x5Au);
    CanRingLog ring({"CAN0"});

    // (a) Lost BAM: 20-byte broadcast losing packet #2 (gets pkt 1 then pkt 3)
    const auto s_lost = ring.append(ms(10), 0, j1939_id(7, 0xEC00, 0xFF, 0x11), true, false, false, 8,
                                    make_bam_cm(20, 3, 0xFECA));
    ring.append(ms(20), 0, j1939_id(7, 0xEB00, 0xFF, 0x11), true, false, false, 8, make_dt(1, p20));
    ring.append(ms(30), 0, j1939_id(7, 0xEB00, 0xFF, 0x11), true, false, false, 8, make_dt(3, p20));

    // (b) AbortedByReceiver (reason=2)
    const auto s_abr = ring.append(ms(100), 0, j1939_id(7, 0xEC00, 0x20, 0x12), true, false, false, 8,
                                   make_rts_cm(20, 3, 3, 0xEF00));
    ring.append(ms(110), 0, j1939_id(7, 0xEC00, 0x12, 0x20), true, false, false, 8, make_abort_cm(2, 0xEF00));

    // (c) AbortedBySender (reason=3)
    const auto s_abs = ring.append(ms(200), 0, j1939_id(7, 0xEC00, 0x20, 0x13), true, false, false, 8,
                                   make_rts_cm(20, 3, 3, 0xEF00));
    ring.append(ms(210), 0, j1939_id(7, 0xEC00, 0x20, 0x13), true, false, false, 8, make_abort_cm(3, 0xEF00));

    // (d) Replaced BAM (second BAM from SA 0x14 replaces first)
    const auto s_rep = ring.append(ms(300), 0, j1939_id(7, 0xEC00, 0xFF, 0x14), true, false, false, 8,
                                   make_bam_cm(20, 3, 0xFECA));
    const auto s_rep2 = ring.append(ms(310), 0, j1939_id(7, 0xEC00, 0xFF, 0x14), true, false, false, 8,
                                    make_bam_cm(9, 2, 0xFEEB));
    ring.append(ms(320), 0, j1939_id(7, 0xEB00, 0xFF, 0x14), true, false, false, 8, make_dt(1, p20));
    ring.append(ms(330), 0, j1939_id(7, 0xEB00, 0xFF, 0x14), true, false, false, 8, make_dt(2, p20));

    // (e) Incomplete RTS/CTS (EOMA received while packets missing, then time advances)
    const auto s_inc = ring.append(ms(400), 0, j1939_id(7, 0xEC00, 0x20, 0x15), true, false, false, 8,
                                   make_rts_cm(20, 3, 3, 0xEF00));
    ring.append(ms(410), 0, j1939_id(7, 0xEB00, 0x20, 0x15), true, false, false, 8, make_dt(1, p20));
    ring.append(ms(420), 0, j1939_id(7, 0xEC00, 0x15, 0x20), true, false, false, 8, make_eoma_cm(20, 3, 0xEF00));

    // (f) Refused (single-frame-only PGN 0xEA00 sent via BAM)
    const auto s_ref = ring.append(ms(500), 0, j1939_id(7, 0xEC00, 0xFF, 0x16), true, false, false, 8,
                                   make_bam_cm(9, 2, 0xEA00));
    ring.append(ms(510), 0, j1939_id(7, 0xEB00, 0xFF, 0x16), true, false, false, 8, make_dt(1, p20));
    ring.append(ms(520), 0, j1939_id(7, 0xEB00, 0xFF, 0x16), true, false, false, 8, make_dt(2, p20));

    // (g) TimedOut RTS/CTS (RTS at 600ms, silence until 3000ms > 1250+250ms)
    const auto s_to = ring.append(ms(600), 0, j1939_id(7, 0xEC00, 0x20, 0x17), true, false, false, 8,
                                  make_rts_cm(20, 3, 3, 0xEF00));
    // Trigger clock advance at 3000ms via an unrelated single frame
    const std::array<std::uint8_t, 8> dummy{};
    ring.append(ms(3000), 0, j1939_id(6, 0xF004, 0x00, 0x99), true, false, false, 8, dummy);
    ring.close();

    const auto res = query_j1939_messages(ring, {});
    auto find_seq = [&](std::uint64_t seq) -> const CanJ1939Message& {
        const auto it = std::find_if(res.items.begin(), res.items.end(),
                                     [seq](const CanJ1939Message& m) { return m.first_seq == seq; });
        CHECK(it != res.items.end());
        return *it;
    };

    const auto& m_lost = find_seq(s_lost);
    CHECK(m_lost.status == CanJ1939MessageStatus::Lost && m_lost.data.empty() && m_lost.length == 0u);
    CHECK_EQ(m_lost.frame_count, 3u);

    const auto& m_abr = find_seq(s_abr);
    CHECK(m_abr.status == CanJ1939MessageStatus::AbortedByReceiver && m_abr.abort_reason == 2u && m_abr.data.empty());

    const auto& m_abs = find_seq(s_abs);
    CHECK(m_abs.status == CanJ1939MessageStatus::AbortedBySender && m_abs.abort_reason == 3u && m_abs.data.empty());

    const auto& m_rep = find_seq(s_rep);
    CHECK(m_rep.status == CanJ1939MessageStatus::Replaced && m_rep.data.empty());
    const auto& m_rep2 = find_seq(s_rep2);
    CHECK(m_rep2.status == CanJ1939MessageStatus::Complete && m_rep2.length == 9u);

    const auto& m_inc = find_seq(s_inc);
    CHECK(m_inc.status == CanJ1939MessageStatus::Incomplete && m_inc.data.empty() &&
          m_inc.ack_at_ns == std::optional<std::int64_t>{420'000'000LL});

    const auto& m_ref = find_seq(s_ref);
    CHECK(m_ref.status == CanJ1939MessageStatus::Refused && m_ref.data.empty());

    const auto& m_to = find_seq(s_to);
    CHECK(m_to.status == CanJ1939MessageStatus::TimedOut && m_to.data.empty() &&
          m_to.at_ns == 1'850'000'000LL); // 600ms + 1250ms timeout
}

// 5. Context lookback on mid-transfer seek (retained -> Complete; ring-evicted -> Evicted, never Complete).
TEST_CASE(j1939_seek_lookback_and_ring_eviction_never_complete)
{
    std::vector<std::uint8_t> p20(20);
    for (std::size_t i = 0; i < 20; ++i)
    {
        p20[i] = static_cast<std::uint8_t>(0xA0u + i);
    }

    // Part A: Retained log where BAM starts in chunk 0 (10ms) and completes in chunk 2 (40ms);
    // seeking directly to from_ns=35ms (cold cache) must look back to chunk 0 and emit Complete!
    {
        CanRingOptions opts;
        opts.max_bytes = 1024 * 1024;
        opts.chunk_target_bytes = kMinCanChunkTargetBytes;
        CanRingLog ring({"CAN0"}, opts);
        const std::array<std::uint8_t, 8> sf{1, 2, 3, 4, 5, 6, 7, 8};

        const auto s_bam = ring.append(ms(10), 0, j1939_id(7, 0xEC00, 0xFF, 0x21), true, false, false, 8,
                                       make_bam_cm(20, 3, 0xFECA));
        for (int i = 0; i < 15; ++i)
        {
            ring.append(ms(15), 0, j1939_id(6, 0xF004, 0x00, 0x01), true, false, false, 8, sf);
        }
        ring.append(ms(20), 0, j1939_id(7, 0xEB00, 0xFF, 0x21), true, false, false, 8, make_dt(1, p20));
        ring.append(ms(30), 0, j1939_id(7, 0xEB00, 0xFF, 0x21), true, false, false, 8, make_dt(2, p20));
        for (int i = 0; i < 15; ++i)
        {
            ring.append(ms(32), 0, j1939_id(6, 0xF004, 0x00, 0x01), true, false, false, 8, sf);
        }
        ring.append(ms(40), 0, j1939_id(7, 0xEB00, 0xFF, 0x21), true, false, false, 8, make_dt(3, p20));
        ring.close();

        CanJ1939MessagesRequest req;
        req.filter.from_ns = 35'000'000LL;
        req.filter.pgns = {0xFECA};
        J1939IndexCache cold_cache;
        const auto res = query_j1939_messages(ring, req, &cold_cache);
        CHECK_EQ(res.items.size(), 1u);
        CHECK(res.items[0].status == CanJ1939MessageStatus::Complete);
        CHECK_EQ(res.items[0].first_seq, s_bam);
        CHECK(res.items[0].data == p20);
    }

    // Part B: Ring eviction drops the RTS announcement; retained chunks contain DT #2, DT #3, and EOMA.
    // Must group into 1 Evicted row (with all 3 constituent frames) and NEVER mark Complete!
    {
        CanRingOptions opts;
        opts.max_bytes = kMinCanMaxBytes; // 64 KiB
        opts.chunk_target_bytes = kMinCanChunkTargetBytes;
        CanRingLog ring({"CAN0"}, opts);

        // Start an RTS/CTS at 10ms, then push enough filler frames to evict the RTS chunk while
        // keeping the trailing DT #2, DT #3, and EOMA within kMaxTpWindowNs of oldest_at_ns.
        ring.append(ms(10), 0, j1939_id(7, 0xEC00, 0x20, 0x33), true, false, false, 8, make_rts_cm(20, 3, 3, 0xEF00));
        ring.append(ms(11), 0, j1939_id(7, 0xEB00, 0x20, 0x33), true, false, false, 8, make_dt(1, p20));

        // Append ~2500 filler frames at 12..100ms (>64 KiB) so the earliest chunks (containing RTS & DT1) evict!
        const std::array<std::uint8_t, 8> filler{0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88};
        for (int i = 0; i < 2500; ++i)
        {
            ring.append(ms(12 + (i / 30)), 0, j1939_id(6, 0xF004, 0x00, 0x01), true, false, false, 8, filler);
        }
        CHECK(ring.summary().retention.dropped_frames > 0u);
        CHECK(ring.summary().retention.oldest_seq > 2u);

        // Now trailing DT #2, DT #3, and EOMA arrive!
        const auto s_dt2 = ring.append(ms(120), 0, j1939_id(7, 0xEB00, 0x20, 0x33), true, false, false, 8,
                                       make_dt(2, p20));
        const auto s_dt3 = ring.append(ms(125), 0, j1939_id(7, 0xEB00, 0x20, 0x33), true, false, false, 8,
                                       make_dt(3, p20));
        const auto s_eoma = ring.append(ms(130), 0, j1939_id(7, 0xEC00, 0x33, 0x20), true, false, false, 8,
                                        make_eoma_cm(20, 3, 0xEF00));
        ring.close();

        CanJ1939MessagesRequest req;
        req.filter.sas = {0x33};
        const auto res = query_j1939_messages(ring, req);
        CHECK_EQ(res.items.size(), 1u);
        const auto& m = res.items[0];
        CHECK(m.status == CanJ1939MessageStatus::Evicted);
        CHECK(m.status != CanJ1939MessageStatus::Complete);
        CHECK(m.data.empty());
        CHECK_EQ(m.length, 0u);
        CHECK_EQ(m.first_seq, s_dt2);
        CHECK_EQ(m.last_seq, s_eoma);
        CHECK_EQ(m.frame_count, 3u);
        CHECK_EQ(m.pgn, 0xEF00u); // learned from orphan EOMA
        CHECK(m.ack_at_ns == std::optional<std::int64_t>{130'000'000LL});

        const auto det = get_j1939_message_detail(ring, s_dt2);
        CHECK(det.found);
        CHECK_EQ(det.frames.size(), 3u);
        CHECK_EQ(det.frames[0].frame.seq, s_dt2);
        CHECK_EQ(det.frames[1].frame.seq, s_dt3);
        CHECK_EQ(det.frames[2].frame.seq, s_eoma);

        // Asking for an evicted first_seq (1) reports evicted=true, found=false.
        const auto evicted_det = get_j1939_message_detail(ring, 1);
        CHECK(!evicted_det.found);
        CHECK(evicted_det.evicted);
    }
}

// 6. PGN prefix 3-rule matcher edge cases, Run isolation, and C ABI v4 + concurrent thread safety.
TEST_CASE(j1939_pgn_prefix_rules_run_isolation_and_c_abi_v4_concurrency)
{
    // Exact 3-rule matchesJ1939Pgn edge cases
    CHECK(match_j1939_pgn_prefix(0xFECA, ""));
    CHECK(match_j1939_pgn_prefix(0xFECA, "  0xFE "));
    CHECK(match_j1939_pgn_prefix(0xFECA, "fe"));
    CHECK(match_j1939_pgn_prefix(0x0FE5, "FE")); // unpadded "FE5" starts with "FE"
    CHECK(match_j1939_pgn_prefix(0x00FE, "FE")); // exact numeric match
    CHECK(!match_j1939_pgn_prefix(0x1FE00, "FE"));
    CHECK(match_j1939_pgn_prefix(0x00FE, "00FE"));
    CHECK(!match_j1939_pgn_prefix(0xFE00, "00FE"));
    CHECK(match_j1939_pgn_prefix(0x0F12, "0F"));
    CHECK(match_j1939_pgn_prefix(0x000F, "0F"));
    CHECK(match_j1939_pgn_prefix(0x1F004, "1F"));
    CHECK(match_j1939_pgn_prefix(0x1F004, "0x1F004"));
    CHECK(!match_j1939_pgn_prefix(0xFECA, "ZZZZ"));
    CHECK(!match_j1939_pgn_prefix(0xFECA, "123456789"));

    // Two independent Runs with identical SA/PGN/bus must remain strictly isolated.
    std::vector<std::uint8_t> pA(20, 0x11u);
    std::vector<std::uint8_t> pB(20, 0x22u);
    CanRingLog runA({"CAN0"});
    CanRingLog runB({"CAN0"});
    runA.append(ms(1), 0, 0x1CECFF21u, true, false, false, 8, make_bam_cm(20, 3, 0xFECA));
    runA.append(ms(2), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(1, pA));
    runA.append(ms(3), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(2, pA));
    runA.append(ms(4), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(3, pA));
    runA.close();

    runB.append(ms(1), 0, 0x1CECFF21u, true, false, false, 8, make_bam_cm(20, 3, 0xFECA));
    runB.append(ms(2), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(1, pB));
    runB.append(ms(3), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(2, pB));
    runB.append(ms(4), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(3, pB));
    runB.close();

    TempDir tmp("c_abi_v4");
    const auto pathA = tmp.path / "runA.canlog";
    const auto pathB = tmp.path / "runB.canlog";
    CHECK(runA.write_file(pathA).empty());
    CHECK(runB.write_file(pathB).empty());

    vsl_can_log_reader* rA = nullptr;
    vsl_can_log_reader* rB = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&rA), VSL_CAN_LOG_OK);
    CHECK_EQ(vsl_can_log_reader_create(&rB), VSL_CAN_LOG_OK);
    CHECK_EQ(vsl_can_log_reader_open(rA, pathA.string().c_str()), VSL_CAN_LOG_OK);
    CHECK_EQ(vsl_can_log_reader_open(rB, pathB.string().c_str()), VSL_CAN_LOG_OK);

    // Concurrent multithread C ABI reads against shared cached reader handles (TSan-safe).
    std::atomic<int> failures{0};
    auto worker = [&](vsl_can_log_reader* r, std::uint8_t expected_byte) {
        for (int iter = 0; iter < 16; ++iter)
        {
            vsl_can_j1939_messages_request req{};
            req.pgn_prefix = "FEC";
            req.da_kind = VSL_CAN_DA_KIND_GLOBAL;
            req.direction = VSL_CAN_DIRECTION_FORWARD;
            req.limit = 50;
            vsl_can_j1939_messages_result res{};
            if (vsl_can_log_reader_j1939_messages(r, &req, &res) != VSL_CAN_LOG_OK || res.item_count != 1u ||
                res.items[0].length != 20u || res.items[0].data == nullptr || res.items[0].data[0] != expected_byte)
            {
                ++failures;
            }
            vsl_can_log_j1939_messages_result_free(&res);

            vsl_can_j1939_message_detail_result det{};
            if (vsl_can_log_reader_j1939_message_detail(r, 1, &det) != VSL_CAN_LOG_OK || det.found != 1u ||
                det.frame_count != 4u || det.message.data == nullptr || det.message.data[19] != expected_byte)
            {
                ++failures;
            }
            vsl_can_log_j1939_message_detail_result_free(&det);
        }
    };

    std::vector<std::thread> threads;
    for (int t = 0; t < 4; ++t)
    {
        threads.emplace_back(worker, rA, 0x11u);
        threads.emplace_back(worker, rB, 0x22u);
    }
    for (auto& th : threads)
    {
        th.join();
    }
    CHECK_EQ(failures.load(), 0);

    vsl_can_log_reader_destroy(rA);
    vsl_can_log_reader_destroy(rB);
}

// 7. Regression for B1: bounded scan_limit_chunks (default 64 & 1) forward/backward monotonicity,
//    53-bit JS-safe cursors (never UINT64_MAX), equal-timestamp chunk splits, and active RTS/CTS.
TEST_CASE(j1939_bounded_scan_limit_pagination_monotonicity_and_active_rts_preservation)
{
    constexpr std::uint64_t kJsMaxSafe = (std::uint64_t{1} << 53) - 1u;

    auto assert_full_pagination = [&](const CanRingLog& ring, std::uint32_t limit, std::uint32_t scan_limit,
                                      CanScanDirection dir) {
        CanJ1939MessagesRequest gt_req;
        gt_req.allow_unbounded = true;
        gt_req.limit = 10000;
        gt_req.scan_limit_chunks = 0;
        const auto gt = query_j1939_messages(ring, gt_req);

        J1939IndexCache cache;
        std::vector<CanJ1939Message> paged;
        std::optional<std::int64_t> cur_at;
        std::optional<std::uint64_t> cur_seq;

        int hops = 0;
        while (true)
        {
            ++hops;
            CHECK(hops <= 500);
            CanJ1939MessagesRequest req;
            req.direction = dir;
            req.limit = limit;
            req.scan_limit_chunks = scan_limit;
            if (dir == CanScanDirection::Forward)
            {
                req.after_at_ns = cur_at;
                req.after_seq = cur_seq;
            }
            else
            {
                req.before_at_ns = cur_at;
                req.before_seq = cur_seq;
            }
            const auto page = query_j1939_messages(ring, req, &cache);
            if (dir == CanScanDirection::Forward)
            {
                paged.insert(paged.end(), page.items.begin(), page.items.end());
            }
            else
            {
                paged.insert(paged.begin(), page.items.begin(), page.items.end());
            }
            if (!page.has_more)
            {
                break;
            }
            CHECK(page.cursor_at_ns.has_value());
            CHECK(page.cursor_seq.has_value());
            CHECK(*page.cursor_seq <= kJsMaxSafe);
            if (cur_at.has_value() && cur_seq.has_value())
            {
                if (dir == CanScanDirection::Forward)
                {
                    CHECK((*page.cursor_at_ns > *cur_at) ||
                          (*page.cursor_at_ns == *cur_at && *page.cursor_seq > *cur_seq));
                }
                else
                {
                    CHECK((*page.cursor_at_ns < *cur_at) ||
                          (*page.cursor_at_ns == *cur_at && *page.cursor_seq < *cur_seq));
                }
            }
            cur_at = page.cursor_at_ns;
            cur_seq = page.cursor_seq;
        }

        CHECK_EQ(paged.size(), gt.items.size());
        for (std::size_t i = 0; i < gt.items.size(); ++i)
        {
            CHECK_EQ(paged[i].first_seq, gt.items[i].first_seq);
            CHECK_EQ(paged[i].at_ns, gt.items[i].at_ns);
            CHECK(paged[i].status == gt.items[i].status);
            CHECK(paged[i].data == gt.items[i].data);
        }
    };

    // Part A: Dense 80-chunk log (800 single frames + 20B BAM inside < 1500 ms), default scan_limit=64.
    {
        CanRingOptions opts;
        opts.max_bytes = 2 * 1024 * 1024;
        opts.chunk_target_bytes = kMinCanChunkTargetBytes; // 256 B -> ~80+ chunks
        CanRingLog ring({"CAN0"}, opts);

        std::vector<std::uint8_t> p20(20);
        for (std::size_t i = 0; i < 20; ++i)
        {
            p20[i] = static_cast<std::uint8_t>(0x10 + i);
        }
        const std::array<std::uint8_t, 8> sf{1, 2, 3, 4, 5, 6, 7, 8};
        for (int i = 0; i < 800; ++i)
        {
            ring.append(ms(1 + i), 0, j1939_id(6, 0xF004, 0x00, static_cast<std::uint8_t>(0x10 + (i % 5))), true,
                        false, false, 8, sf);
            if (i == 400)
            {
                ring.append(ms(401), 0, 0x1CECFF21u, true, false, false, 8, make_bam_cm(20, 3, 0xFECA));
                ring.append(ms(402), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(1, p20));
                ring.append(ms(403), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(2, p20));
                ring.append(ms(404), 0, 0x1CEBFF21u, true, false, false, 8, make_dt(3, p20));
            }
        }
        ring.close();
        CHECK(ring.summary().retention.chunk_count > 64u);

        assert_full_pagination(ring, 50, kDefaultCanScanLimitChunks, CanScanDirection::Backward);
        assert_full_pagination(ring, 50, kDefaultCanScanLimitChunks, CanScanDirection::Forward);
    }

    // Part B: scan_limit_chunks=1 across multi-chunk RTS/CTS + intervening single frames + equal-timestamp split.
    {
        CanRingOptions opts;
        opts.max_bytes = 2 * 1024 * 1024;
        opts.chunk_target_bytes = kMinCanChunkTargetBytes;
        CanRingLog ring({"CAN0"}, opts);

        std::vector<std::uint8_t> p20(20, 0x5Au);
        const std::array<std::uint8_t, 8> sf{9, 8, 7, 6, 5, 4, 3, 2};

        ring.append(ms(10), 0, j1939_id(7, 0xEC00, 0x20, 0x10), true, false, false, 8,
                    make_rts_cm(20, 3, 3, 0xEF00));
        ring.append(ms(11), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_cts_cm(3, 1, 0xEF00));
        ring.append(ms(12), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(1, p20));
        ring.append(ms(13), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(2, p20));
        ring.append(ms(14), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(3, p20));
        // Intervening single frames at 15..49ms (including equal-timestamp cluster at 30ms spanning chunks!)
        for (int i = 0; i < 15; ++i)
        {
            ring.append(ms(15 + i), 0, j1939_id(6, 0xF004, 0x00, 0x33), true, false, false, 8, sf);
        }
        for (int i = 0; i < 15; ++i)
        {
            ring.append(ms(30), 0, j1939_id(6, 0xF005, 0x00, 0x34), true, false, false, 8, sf);
        }
        for (int i = 0; i < 10; ++i)
        {
            ring.append(ms(40 + i), 0, j1939_id(6, 0xF004, 0x00, 0x35), true, false, false, 8, sf);
        }
        // EOMA arrives in a later chunk at 50ms while SniffedTransfer::time is 14ms!
        ring.append(ms(50), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_eoma_cm(20, 3, 0xEF00));
        ring.close();
        CHECK(ring.summary().retention.chunk_count >= 4u);

        assert_full_pagination(ring, 500, 1, CanScanDirection::Forward);
        assert_full_pagination(ring, 500, 1, CanScanDirection::Backward);
        assert_full_pagination(ring, 3, 1, CanScanDirection::Forward);
        assert_full_pagination(ring, 3, 1, CanScanDirection::Backward);
    }
}

// 8. Regression for B2: dynamic TP continuation past `to_ns`/`before_at_ns` for multi-second
//    CTS(0)-held RTS/CTS, quiet-gap orphan expiration, and silence-gap `[from_ns, to_ns]` windows.
TEST_CASE(j1939_dynamic_tp_continuation_cts_hold_and_silence_gap_window)
{
    std::vector<std::uint8_t> p20(20);
    for (std::size_t i = 0; i < 20; ++i)
    {
        p20[i] = static_cast<std::uint8_t>(0x30 + i);
    }
    const std::array<std::uint8_t, 8> sf{1, 2, 3, 4, 5, 6, 7, 8};

    // Part A: Multi-second CTS(0)-held RTS/CTS (last DT at 100ms, CTS(0) at 1000ms, EOMA at 1800ms > 150ms + 1500ms).
    {
        CanRingOptions opts;
        opts.chunk_target_bytes = kMinCanChunkTargetBytes;
        CanRingLog ring({"CAN0"}, opts);

        const auto s_rts = ring.append(ms(10), 0, j1939_id(7, 0xEC00, 0x20, 0x10), true, false, false, 8,
                                       make_rts_cm(20, 3, 3, 0xEF00));
        ring.append(ms(20), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_cts_cm(3, 1, 0xEF00));
        ring.append(ms(40), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(1, p20));
        ring.append(ms(70), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(2, p20));
        ring.append(ms(100), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(3, p20));
        // Push filler frames to seal chunks cleanly before CTS(0) at 1000ms and EOMA at 1800ms.
        for (int i = 0; i < 12; ++i)
        {
            ring.append(ms(200 + i), 0, j1939_id(6, 0xF004, 0x00, 0x55), true, false, false, 8, sf);
        }
        ring.append(ms(1000), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_cts_cm(0, 0, 0xEF00));
        for (int i = 0; i < 12; ++i)
        {
            ring.append(ms(1100 + i), 0, j1939_id(6, 0xF004, 0x00, 0x55), true, false, false, 8, sf);
        }
        ring.append(ms(1800), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_eoma_cm(20, 3, 0xEF00));
        ring.close();

        for (const auto dir : {CanScanDirection::Forward, CanScanDirection::Backward})
        {
            CanJ1939MessagesRequest req;
            req.direction = dir;
            req.filter.to_ns = 150'000'000LL;
            const auto res = query_j1939_messages(ring, req);
            CHECK_EQ(res.items.size(), 1u);
            CHECK_EQ(res.items[0].first_seq, s_rts);
            CHECK(res.items[0].status == CanJ1939MessageStatus::Complete);
            CHECK_EQ(res.items[0].at_ns, 100'000'000LL);
            CHECK(res.items[0].ack_at_ns == std::optional<std::int64_t>{1'800'000'000LL});
            CHECK(res.items[0].data == p20);
        }
    }

    // Part B: Orphan DT at 10ms followed by next chunk at 2000ms -> to_ns=50ms still returns the Orphan.
    // Part C: Active BAM at 15ms followed by next chunk at 2000ms -> [from_ns=700ms, to_ns=800ms] returns TimedOut@765ms!
    {
        CanRingOptions opts;
        opts.chunk_target_bytes = kMinCanChunkTargetBytes;
        CanRingLog ring({"CAN0"}, opts);

        const auto s_orp = ring.append(ms(10), 0, j1939_id(7, 0xEB00, 0x20, 0x41), true, false, false, 8,
                                       make_dt(1, p20));
        const auto s_bam = ring.append(ms(15), 0, 0x1CECFF21u, true, false, false, 8, make_bam_cm(20, 3, 0xFECA));
        for (int i = 0; i < 12; ++i)
        {
            ring.append(ms(20 + i), 0, j1939_id(6, 0xF004, 0x00, 0x55), true, false, false, 8, sf);
        }
        // Jump > 1500ms to 2000ms in next chunk.
        ring.append(ms(2000), 0, j1939_id(6, 0xF004, 0x00, 0x55), true, false, false, 8, sf);
        ring.close();

        for (const auto dir : {CanScanDirection::Forward, CanScanDirection::Backward})
        {
            CanJ1939MessagesRequest req_orp;
            req_orp.direction = dir;
            req_orp.filter.to_ns = 50'000'000LL;
            req_orp.filter.sas = {0x41};
            const auto res_orp = query_j1939_messages(ring, req_orp);
            CHECK_EQ(res_orp.items.size(), 1u);
            CHECK_EQ(res_orp.items[0].first_seq, s_orp);
            CHECK(res_orp.items[0].status == CanJ1939MessageStatus::Orphan);

            CanJ1939MessagesRequest req_gap;
            req_gap.direction = dir;
            req_gap.filter.from_ns = 700'000'000LL;
            req_gap.filter.to_ns = 800'000'000LL;
            const auto res_gap = query_j1939_messages(ring, req_gap);
            CHECK_EQ(res_gap.items.size(), 1u);
            CHECK_EQ(res_gap.items[0].first_seq, s_bam);
            CHECK(res_gap.items[0].status == CanJ1939MessageStatus::TimedOut);
            CHECK_EQ(res_gap.items[0].at_ns, 765'000'000LL);
        }
    }
}

// 9. Regression for B3 (#10.5): multi-bus silent clock advancement at chunk exit (EOF + Backward->Forward->Detail).
TEST_CASE(j1939_multibus_silent_clock_eof_and_backward_to_forward_cache_parity)
{
    const std::array<std::uint8_t, 8> sf{1, 2, 3, 4, 5, 6, 7, 8};

    // Part A: CAN1 starts BAM at 1ms and goes silent while CAN2 runs to 811ms -> EOF TimedOut (751ms), NOT InProgress!
    {
        CanRingLog ring({"CAN1", "CAN2"});
        const auto s_bam = ring.append(ms(1), 0, 0x1CECFF21u, true, false, false, 8, make_bam_cm(20, 3, 0xFECA));
        ring.append(ms(811), 1, j1939_id(6, 0xF004, 0x00, 0x05), true, false, false, 8, sf);
        ring.close();

        CanJ1939MessagesRequest req;
        req.filter.can_networks = {"CAN1"};
        const auto res = query_j1939_messages(ring, req);
        CHECK_EQ(res.items.size(), 1u);
        CHECK_EQ(res.items[0].first_seq, s_bam);
        CHECK(res.items[0].status == CanJ1939MessageStatus::TimedOut);
        CHECK_EQ(res.items[0].at_ns, 751'000'000LL);
    }

    // Part B: CAN1 silent during chunk 1 (CAN2 runs to 900ms), CAN1 resumes in chunk 2 (1000ms).
    // Backward tail first -> Forward -> Detail on shared cache MUST match cold Forward identically!
    {
        CanRingOptions opts;
        opts.chunk_target_bytes = kMinCanChunkTargetBytes;
        CanRingLog ring({"CAN1", "CAN2"}, opts);

        const auto s_bam = ring.append(ms(1), 0, 0x1CECFF21u, true, false, false, 8, make_bam_cm(20, 3, 0xFECA));
        for (int i = 0; i < 15; ++i)
        {
            ring.append(ms(2 + i), 1, j1939_id(6, 0xF004, 0x00, 0x05), true, false, false, 8, sf);
        }
        // Chunk 1+: CAN2 runs past 751ms while CAN1 stays silent.
        for (int i = 0; i < 15; ++i)
        {
            ring.append(ms(800 + i), 1, j1939_id(6, 0xF004, 0x00, 0x05), true, false, false, 8, sf);
        }
        // Final chunk: CAN1 resumes at 1000ms.
        const auto s_resume = ring.append(ms(1000), 0, j1939_id(6, 0xF005, 0x00, 0x21), true, false, false, 8, sf);
        ring.close();
        CHECK(ring.summary().retention.chunk_count >= 3u);

        CanJ1939MessagesRequest can1_req;
        can1_req.filter.can_networks = {"CAN1"};
        J1939IndexCache cold_cache;
        const auto cold_fwd = query_j1939_messages(ring, can1_req, &cold_cache);
        CHECK_EQ(cold_fwd.items.size(), 2u);
        CHECK_EQ(cold_fwd.items[0].first_seq, s_bam);
        CHECK(cold_fwd.items[0].status == CanJ1939MessageStatus::TimedOut);
        CHECK_EQ(cold_fwd.items[0].at_ns, 751'000'000LL);
        CHECK_EQ(cold_fwd.items[1].first_seq, s_resume);

        // Shared cache: Backward tail query FIRST (GUI default), then Forward, then Detail!
        J1939IndexCache shared_cache;
        CanJ1939MessagesRequest bwd_req;
        bwd_req.direction = CanScanDirection::Backward;
        bwd_req.limit = 5;
        const auto bwd = query_j1939_messages(ring, bwd_req, &shared_cache);
        CHECK(!bwd.items.empty());

        const auto warm_fwd = query_j1939_messages(ring, can1_req, &shared_cache);
        CHECK_EQ(warm_fwd.items.size(), cold_fwd.items.size());
        CHECK_EQ(warm_fwd.items[0].first_seq, s_bam);
        CHECK(warm_fwd.items[0].status == CanJ1939MessageStatus::TimedOut);
        CHECK_EQ(warm_fwd.items[1].first_seq, s_resume);

        const auto det = get_j1939_message_detail(ring, s_bam, &shared_cache);
        CHECK(det.found);
        CHECK(det.message.status == CanJ1939MessageStatus::TimedOut);
        CHECK_EQ(det.frames.size(), 1u);
    }
}

// 10. Regression for B4 (#10.4): quiescent-gap lookback anchored at `(target_ci - 1).max_at_ns`
//     preserves both `Incomplete` and `TimedOut` across >1500ms chunk silence gaps without cache poisoning.
TEST_CASE(j1939_quiescent_gap_lookback_preserves_incomplete_and_timed_out_cache_parity)
{
    CanRingOptions opts;
    opts.chunk_target_bytes = kMinCanChunkTargetBytes;
    CanRingLog ring({"CAN0"}, opts);

    const std::array<std::uint8_t, 8> sf{1, 2, 3, 4, 5, 6, 7, 8};
    // Chunk 0..1: filler + an early-EOMA RTS (becomes Incomplete when time > 20ms) + active BAM (TimedOut @ 765ms).
    for (int i = 0; i < 12; ++i)
    {
        ring.append(ms(1 + i), 0, j1939_id(6, 0xF004, 0x00, 0x01), true, false, false, 8, sf);
    }
    const auto s_bam = ring.append(ms(15), 0, 0x1CECFF21u, true, false, false, 8, make_bam_cm(20, 3, 0xFECA));
    const auto s_inc = ring.append(ms(18), 0, j1939_id(7, 0xEC00, 0x20, 0x10), true, false, false, 8,
                                   make_rts_cm(20, 3, 3, 0xEF00));
    ring.append(ms(20), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_eoma_cm(20, 3, 0xEF00));
    // Push enough frames AT 20ms so the chunk seals at max_at_ns=20ms before the 2000ms jump!
    for (int i = 0; i < 12; ++i)
    {
        ring.append(ms(20), 0, j1939_id(6, 0xF005, 0x00, 0x02), true, false, false, 8, sf);
    }
    // Next chunk starts after >1500ms silence at 2000ms.
    ring.append(ms(2000), 0, j1939_id(6, 0xF006, 0x00, 0x03), true, false, false, 8, sf);
    ring.close();
    CHECK(ring.summary().retention.chunk_count >= 3u);

    CanJ1939MessagesRequest full_req;
    full_req.allow_unbounded = true;
    full_req.scan_limit_chunks = 0;
    full_req.limit = 500;
    const auto cold_fwd = query_j1939_messages(ring, full_req);

    // Run Backward tail query first on shared cache, then Forward, then Seek, then Detail!
    J1939IndexCache shared_cache;
    CanJ1939MessagesRequest bwd_req = full_req;
    bwd_req.direction = CanScanDirection::Backward;
    const auto cold_bwd = query_j1939_messages(ring, bwd_req, &shared_cache);
    const auto warm_fwd = query_j1939_messages(ring, full_req, &shared_cache);

    CHECK_EQ(cold_bwd.items.size(), cold_fwd.items.size());
    CHECK_EQ(warm_fwd.items.size(), cold_fwd.items.size());
    for (std::size_t i = 0; i < cold_fwd.items.size(); ++i)
    {
        CHECK_EQ(cold_bwd.items[i].first_seq, cold_fwd.items[i].first_seq);
        CHECK(cold_bwd.items[i].status == cold_fwd.items[i].status);
        CHECK_EQ(warm_fwd.items[i].first_seq, cold_fwd.items[i].first_seq);
        CHECK(warm_fwd.items[i].status == cold_fwd.items[i].status);
    }

    // Cold seek from_ns = 700ms MUST return both BAM TimedOut@765ms and SF@2000ms.
    CanJ1939MessagesRequest seek_req;
    seek_req.filter.from_ns = 700'000'000LL;
    const auto seek_res = query_j1939_messages(ring, seek_req);
    CHECK_EQ(seek_res.items.size(), 2u);
    CHECK_EQ(seek_res.items[0].first_seq, s_bam);
    CHECK(seek_res.items[0].status == CanJ1939MessageStatus::TimedOut);
    CHECK_EQ(seek_res.items[0].at_ns, 765'000'000LL);
    CHECK_EQ(seek_res.items[1].at_ns, 2'000'000'000LL);

    // Detail lookups on both cold and warm cache MUST find both Incomplete and TimedOut!
    const auto det_inc_cold = get_j1939_message_detail(ring, s_inc);
    const auto det_bam_cold = get_j1939_message_detail(ring, s_bam);
    const auto det_inc_warm = get_j1939_message_detail(ring, s_inc, &shared_cache);
    const auto det_bam_warm = get_j1939_message_detail(ring, s_bam, &shared_cache);
    CHECK(det_inc_cold.found && det_inc_cold.message.status == CanJ1939MessageStatus::Incomplete);
    CHECK(det_bam_cold.found && det_bam_cold.message.status == CanJ1939MessageStatus::TimedOut);
    CHECK(det_inc_warm.found && det_inc_warm.message.status == CanJ1939MessageStatus::Incomplete);
    CHECK(det_bam_warm.found && det_bam_warm.message.status == CanJ1939MessageStatus::TimedOut);
}

// 11. Regression for #10.3 (live eviction frontier cache invalidation), reverse-direction orphan
//     Abort grouping, and C ABI v4 `from_ns > to_ns` INVALID_ARG parity.
TEST_CASE(j1939_live_ring_eviction_frontier_warm_vs_cold_canlog_parity_and_orphan_abort)
{
    TempDir tmp("evict_frontier");
    CanRingOptions opts;
    opts.max_bytes = kMinCanMaxBytes; // 64 KiB
    opts.chunk_target_bytes = kMinCanChunkTargetBytes;
    CanRingLog ring({"CAN0"}, opts);

    std::vector<std::uint8_t> p20(20, 0x7Bu);
    const std::array<std::uint8_t, 8> sf{1, 2, 3, 4, 5, 6, 7, 8};

    // Start RTS in chunk 0, push enough frames to seal chunk 0, then finish DTs + EOMA in chunk 1.
    const auto s_rts = ring.append(ms(1), 0, j1939_id(7, 0xEC00, 0x20, 0x33), true, false, false, 8,
                                   make_rts_cm(20, 3, 3, 0xEF00));
    for (int i = 0; i < 12; ++i)
    {
        ring.append(ms(2), 0, j1939_id(6, 0xF004, 0x00, 0x01), true, false, false, 8, sf);
    }
    const auto s_dt1 = ring.append(ms(5), 0, j1939_id(7, 0xEB00, 0x20, 0x33), true, false, false, 8, make_dt(1, p20));
    ring.append(ms(6), 0, j1939_id(7, 0xEB00, 0x20, 0x33), true, false, false, 8, make_dt(2, p20));
    ring.append(ms(7), 0, j1939_id(7, 0xEB00, 0x20, 0x33), true, false, false, 8, make_dt(3, p20));
    ring.append(ms(8), 0, j1939_id(7, 0xEC00, 0x33, 0x20), true, false, false, 8, make_eoma_cm(20, 3, 0xEF00));
    // Also seal chunk 1 so it becomes cacheable in `live_cache` BEFORE eviction!
    for (int i = 0; i < 12; ++i)
    {
        ring.append(ms(9), 0, j1939_id(6, 0xF004, 0x00, 0x01), true, false, false, 8, sf);
    }

    // Warm `live_cache` BEFORE eviction: chunk 1 now caches RTS as `Complete` (first_seq == s_rts).
    J1939IndexCache live_cache;
    CanJ1939MessagesRequest q_sa33;
    q_sa33.filter.sas = {0x33};
    const auto pre_evict = query_j1939_messages(ring, q_sa33, &live_cache);
    CHECK_EQ(pre_evict.items.size(), 1u);
    CHECK_EQ(pre_evict.items[0].first_seq, s_rts);
    CHECK(pre_evict.items[0].status == CanJ1939MessageStatus::Complete);

    // Append filler frames until chunk 0 (containing s_rts) evicts while chunk 1 (containing s_dt1) stays retained!
    while (ring.summary().retention.oldest_seq <= s_rts)
    {
        ring.append(ms(15), 0, j1939_id(6, 0xF004, 0x00, 0x01), true, false, false, 8, sf);
    }
    CHECK(ring.summary().retention.oldest_seq > s_rts);
    CHECK(ring.summary().retention.oldest_seq <= s_dt1);

    // Also append a receiver-sent orphan Abort for SA=0x44 -> DA=0x25 (DT from 0x44->0x25, Abort from 0x25->0x44).
    const auto s_orp_dt = ring.append(ms(20), 0, j1939_id(7, 0xEB00, 0x25, 0x44), true, false, false, 8,
                                      make_dt(2, p20));
    const auto s_orp_ab = ring.append(ms(21), 0, j1939_id(7, 0xEC00, 0x44, 0x25), true, false, false, 8,
                                      make_abort_cm(3, 0xEF00));
    ring.close();

    // Flush to `.canlog` and compare warm live query vs brand-new cold `.canlog` query!
    const auto file_path = tmp.path / "evict_frontier.canlog";
    CHECK(ring.write_file(file_path).empty());
    CanLogFileReader reader;
    CHECK(reader.open(file_path).empty());

    const auto warm_live = query_j1939_messages(ring, q_sa33, &live_cache);
    const auto cold_file = query_j1939_messages(reader, q_sa33);

    CHECK_EQ(warm_live.items.size(), 1u);
    CHECK_EQ(cold_file.items.size(), 1u);
    CHECK(warm_live.items[0].status == CanJ1939MessageStatus::Evicted);
    CHECK(cold_file.items[0].status == CanJ1939MessageStatus::Evicted);
    CHECK_EQ(warm_live.items[0].first_seq, s_dt1);
    CHECK_EQ(cold_file.items[0].first_seq, s_dt1);
    CHECK(warm_live.items[0].data.empty());
    CHECK(cold_file.items[0].data.empty());

    // Reverse-direction orphan Abort attached to DT group (frame_count=2, responder flag set, abort_reason=3).
    CanJ1939MessagesRequest q_sa44;
    q_sa44.filter.sas = {0x44};
    const auto orp_res = query_j1939_messages(ring, q_sa44, &live_cache);
    CHECK_EQ(orp_res.items.size(), 1u);
    CHECK_EQ(orp_res.items[0].first_seq, s_orp_dt);
    CHECK_EQ(orp_res.items[0].last_seq, s_orp_ab);
    CHECK_EQ(orp_res.items[0].frame_count, 2u);
    CHECK_EQ(orp_res.items[0].abort_reason, 3u);
    CHECK(orp_res.items[0].status == CanJ1939MessageStatus::Evicted);
    const auto orp_det = get_j1939_message_detail(ring, s_orp_dt, &live_cache);
    CHECK(orp_det.found && orp_det.frames.size() == 2u);
    CHECK(!orp_det.frames[0].from_responder);
    CHECK(orp_det.frames[1].from_responder);

    // C ABI v4: from_ns > to_ns returns VSL_CAN_LOG_ERR_INVALID_ARG (matching vsl_can_log_reader_query).
    vsl_can_log_reader* cr = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&cr), VSL_CAN_LOG_OK);
    CHECK_EQ(vsl_can_log_reader_open(cr, file_path.string().c_str()), VSL_CAN_LOG_OK);
    vsl_can_j1939_messages_request creq{};
    creq.has_from_ns = 1;
    creq.from_ns = 100'000'000LL;
    creq.has_to_ns = 1;
    creq.to_ns = 50'000'000LL;
    creq.direction = VSL_CAN_DIRECTION_FORWARD;
    creq.limit = 10;
    vsl_can_j1939_messages_result cres{};
    CHECK_EQ(vsl_can_log_reader_j1939_messages(cr, &creq, &cres), VSL_CAN_LOG_ERR_INVALID_ARG);
    vsl_can_log_reader_destroy(cr);
}

// 12. Regression for F-4: RTS/CTS `[from_ns, to_ns]` alignment with `expect_can` `observable_at`
//     (`ack_at_ns.value_or(at_ns)`), chunk summary `max_msg_obs_at_ns` pruning, and multi-RTS/CTS
//     forward/backward `limit=1` & `scan_limit_chunks=1` pagination when `at_ns < from_ns <= ack_at_ns`.
TEST_CASE(j1939_rts_cts_observable_time_window_filtering_and_pagination)
{
    TempDir tmp("rts_obs_window");
    CanRingOptions opts;
    opts.max_bytes = 2 * 1024 * 1024;
    opts.chunk_target_bytes = kMinCanChunkTargetBytes; // 256 B -> multi-chunk transitions
    CanRingLog ring({"CAN0"}, opts);

    std::vector<std::uint8_t> p_m0(20, 0x41u);
    std::vector<std::uint8_t> p_m1(20, 0x42u);
    const std::array<std::uint8_t, 8> sf{1, 2, 3, 4, 5, 6, 7, 8};

    // RTS/CTS M0 (SA=0x11 -> DA=0x20, PGN 0xFF20): RTS@5ms, CTS@8ms, DT#1..3@15,25,40ms (at_ns=40ms), EOMA@180ms.
    // RTS/CTS M1 (SA=0x10 -> DA=0x20, PGN 0xFF20, exact #12 F-4 schedule):
    //   RTS@10ms, CTS@20ms, DT#1..3@30,40,50ms (at_ns=50ms), EOMA@200ms (ack_at_ns=200ms).
    const auto s_m0 = ring.append(ms(5), 0, j1939_id(7, 0xEC00, 0x20, 0x11), true, false, false, 8,
                                  make_rts_cm(20, 3, 3, 0xFF20));
    ring.append(ms(8), 0, j1939_id(7, 0xEC00, 0x11, 0x20), true, false, false, 8, make_cts_cm(3, 1, 0xFF20));
    const auto s_m1 = ring.append(ms(10), 0, j1939_id(7, 0xEC00, 0x20, 0x10), true, false, false, 8,
                                  make_rts_cm(20, 3, 3, 0xFF20));
    ring.append(ms(15), 0, j1939_id(7, 0xEB00, 0x20, 0x11), true, false, false, 8, make_dt(1, p_m0));
    ring.append(ms(20), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_cts_cm(3, 1, 0xFF20));
    ring.append(ms(25), 0, j1939_id(7, 0xEB00, 0x20, 0x11), true, false, false, 8, make_dt(2, p_m0));
    ring.append(ms(30), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(1, p_m1));
    ring.append(ms(40), 0, j1939_id(7, 0xEB00, 0x20, 0x11), true, false, false, 8, make_dt(3, p_m0));
    ring.append(ms(40), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(2, p_m1));
    ring.append(ms(50), 0, j1939_id(7, 0xEB00, 0x20, 0x10), true, false, false, 8, make_dt(3, p_m1));

    // Filler non-target single frames at 70..85ms to seal early chunks before [100ms, 250ms].
    for (int i = 0; i < 16; ++i)
    {
        ring.append(ms(70 + i), 0, j1939_id(6, 0xF004, 0x00, 0x50), true, false, false, 8, sf);
    }
    // Single frame inside [100, 250ms] at 130ms, plus non-J1939 11-bit frames to seal chunk cleanly so
    // the EOMA chunk has ONLY RTS/CTS completions (`max_msg_at_ns == 50ms < 100ms < max_msg_obs_at_ns == 200ms`!).
    const auto s_sf130 = ring.append(ms(130), 0, j1939_id(6, 0xF004, 0x00, 0x51), true, false, false, 8, sf);
    for (int i = 0; i < 16; ++i)
    {
        ring.append(ms(140), 0, 0x123u, false, false, false, 8, sf);
    }

    // Chunk containing ONLY EOM_ACKs at 180ms (M0) and 200ms (M1) + 11-bit non-J1939 padding to seal it!
    ring.append(ms(180), 0, j1939_id(7, 0xEC00, 0x11, 0x20), true, false, false, 8, make_eoma_cm(20, 3, 0xFF20));
    ring.append(ms(200), 0, j1939_id(7, 0xEC00, 0x10, 0x20), true, false, false, 8, make_eoma_cm(20, 3, 0xFF20));
    for (int i = 0; i < 16; ++i)
    {
        ring.append(ms(205), 0, 0x124u, false, false, false, 8, sf);
    }

    // Later single frame at 230ms (inside [100, 250ms]) and 280ms (outside [100, 250ms]).
    const auto s_sf230 = ring.append(ms(230), 0, j1939_id(6, 0xF004, 0x00, 0x52), true, false, false, 8, sf);
    ring.append(ms(280), 0, j1939_id(6, 0xF004, 0x00, 0x53), true, false, false, 8, sf);
    ring.close();
    CHECK(ring.summary().retention.chunk_count >= 5u);

    const auto file_path = tmp.path / "rts_obs_window.canlog";
    CHECK(ring.write_file(file_path).empty());
    CanLogFileReader reader;
    CHECK(reader.open(file_path).empty());

    // Prime a shared cache with an unfiltered scan first so `has_full_summary == true` is exercised!
    J1939IndexCache primed_cache;
    {
        CanJ1939MessagesRequest prime_req;
        prime_req.allow_unbounded = true;
        prime_req.scan_limit_chunks = 0;
        const auto all = query_j1939_messages(ring, prime_req, &primed_cache);
        CHECK(!all.items.empty());
    }

    // 1. Exact F-4 query: PGN 0xFF20 SA 0x10 in [100ms, 250ms] MUST return M1 (at=50ms, ack_at=200ms)
    //    across Forward & Backward, cold & warm cache, live CanRingLog & saved .canlog + C ABI!
    for (const auto dir : {CanScanDirection::Forward, CanScanDirection::Backward})
    {
        CanJ1939MessagesRequest q;
        q.direction = dir;
        q.filter.pgns = {0xFF20u};
        q.filter.sas = {0x10u};
        q.filter.from_ns = 100'000'000LL;
        q.filter.to_ns = 250'000'000LL;

        const auto r_cold_live = query_j1939_messages(ring, q, nullptr);
        const auto r_warm_live = query_j1939_messages(ring, q, &primed_cache);
        const auto r_cold_file = query_j1939_messages(reader, q, nullptr);
        CHECK_EQ(r_cold_live.items.size(), 1u);
        CHECK_EQ(r_warm_live.items.size(), 1u);
        CHECK_EQ(r_cold_file.items.size(), 1u);
        check_messages_equal(r_cold_live.items[0], r_warm_live.items[0]);
        check_messages_equal(r_cold_live.items[0], r_cold_file.items[0]);
        CHECK_EQ(r_cold_live.items[0].first_seq, s_m1);
        CHECK_EQ(r_cold_live.items[0].at_ns, 50'000'000LL);
        CHECK(r_cold_live.items[0].ack_at_ns == std::optional<std::int64_t>{200'000'000LL});
        CHECK(r_cold_live.items[0].status == CanJ1939MessageStatus::Complete);
        CHECK(r_cold_live.items[0].data == p_m1);
    }

    // C ABI vsl_can_log_reader_j1939_messages parity for [100ms, 250ms] ( underpins offline `timeline j1939` ).
    {
        vsl_can_log_reader* cr = nullptr;
        CHECK_EQ(vsl_can_log_reader_create(&cr), VSL_CAN_LOG_OK);
        CHECK_EQ(vsl_can_log_reader_open(cr, file_path.string().c_str()), VSL_CAN_LOG_OK);
        const std::uint32_t target_pgn = 0xFF20u;
        const std::uint8_t target_sa = 0x10u;
        vsl_can_j1939_messages_request creq{};
        creq.pgns = &target_pgn;
        creq.pgn_count = 1;
        creq.sas = &target_sa;
        creq.sa_count = 1;
        creq.has_from_ns = 1;
        creq.from_ns = 100'000'000LL;
        creq.has_to_ns = 1;
        creq.to_ns = 250'000'000LL;
        creq.direction = VSL_CAN_DIRECTION_FORWARD;
        creq.limit = 50;
        vsl_can_j1939_messages_result cres{};
        CHECK_EQ(vsl_can_log_reader_j1939_messages(cr, &creq, &cres), VSL_CAN_LOG_OK);
        CHECK_EQ(cres.item_count, 1u);
        CHECK_EQ(cres.items[0].first_seq, s_m1);
        CHECK_EQ(cres.items[0].at_ns, 50'000'000LL);
        CHECK_EQ(cres.items[0].has_ack_at_ns, 1u);
        CHECK_EQ(cres.items[0].ack_at_ns, 200'000'000LL);
        vsl_can_log_j1939_messages_result_free(&cres);
        vsl_can_log_reader_destroy(cr);
    }

    // 2. Exact boundary windows on M1 (at=50ms, ack_at=200ms):
    //    - [50ms, 50ms] (at_ms) -> 1 item
    //    - [200ms, 200ms] (ack_at_ms / observable_at_ms) -> 1 item
    //    - [0ms, 49ms] (before DT#3) -> 0 items
    //    - [60ms, 199ms] (strictly between DT#3 and EOM_ACK, where neither at_ns nor ack_at_ns falls) -> 0 items
    //    - [201ms, 300ms] (after EOM_ACK) -> 0 items
    auto count_m1_in = [&](std::int64_t from_ms_v, std::int64_t to_ms_v) {
        CanJ1939MessagesRequest q;
        q.filter.pgns = {0xFF20u};
        q.filter.sas = {0x10u};
        q.filter.from_ns = from_ms_v * 1'000'000LL;
        q.filter.to_ns = to_ms_v * 1'000'000LL;
        return query_j1939_messages(ring, q, &primed_cache).items.size();
    };
    CHECK_EQ(count_m1_in(50, 50), 1u);
    CHECK_EQ(count_m1_in(200, 200), 1u);
    CHECK_EQ(count_m1_in(0, 49), 0u);
    CHECK_EQ(count_m1_in(60, 199), 0u);
    CHECK_EQ(count_m1_in(201, 300), 0u);

    // 3. Multi-item forward & backward pagination (`limit=1` and `scan_limit_chunks=1`) inside
    //    `[from_ns=100ms, to_ns=250ms]` across M0 (at=40ms, ack=180ms), M1 (at=50ms, ack=200ms),
    //    SF@130ms, and SF@230ms: must return [M0, M1, SF130, SF230] in ascending `(at_ns, first_seq)`!
    const std::vector<std::uint64_t> expected_order{s_m0, s_m1, s_sf130, s_sf230};
    for (const auto dir : {CanScanDirection::Forward, CanScanDirection::Backward})
    {
        for (const std::uint32_t page_limit : {1u, 2u, 50u})
        {
            for (const std::uint32_t scan_lim : {1u, kDefaultCanScanLimitChunks})
            {
                J1939IndexCache page_cache;
                std::vector<CanJ1939Message> paged;
                std::optional<std::int64_t> cur_at;
                std::optional<std::uint64_t> cur_seq;
                int hops = 0;
                while (true)
                {
                    ++hops;
                    CHECK(hops <= 64);
                    CanJ1939MessagesRequest q;
                    q.direction = dir;
                    q.limit = page_limit;
                    q.scan_limit_chunks = scan_lim;
                    q.filter.from_ns = 100'000'000LL;
                    q.filter.to_ns = 250'000'000LL;
                    if (dir == CanScanDirection::Forward)
                    {
                        q.after_at_ns = cur_at;
                        q.after_seq = cur_seq;
                    }
                    else
                    {
                        q.before_at_ns = cur_at;
                        q.before_seq = cur_seq;
                    }
                    const auto pg = query_j1939_messages(reader, q, &page_cache);
                    if (dir == CanScanDirection::Forward)
                    {
                        paged.insert(paged.end(), pg.items.begin(), pg.items.end());
                    }
                    else
                    {
                        paged.insert(paged.begin(), pg.items.begin(), pg.items.end());
                    }
                    if (!pg.has_more)
                    {
                        break;
                    }
                    CHECK(pg.cursor_at_ns.has_value() && pg.cursor_seq.has_value());
                    if (cur_at && cur_seq)
                    {
                        if (dir == CanScanDirection::Forward)
                        {
                            CHECK((*pg.cursor_at_ns > *cur_at) ||
                                  (*pg.cursor_at_ns == *cur_at && *pg.cursor_seq > *cur_seq));
                        }
                        else
                        {
                            CHECK((*pg.cursor_at_ns < *cur_at) ||
                                  (*pg.cursor_at_ns == *cur_at && *pg.cursor_seq < *cur_seq));
                        }
                    }
                    cur_at = pg.cursor_at_ns;
                    cur_seq = pg.cursor_seq;
                }
                CHECK_EQ(paged.size(), expected_order.size());
                for (std::size_t i = 0; i < expected_order.size(); ++i)
                {
                    CHECK_EQ(paged[i].first_seq, expected_order[i]);
                }
            }
        }
    }
}

TEST_CASE(j1939_session_tracker_shared_helpers_snapshot_restore_and_callback_safety)
{
    static_assert(!std::is_copy_constructible_v<J1939SessionTracker>);
    static_assert(!std::is_copy_assignable_v<J1939SessionTracker>);
    static_assert(!std::is_move_constructible_v<J1939SessionTracker>);
    static_assert(!std::is_move_assignable_v<J1939SessionTracker>);

    const auto opts = trace_sniffer_options();
    CHECK(opts.broadcasts);
    CHECK(opts.delivery == j1939::SniffDelivery::WhenAcknowledged);
    CHECK(opts.other_group == j1939::SniffSecondAnnouncement::KeepRunning);

    CHECK(is_classic_j1939_frame_fields(true, false, false, 8, 8));
    CHECK(is_classic_j1939_frame_fields(true, false, false, 3, 3));
    CHECK(!is_classic_j1939_frame_fields(false, false, false, 8, 8)); // 11-bit standard
    CHECK(!is_classic_j1939_frame_fields(true, true, false, 0, 0));   // RTR
    CHECK(!is_classic_j1939_frame_fields(true, false, true, 8, 8));   // CAN FD
    CHECK(!is_classic_j1939_frame_fields(true, false, false, 9, 8));  // DLC > 8
    CHECK(!is_classic_j1939_frame_fields(true, false, false, 8, 9));  // data_len > 8

    CHECK(is_classic_j1939_tp_pgn(0xEC00u));
    CHECK(is_classic_j1939_tp_pgn(0xEB00u));
    CHECK(!is_classic_j1939_tp_pgn(0xEA00u));
    CHECK(!is_classic_j1939_tp_pgn(0xF004u));
    CHECK(!is_classic_j1939_tp_pgn(0x1EC00u));

    const std::array<std::uint8_t, 8> sample{1, 2, 3, 4, 5, 6, 7, 8};
    const auto sf_pdu1 = make_j1939_sniff_frame(ms(15), j1939_id(7, 0xEC00u, 0x20u, 0x10u), sample, 42);
    CHECK(sf_pdu1.time == ms(15));
    CHECK_EQ(sf_pdu1.pgn.value(), 0xEC00u);
    CHECK_EQ(sf_pdu1.priority, std::uint8_t{7});
    CHECK_EQ(sf_pdu1.source, std::uint8_t{0x10});
    CHECK_EQ(sf_pdu1.destination, std::uint8_t{0x20});
    CHECK_EQ(sf_pdu1.tag, std::uint64_t{42});
    CHECK_EQ(sf_pdu1.data.size(), std::size_t{8});

    const auto sf_pdu2 = make_j1939_sniff_frame(ms(25), j1939_id(3, 0xF004u, 0x00u, 0x11u), sample, 99);
    CHECK_EQ(sf_pdu2.pgn.value(), 0xF004u);
    CHECK_EQ(sf_pdu2.priority, std::uint8_t{3});
    CHECK_EQ(sf_pdu2.source, std::uint8_t{0x11});
    CHECK_EQ(sf_pdu2.destination, j1939::kGlobalAddress);
    CHECK_EQ(sf_pdu2.tag, std::uint64_t{99});

    // 1. Out-of-order slot churn -> snapshot() emits only occupied slots sorted by session_id,
    //    and restore() keeps pre-sized capacity while ignoring zero/phantom/duplicate slots.
    {
        j1939::SnifferOptions small_opts = trace_sniffer_options();
        small_opts.sessions = 4;
        J1939SessionTracker src(small_opts);
        CHECK_EQ(src.capacity(), std::size_t{4});
        CHECK_EQ(src.active_sessions(), std::size_t{0});
        CHECK(src.snapshot().session_seqs.empty());

        const std::vector<std::uint8_t> p9{1, 2, 3, 4, 5, 6, 7, 8, 9};
        // Start 3 sessions (IDs 1, 2, 3), abort ID 1 & 2, then start ID 4 (reuses slot 0 while ID 3 is in slot 2!).
        src.feed_frame(ms(10), j1939_id(7, 0xEC00u, 0x20u, 0x01u), make_rts_cm(9, 2, 2, 0xFF20u), 10);
        src.feed_frame(ms(11), j1939_id(7, 0xEC00u, 0x20u, 0x02u), make_rts_cm(9, 2, 2, 0xFF20u), 20);
        src.feed_frame(ms(12), j1939_id(7, 0xEC00u, 0xFFu, 0x03u), make_bam_cm(9, 2, 0xFF20u), 30);
        src.feed_frame(ms(13), j1939_id(7, 0xEC00u, 0x20u, 0x01u), make_abort_cm(1, 0xFF20u), 31);
        src.feed_frame(ms(14), j1939_id(7, 0xEC00u, 0x20u, 0x02u), make_abort_cm(1, 0xFF20u), 32);
        src.feed_frame(ms(15), j1939_id(7, 0xEC00u, 0xFFu, 0x04u), make_bam_cm(9, 2, 0xFF21u), 40);
        src.feed_frame(ms(16), j1939_id(7, 0xEB00u, 0xFFu, 0x03u), make_dt(1, p9), 41);

        CHECK_EQ(src.active_sessions(), std::size_t{2});
        J1939SessionSnapshot snap = src.snapshot();
        CHECK_EQ(snap.sniffer.sessions.size(), std::size_t{2});
        CHECK_EQ(snap.session_seqs.size(), std::size_t{2});
        // Sorted ascending by session_id (ID 3 before ID 4 even though ID 4 sits in slot 0).
        CHECK_EQ(snap.session_seqs[0].session_id, std::uint64_t{3});
        CHECK_EQ(snap.session_seqs[0].first_seq, std::uint64_t{30});
        CHECK_EQ(snap.session_seqs[0].last_seq, std::uint64_t{41});
        CHECK_EQ(snap.session_seqs[1].session_id, std::uint64_t{4});
        CHECK_EQ(snap.session_seqs[1].first_seq, std::uint64_t{40});
        CHECK_EQ(snap.session_seqs[1].last_seq, std::uint64_t{40});

        // Inject unoccupied (0), phantom (999), and duplicate (ID 3) entries into snap.session_seqs:
        // restore() must ignore 0 and 999, merge duplicate ID 3, and preserve capacity == 4.
        snap.session_seqs.push_back(J1939SessionSeqSlot{0, 100, 200});
        snap.session_seqs.push_back(J1939SessionSeqSlot{999, 500, 600});
        snap.session_seqs.push_back(J1939SessionSeqSlot{3, 30, 41});

        std::vector<std::tuple<std::uint32_t, std::uint64_t, std::uint64_t>> completed;
        J1939SessionTracker dst(
            small_opts,
            [&completed](const j1939::SniffedTransfer& tr, std::uint64_t first_seq, std::uint64_t last_seq) {
                if (tr.result == j1939::SniffResult::Completed)
                {
                    completed.emplace_back(tr.pgn.value(), first_seq, last_seq);
                }
            });
        dst.restore(snap);
        CHECK_EQ(dst.capacity(), std::size_t{4});
        CHECK_EQ(dst.active_sessions(), std::size_t{2});
        CHECK_EQ(dst.snapshot().session_seqs.size(), std::size_t{2});

        dst.feed_frame(ms(20), j1939_id(7, 0xEB00u, 0xFFu, 0x03u), make_dt(2, p9), 50);
        dst.feed_frame(ms(21), j1939_id(7, 0xEB00u, 0xFFu, 0x04u), make_dt(1, p9), 51);
        dst.feed_frame(ms(22), j1939_id(7, 0xEB00u, 0xFFu, 0x04u), make_dt(2, p9), 52);
        CHECK_EQ(completed.size(), std::size_t{2});
        CHECK(completed[0] == std::make_tuple(0xFF20u, std::uint64_t{30}, std::uint64_t{50}));
        CHECK(completed[1] == std::make_tuple(0xFF21u, std::uint64_t{40}, std::uint64_t{52}));
        CHECK(dst.snapshot().session_seqs.empty());
    }

    // 2. Slot is cleared BEFORE TransferEndCallback runs, so re-inspection or throwing callback
    //    never leaks a slot even across full capacity reuse.
    {
        j1939::SnifferOptions small_opts = trace_sniffer_options();
        small_opts.sessions = 2;
        bool throw_on_end = true;
        std::size_t slots_seen_in_callback = 99;
        J1939SessionTracker* tracker_ptr = nullptr;
        J1939SessionTracker tracker(
            small_opts,
            [&](const j1939::SniffedTransfer& tr, std::uint64_t first_seq, std::uint64_t last_seq) {
                CHECK_EQ(first_seq, std::uint64_t{1});
                CHECK_EQ(last_seq, std::uint64_t{3});
                for (const auto& s : tracker_ptr->snapshot().session_seqs)
                {
                    CHECK(s.session_id != tr.session_id);
                }
                slots_seen_in_callback = tracker_ptr->snapshot().session_seqs.size();
                if (throw_on_end)
                {
                    throw std::runtime_error("callback error");
                }
            });
        tracker_ptr = &tracker;

        const std::vector<std::uint8_t> p9{1, 2, 3, 4, 5, 6, 7, 8, 9};
        tracker.feed_frame(ms(10), j1939_id(7, 0xEC00u, 0xFFu, 0x10u), make_bam_cm(9, 2, 0xFF20u), 1);
        tracker.feed_frame(ms(20), j1939_id(7, 0xEB00u, 0xFFu, 0x10u), make_dt(1, p9), 2);
        bool caught = false;
        try
        {
            tracker.feed_frame(ms(30), j1939_id(7, 0xEB00u, 0xFFu, 0x10u), make_dt(2, p9), 3);
        }
        catch (const std::runtime_error&)
        {
            caught = true;
        }
        CHECK(caught);
        CHECK_EQ(slots_seen_in_callback, std::size_t{0});
        CHECK_EQ(tracker.active_sessions(), std::size_t{0});
        CHECK(tracker.snapshot().session_seqs.empty());

        // All 2 slots remain reusable after the throwing callback!
        throw_on_end = false;
        tracker.feed_frame(ms(40), j1939_id(7, 0xEC00u, 0xFFu, 0x11u), make_bam_cm(9, 2, 0xFF20u), 10);
        tracker.feed_frame(ms(41), j1939_id(7, 0xEC00u, 0xFFu, 0x12u), make_bam_cm(9, 2, 0xFF21u), 11);
        CHECK_EQ(tracker.active_sessions(), std::size_t{2});
        CHECK_EQ(tracker.snapshot().session_seqs.size(), std::size_t{2});
    }
}
