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
#include <string>
#include <thread>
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
