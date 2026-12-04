// SPDX-License-Identifier: MIT
//
// Unit and concurrency tests for CanRingLog, .canlog v1 binary codec, CanLogFileReader,
// Bloom/SA sparse filtering, cursor paging, eviction accounting, and TimelineRecord preview.
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/can_log.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <functional>
#include <limits>
#include <optional>
#include <random>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;

namespace {

constexpr SimTime from_ns(std::int64_t ns) noexcept
{
    return SimTime{SimDuration{ns}};
}

fs::path unique_temp_dir(const char* tag)
{
    static std::atomic<std::uint64_t> counter{0};
    std::random_device rd;
    const std::uint64_t r = (static_cast<std::uint64_t>(rd()) << 32) ^ static_cast<std::uint64_t>(rd());
    const fs::path dir = fs::temp_directory_path() /
                         ("vsil_can_log_test_" + std::string(tag) + "_" + std::to_string(counter.fetch_add(1)) + "_" +
                          std::to_string(r));
    fs::create_directories(dir);
    return dir;
}

struct TempDirGuard
{
    fs::path dir;
    ~TempDirGuard()
    {
        std::error_code ec;
        fs::remove_all(dir, ec);
    }
};

} // namespace

TEST_CASE(can_log_helpers_crc32_path_and_j1939)
{
    // Standard IEEE CRC-32 check value for ASCII "123456789".
    const std::array<std::uint8_t, 9> check_bytes{'1', '2', '3', '4', '5', '6', '7', '8', '9'};
    CHECK(can_log_crc32(check_bytes) == 0xCBF43926u);
    CHECK(can_log_crc32({}) == 0x00000000u);

    // Sidecar path derivation.
    CHECK(can_log_path_for("brake.timeline.json") == fs::path("brake.timeline.canlog"));
    CHECK(can_log_path_for("dir/sub/manual_can.JSON") == fs::path("dir/sub/manual_can.canlog"));
    CHECK(can_log_path_for("dir/out") == fs::path("dir/out.canlog"));

    // J1939 PGN extraction (PDU2 vs PDU1).
    CHECK(can_j1939_pgn(0x0CF00400u) == 0x0F004u); // EEC1 (PDU2, PF=0xF0)
    CHECK(can_j1939_pgn(0x18EF2110u) == 0x0EF00u); // PropA (PDU1, PF=0xEF, DA=0x21 masked out)
    CHECK(can_j1939_pgn(0x18EAFFFEu) == 0x0EA00u); // Request PGN (PDU1 global, DA=0xFF masked out)
}

TEST_CASE(can_log_15min_250kbps_scale_and_sparse_bloom_skip)
{
    // 250 kbps / 80% busload / 15 minutes ≈ 1.20M–1.35M classical 8-byte frames.
    // Must fit cleanly inside default 64 MiB max_bytes with 0 evictions.
    CanRingLog ring({"J1939_CAN"});
    const std::array<std::uint8_t, 8> payload{0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88};
    constexpr std::uint64_t kTotalFrames = 1'350'000;
    constexpr std::uint64_t kRareIndex = 675'000;
    constexpr std::uint32_t kRareId = 0x18EF2199u; // PGN 0xEF00, DA 0x21, SA 0x99

    for (std::uint64_t i = 0; i < kTotalFrames; ++i)
    {
        const SimTime at = from_ns(static_cast<std::int64_t>(i * 666'667ULL)); // ~1500 fps -> 900 s
        const std::uint32_t id = (i == kRareIndex) ? kRareId : (0x0CF00400u + static_cast<std::uint32_t>(i % 16u));
        const std::uint64_t seq = ring.append(at, 0, id, true, false, false, 8, payload);
        if (i == 0)
        {
            CHECK(seq == 1);
        }
    }
    ring.close();

    const CanSummaryResult sum = ring.summary();
    CHECK(sum.retention.closed);
    CHECK(!sum.retention.recording);
    CHECK(sum.retention.total_frames == kTotalFrames);
    CHECK(sum.retention.retained_frames == kTotalFrames);
    CHECK(sum.retention.dropped_frames == 0);
    CHECK(sum.retention.oldest_seq == 1);
    CHECK(sum.retention.latest_seq == kTotalFrames);
    CHECK(sum.retention.retained_bytes < kDefaultCanMaxBytes);
    CHECK(sum.retention.chunk_count >= 400);

    // Sparse filter for the single rare ID across all 1.35M frames: Bloom filter should skip almost every chunk.
    CanQueryRequest q;
    q.filter.can_ids = {kRareId};
    q.scan_limit_chunks = 64;
    const CanQueryResult res = ring.query(q);
    CHECK(res.items.size() == 1);
    CHECK(res.items[0].seq == kRareIndex + 1);
    CHECK(res.items[0].id == kRareId);
    CHECK(!res.scan_limited);
    CHECK(!res.has_more);
    CHECK(res.skipped_chunks > sum.retention.chunk_count * 90 / 100);
    CHECK(res.scanned_chunks < 20);

    // Fast approximate buckets across 900 s.
    CanBucketsRequest bq;
    bq.bucket_count = 100;
    const CanBucketsResult bres = ring.buckets(bq);
    CHECK(bres.approximate);
    CHECK(bres.complete);
    CHECK(bres.buckets.size() == 100);
    std::uint64_t bsum = 0;
    for (const CanBucket& b : bres.buckets)
    {
        bsum += b.count;
    }
    CHECK(bsum == kTotalFrames);
}

TEST_CASE(can_log_eviction_accounting_and_requested_evicted)
{
    CanRingOptions opts;
    opts.max_bytes = 2500;
    opts.chunk_target_bytes = 300;
    CanRingLog ring({"CAN_A", "CAN_B"}, opts);
    ring.note_untimed_dropped(1, 7);

    const std::array<std::uint8_t, 8> data{1, 2, 3, 4, 5, 6, 7, 8};
    constexpr std::uint64_t kFrames = 200;
    for (std::uint64_t i = 0; i < kFrames; ++i)
    {
        const std::uint16_t net = static_cast<std::uint16_t>(i % 2);
        const SimTime at = from_ns(static_cast<std::int64_t>((i + 1) * 1'000'000LL));
        CHECK(ring.append(at, net, 0x100u + net, false, false, false, 8, data) == i + 1);
    }

    // Check while still open (includes uncommitted active chunk).
    const CanSummaryResult open_sum = ring.summary();
    CHECK(open_sum.retention.recording);
    CHECK(open_sum.retention.total_frames == kFrames);
    CHECK(open_sum.retention.dropped_frames > 0);
    CHECK(open_sum.retention.retained_frames + open_sum.retention.dropped_frames == kFrames);
    CHECK(open_sum.retention.retained_bytes <= opts.max_bytes);
    CHECK(open_sum.retention.oldest_seq == open_sum.retention.dropped_frames + 1);
    CHECK(open_sum.retention.latest_seq == kFrames);
    CHECK(open_sum.retention.untimed_dropped == 7);
    CHECK(open_sum.can_networks.size() == 2);
    CHECK(open_sum.can_networks[0].dropped_frames > 0);
    CHECK(open_sum.can_networks[0].dropped_from_ns == 1'000'000LL);
    CHECK(open_sum.can_networks[0].dropped_before_ns.has_value());
    CHECK(*open_sum.can_networks[0].dropped_before_ns > *open_sum.can_networks[0].dropped_from_ns);
    CHECK(open_sum.can_networks[1].untimed_dropped == 7);

    // Querying after_seq inside evicted region sets requested_evicted = true.
    CanQueryRequest q_after;
    q_after.after_seq = 1;
    const CanQueryResult r_after = ring.query(q_after);
    CHECK(r_after.requested_evicted);
    CHECK(!r_after.items.empty());
    CHECK(r_after.items.front().seq == open_sum.retention.oldest_seq);

    // Querying before_seq <= oldest_seq sets requested_evicted = true and returns 0 items.
    CanQueryRequest q_before;
    q_before.direction = CanScanDirection::Backward;
    q_before.before_seq = open_sum.retention.oldest_seq;
    const CanQueryResult r_before = ring.query(q_before);
    CHECK(r_before.requested_evicted);
    CHECK(r_before.items.empty());

    // close() flushes trailing uncommitted active chunk without losing latest frame.
    ring.close();
    const CanSummaryResult closed_sum = ring.summary();
    CHECK(closed_sum.retention.closed);
    CHECK(closed_sum.retention.latest_seq == kFrames);
    CHECK(closed_sum.retention.retained_frames == open_sum.retention.retained_frames);
    // Append after close is a no-op.
    CHECK(ring.append(from_ns(999'000'000LL), 0, 0x100u, false, false, false, 8, data) == 0);
}

TEST_CASE(can_log_identical_timestamp_cursor_paging_forward_and_backward)
{
    CanRingOptions opts;
    opts.max_bytes = 1024 * 1024;
    opts.chunk_target_bytes = 512; // ~21 frames per chunk -> ~24 chunks
    CanRingLog ring({"CAN0"}, opts);

    constexpr std::uint64_t kCount = 500;
    const SimTime same_time = from_ns(42'000'000LL);
    for (std::uint64_t i = 0; i < kCount; ++i)
    {
        std::array<std::uint8_t, 8> payload{};
        payload[0] = static_cast<std::uint8_t>(i & 0xFFu);
        payload[1] = static_cast<std::uint8_t>((i >> 8) & 0xFFu);
        ring.append(same_time, 0, 0x200u, false, false, false, 8, payload);
    }
    ring.close();

    // Forward paging with prime page size 37 across identical timestamps.
    std::vector<std::uint64_t> forward_seqs;
    std::optional<std::uint64_t> cursor;
    for (int guard = 0; guard < 100; ++guard)
    {
        CanQueryRequest q;
        q.direction = CanScanDirection::Forward;
        q.after_seq = cursor;
        q.limit = 37;
        const CanQueryResult r = ring.query(q);
        for (const CanFrameRecord& f : r.items)
        {
            CHECK(f.at_ns == 42'000'000LL);
            forward_seqs.push_back(f.seq);
        }
        if (!r.has_more)
        {
            break;
        }
        CHECK(r.cursor_seq.has_value());
        cursor = r.cursor_seq;
    }
    CHECK(forward_seqs.size() == kCount);
    for (std::uint64_t i = 0; i < kCount; ++i)
    {
        CHECK(forward_seqs[i] == i + 1);
    }

    // Backward paging with page size 37 -> each page ascending, stitched reverse gives exact 1..500.
    std::vector<std::vector<std::uint64_t>> pages;
    cursor.reset();
    for (int guard = 0; guard < 100; ++guard)
    {
        CanQueryRequest q;
        q.direction = CanScanDirection::Backward;
        q.before_seq = cursor;
        q.limit = 37;
        const CanQueryResult r = ring.query(q);
        std::vector<std::uint64_t> page;
        for (std::size_t i = 0; i < r.items.size(); ++i)
        {
            if (i > 0)
            {
                CHECK(r.items[i].seq > r.items[i - 1].seq); // Always ascending within each page!
            }
            page.push_back(r.items[i].seq);
        }
        pages.push_back(std::move(page));
        if (!r.has_more)
        {
            break;
        }
        CHECK(r.cursor_seq.has_value());
        cursor = r.cursor_seq;
    }
    std::vector<std::uint64_t> backward_all;
    for (auto it = pages.rbegin(); it != pages.rend(); ++it)
    {
        backward_all.insert(backward_all.end(), it->begin(), it->end());
    }
    CHECK(backward_all == forward_seqs);
}

TEST_CASE(can_log_j1939_filters_fd_rtr_and_sparse_scan_limit_continuation)
{
    CanRingOptions opts;
    opts.max_bytes = 1024 * 1024;
    opts.chunk_target_bytes = 256; // Many small chunks to test scan_limit_chunks
    CanRingLog ring({"J1939_CAN", "AUX_CAN"}, opts);

    const std::array<std::uint8_t, 8> d8{0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF, 0x01, 0x02};
    std::array<std::uint8_t, 64> d64{};
    for (std::size_t i = 0; i < 64; ++i)
    {
        d64[i] = static_cast<std::uint8_t>(i);
    }

    // 100 filler frames of PDU2 (PF=0xF0, PS=0xFF -> NOT PDU1 global!) with SA=0x00.
    for (std::uint64_t i = 0; i < 100; ++i)
    {
        ring.append(from_ns(static_cast<std::int64_t>(i * 1'000'000LL)), 0, 0x18F0FF00u, true, false, false, 8, d8);
    }
    // Special frames:
    // - Standard ID 0x123 (RTR) on AUX_CAN
    const std::uint64_t seq_rtr = ring.append(from_ns(101'000'000LL), 1, 0x123u, false, true, false, 8, d8);
    // - Extended ID 0x00000123 (same numeric ID, extended!) on J1939_CAN
    const std::uint64_t seq_ext123 = ring.append(from_ns(102'000'000LL), 0, 0x123u, true, false, false, 4, std::span(d8).first(4));
    // - PDU1 specific (PGN 0xEF00, DA=0x21, SA=0x10)
    const std::uint64_t seq_pdu1_spec = ring.append(from_ns(103'000'000LL), 0, 0x18EF2110u, true, false, false, 8, d8);
    // - PDU1 global (PGN 0xEF00, DA=0xFF, SA=0x10)
    const std::uint64_t seq_pdu1_glob = ring.append(from_ns(104'000'000LL), 0, 0x18EFFF10u, true, false, false, 8, d8);
    // - CAN FD 64-byte frame on AUX_CAN
    const std::uint64_t seq_fd = ring.append(from_ns(105'000'000LL), 1, 0x321u, false, false, true, 15, d64);
    // Another 100 filler frames of PDU2 (PF=0xF0, PS=0xFF, SA=0x00).
    for (std::uint64_t i = 0; i < 100; ++i)
    {
        ring.append(from_ns(static_cast<std::int64_t>((200 + i) * 1'000'000LL)), 0, 0x18F0FF00u, true, false, false, 8, d8);
    }
    ring.close();

    // DA = 0xFF must match ONLY PDU1 global, NEVER PDU2 with PS == 0xFF!
    {
        CanQueryRequest q;
        q.filter.das = {0xFFu};
        q.scan_limit_chunks = 256;
        const CanQueryResult r = ring.query(q);
        CHECK(r.items.size() == 1);
        CHECK(r.items[0].seq == seq_pdu1_glob);
    }
    // da_kind = Specific matches PDU1 with DA != 0xFF (and ext123 which has PF=0, PS=1, SA=0x23!).
    {
        CanQueryRequest q;
        q.filter.pgns = {0xEF00u};
        q.filter.da_kind = CanDaKind::Specific;
        const CanQueryResult r = ring.query(q);
        CHECK(r.items.size() == 1);
        CHECK(r.items[0].seq == seq_pdu1_spec);
    }
    // Standard vs extended ID separation for numeric ID 0x123.
    {
        CanQueryRequest q;
        q.filter.can_ids = {0x123u};
        const CanQueryResult both = ring.query(q);
        CHECK(both.items.size() == 2);
        CHECK(both.items[0].seq == seq_rtr);
        CHECK(both.items[0].rtr());
        CHECK(both.items[0].data_len == 0);
        CHECK(both.items[1].seq == seq_ext123);
        CHECK(both.items[1].extended());

        q.filter.extended = false;
        const CanQueryResult std_only = ring.query(q);
        CHECK(std_only.items.size() == 1);
        CHECK(std_only.items[0].seq == seq_rtr);
    }
    // CAN FD 64-byte payload integrity.
    {
        CanQueryRequest q;
        q.filter.fd = true;
        const CanQueryResult r = ring.query(q);
        CHECK(r.items.size() == 1);
        CHECK(r.items[0].seq == seq_fd);
        CHECK(r.items[0].fd());
        CHECK(r.items[0].dlc == 15);
        CHECK(r.items[0].data_len == 64);
        for (std::size_t i = 0; i < 64; ++i)
        {
            CHECK(r.items[0].data[i] == static_cast<std::uint8_t>(i));
        }
    }
    // Bounded scan_limit_chunks continuation on a filter that forces chunk scanning (DA=0xFF over all chunks with ext):
    // Forward continuation finds seq_pdu1_glob without hanging.
    {
        std::vector<std::uint64_t> found;
        std::optional<std::uint64_t> cursor;
        bool saw_scan_limited = false;
        for (int iter = 0; iter < 50; ++iter)
        {
            CanQueryRequest q;
            q.filter.das = {0xFFu};
            q.scan_limit_chunks = 2;
            q.after_seq = cursor;
            const CanQueryResult r = ring.query(q);
            if (r.scan_limited)
            {
                saw_scan_limited = true;
            }
            for (const auto& f : r.items)
            {
                found.push_back(f.seq);
            }
            if (!r.has_more)
            {
                break;
            }
            CHECK(r.cursor_seq.has_value());
            cursor = r.cursor_seq;
        }
        CHECK(saw_scan_limited);
        CHECK(found == std::vector<std::uint64_t>({seq_pdu1_glob}));
    }
    // Backward continuation with scan_limit_chunks = 2 finds seq_pdu1_glob cleanly.
    {
        std::vector<std::uint64_t> found;
        std::optional<std::uint64_t> cursor;
        bool saw_scan_limited = false;
        for (int iter = 0; iter < 50; ++iter)
        {
            CanQueryRequest q;
            q.direction = CanScanDirection::Backward;
            q.filter.das = {0xFFu};
            q.scan_limit_chunks = 2;
            q.before_seq = cursor;
            const CanQueryResult r = ring.query(q);
            if (r.scan_limited)
            {
                saw_scan_limited = true;
            }
            for (const auto& f : r.items)
            {
                found.push_back(f.seq);
            }
            if (!r.has_more)
            {
                break;
            }
            CHECK(r.cursor_seq.has_value());
            cursor = r.cursor_seq;
        }
        CHECK(saw_scan_limited);
        CHECK(found == std::vector<std::uint64_t>({seq_pdu1_glob}));
    }
}

TEST_CASE(can_log_file_roundtrip_cutoff_recovery_and_timeline_preview)
{
    const TempDirGuard tmp{unique_temp_dir("roundtrip")};
    const fs::path log_path = tmp.dir / "run.timeline.canlog";

    CanRingOptions opts;
    opts.max_bytes = 1024 * 1024;
    opts.chunk_target_bytes = 512;
    CanRingLog ring({"J1939_CAN", "AUX_CAN"}, opts);
    ring.note_untimed_dropped(0, 3);

    const std::array<std::uint8_t, 8> d8{0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08};
    for (int i = 0; i < 60; ++i)
    {
        // Timestamps 0 ms .. 295 ms (every 5 ms); 50 frames strictly < 250 ms, 10 frames >= 250 ms.
        const SimTime at = from_ns(static_cast<std::int64_t>(i) * 5'000'000LL);
        const std::uint16_t net = static_cast<std::uint16_t>(i % 2);
        ring.append(at, net, net == 0 ? 0x0CF00400u : 0x100u, net == 0, false, false, 8, d8);
    }

    // Apply deterministic end_ms: 250 cutoff (< 250 ms, <= 250 ms).
    const CanCutoff cutoff{.max_at_ns = 250'000'000LL, .strict_before_ns = 250'000'000LL};
    CHECK(ring.write_file(log_path, cutoff).empty());

    CanLogFileReader reader;
    CHECK(reader.open(log_path).empty());
    CHECK(reader.is_open());
    const CanSummaryResult sum = reader.summary();
    CHECK(sum.retention.clean_close);
    CHECK(sum.retention.total_frames == 50);
    CHECK(sum.retention.retained_frames == 50);
    CHECK(sum.retention.dropped_frames == 0);
    CHECK(sum.retention.untimed_dropped == 3);
    CHECK(sum.retention.oldest_seq == 1);
    CHECK(sum.retention.latest_seq == 50);
    CHECK(sum.retention.oldest_at_ns == 0);
    CHECK(sum.retention.latest_at_ns == 245'000'000LL);
    CHECK(sum.can_networks.size() == 2);
    CHECK(sum.can_networks[0].name == "J1939_CAN");
    CHECK(sum.can_networks[0].total_frames == 25);
    CHECK(sum.can_networks[0].untimed_dropped == 3);

    // Exact query parity between CanRingLog(closed with cutoff) and CanLogFileReader.
    ring.close(cutoff);
    CanQueryRequest q;
    q.filter.can_networks = {"J1939_CAN"};
    q.filter.pgns = {0x0F004u};
    q.filter.sas = {0x00u};
    const CanQueryResult mem_res = ring.query(q);
    const CanQueryResult file_res = reader.query(q);
    CHECK(mem_res.items.size() == 25);
    CHECK(file_res.items.size() == 25);
    for (std::size_t i = 0; i < 25; ++i)
    {
        CHECK(mem_res.items[i].seq == file_res.items[i].seq);
        CHECK(mem_res.items[i].at_ns == file_res.items[i].at_ns);
        CHECK(mem_res.items[i].id == file_res.items[i].id);
        CHECK(mem_res.items[i].data_len == file_res.items[i].data_len);
    }

    // Exact buckets parity.
    CanBucketsRequest bq;
    bq.filter.can_networks = {"AUX_CAN"};
    bq.bucket_count = 5;
    bq.exact = true;
    const CanBucketsResult mem_b = ring.buckets(bq);
    const CanBucketsResult file_b = reader.buckets(bq);
    CHECK(!file_b.approximate);
    CHECK(file_b.complete);
    CHECK(mem_b.buckets.size() == 5);
    CHECK(file_b.buckets.size() == 5);
    std::uint64_t total_b = 0;
    for (std::size_t i = 0; i < 5; ++i)
    {
        CHECK(mem_b.buckets[i].count == file_b.buckets[i].count);
        total_b += file_b.buckets[i].count;
    }
    CHECK(total_b == 25);

    // Truncated / unclean-close recovery: strip the footer and trailing chunk index bytes.
    {
        const fs::path trunc_path = tmp.dir / "truncated.canlog";
        fs::copy_file(log_path, trunc_path);
        const std::uintmax_t orig_size = fs::file_size(trunc_path);
        // Truncate off the last 100 bytes (destroys footer & drop table, leaving valid chunks intact).
        fs::resize_file(trunc_path, orig_size - 100);
        CanLogFileReader rec;
        CHECK(rec.open(trunc_path).empty());
        CHECK(!rec.summary().retention.clean_close);
        CHECK(rec.summary().retention.retained_frames == 50);
    }

    // TimelineRecord preview bridge preserves per-network/total caps and untimed drops.
    {
        TimelineLimits lim;
        lim.can_frames_per_network = 10;
        lim.can_frames_total = 15;
        TimelineRecord tl(std::span<const RecordedVariable>{}, lim);
        tl.enable_can();
        populate_timeline_preview(ring, tl);
        tl.close(from_ns(250'000'000LL));
        CHECK(tl.can_frames().size() == 15);
        CHECK(tl.untimed_can_dropped() == 3);
        CHECK(tl.dropped_can() == 35);
    }
}

TEST_CASE(can_log_concurrent_writer_and_readers_tsan)
{
    // Stress concurrent appends + evictions alongside multiple concurrent query/summary/buckets
    // readers to verify lock-minimal immutable chunk refcounting is race-free under TSan.
    CanRingOptions opts;
    opts.max_bytes = 8192;
    opts.chunk_target_bytes = 512;
    CanRingLog ring({"CAN0", "CAN1"}, opts);

    std::atomic<bool> done{false};
    std::atomic<std::uint64_t> queries_run{0};

    std::thread writer([&] {
        const std::array<std::uint8_t, 8> payload{1, 2, 3, 4, 5, 6, 7, 8};
        for (std::uint64_t i = 0; i < 4000; ++i)
        {
            ring.append(from_ns(static_cast<std::int64_t>(i * 100'000LL)), static_cast<std::uint16_t>(i % 2),
                        0x18F00400u + static_cast<std::uint32_t>(i % 8u), true, false, false, 8, payload);
        }
        ring.close();
        done.store(true, std::memory_order_release);
    });

    std::vector<std::thread> readers;
    for (int r = 0; r < 3; ++r)
    {
        readers.emplace_back([&, r] {
            while (!done.load(std::memory_order_acquire))
            {
                const CanSummaryResult s = ring.summary();
                CHECK(s.retention.retained_frames <= s.retention.total_frames);
                CanQueryRequest q;
                q.direction = (r % 2 == 0) ? CanScanDirection::Forward : CanScanDirection::Backward;
                q.limit = 50;
                q.filter.sas = {static_cast<std::uint8_t>(r)};
                const CanQueryResult qr = ring.query(q);
                for (std::size_t i = 1; i < qr.items.size(); ++i)
                {
                    CHECK(qr.items[i].seq > qr.items[i - 1].seq);
                }
                CanBucketsRequest bq;
                bq.bucket_count = 16;
                static_cast<void>(ring.buckets(bq));
                queries_run.fetch_add(1, std::memory_order_relaxed);
            }
        });
    }

    writer.join();
    for (std::thread& t : readers)
    {
        t.join();
    }
    CHECK(ring.summary().retention.closed);
    CHECK(ring.summary().retention.total_frames == 4000);
    CHECK(ring.summary().retention.dropped_frames > 0);
}

TEST_CASE(can_log_buckets_extreme_and_valid_vtime_ranges)
{
    CanRingLog ring({"CAN0"});
    const std::array<std::uint8_t, 8> payload{1, 2, 3, 4, 5, 6, 7, 8};
    CHECK(ring.append(from_ns(0), 0, 0x100u, false, false, false, 8, payload) == 1);
    CHECK(ring.append(from_ns(200'000'000'000'000'000LL), 0, 0x100u, false, false, false, 8, payload) == 2); // 2e17 ns

    // C1: Full INT64_MIN..INT64_MAX range must not divide by zero, overflow signed int64, or invert buckets.
    {
        CanBucketsRequest req;
        req.from_ns = std::numeric_limits<std::int64_t>::min();
        req.to_ns = std::numeric_limits<std::int64_t>::max();
        req.bucket_count = 10;
        req.exact = true;
        const CanBucketsResult res = ring.buckets(req);
        CHECK_EQ(res.buckets.size(), std::size_t{10});
        std::uint64_t total = 0;
        for (std::size_t i = 0; i < res.buckets.size(); ++i)
        {
            CHECK(res.buckets[i].from_ns <= res.buckets[i].to_ns);
            if (i > 0)
            {
                CHECK(res.buckets[i].from_ns == res.buckets[i - 1].to_ns);
            }
            total += res.buckets[i].count;
        }
        CHECK_EQ(res.buckets.front().from_ns, std::numeric_limits<std::int64_t>::min());
        CHECK_EQ(res.buckets.back().to_ns, std::numeric_limits<std::int64_t>::max());
        CHECK_EQ(total, std::uint64_t{2});
        CHECK_EQ(res.buckets[5].count, std::uint64_t{2}); // 0 and 2e17 both lie in bucket 5 ([-1, ~1.84e18])
    }

    // C1: Valid documented virtual-time span 0..10^18 ns with 120 buckets must not overflow or misplace 2e17 ns.
    {
        CanBucketsRequest req;
        req.from_ns = 0;
        req.to_ns = 1'000'000'000'000'000'000LL;
        req.bucket_count = 120;
        req.exact = true;
        const CanBucketsResult res = ring.buckets(req);
        CHECK_EQ(res.buckets.size(), std::size_t{120});
        for (std::size_t i = 0; i < res.buckets.size(); ++i)
        {
            CHECK(res.buckets[i].from_ns < res.buckets[i].to_ns);
            if (i > 0)
            {
                CHECK(res.buckets[i].from_ns == res.buckets[i - 1].to_ns);
            }
        }
        CHECK_EQ(res.buckets[0].count, std::uint64_t{1});  // at_ns = 0
        CHECK_EQ(res.buckets[24].count, std::uint64_t{1}); // at_ns = 2e17 (exact 20% of 1e18 -> bucket 24)
    }

    // C1: Zero-span and negative-to-max spans must be UBSan-clean.
    {
        CanBucketsRequest req;
        req.from_ns = std::numeric_limits<std::int64_t>::min();
        req.to_ns = std::numeric_limits<std::int64_t>::min();
        req.bucket_count = 4;
        req.exact = true;
        const CanBucketsResult res = ring.buckets(req);
        CHECK_EQ(res.buckets.size(), std::size_t{4});
    }
    {
        CanBucketsRequest req;
        req.from_ns = -1000;
        req.to_ns = std::numeric_limits<std::int64_t>::max();
        req.bucket_count = 8;
        req.exact = true;
        const CanBucketsResult res = ring.buckets(req);
        CHECK_EQ(res.buckets.size(), std::size_t{8});
        CHECK_EQ(res.buckets[0].count, std::uint64_t{2});
    }
}

TEST_CASE(can_log_uint64_max_cursors_and_total_chunks_accounting)
{
    CanRingOptions opts;
    opts.max_bytes = 2048;
    opts.chunk_target_bytes = 512;
    CanRingLog ring({"CAN0"}, opts);
    const std::array<std::uint8_t, 8> payload{1, 2, 3, 4, 5, 6, 7, 8};
    for (int i = 0; i < 200; ++i)
    {
        ring.append(from_ns(i * 1'000'000LL), 0, 0x100u, false, false, false, 8, payload);
    }
    const CanSummaryResult sum = ring.summary();
    CHECK(sum.retention.dropped_frames > 0);

    // C4: UINT64_MAX cursor must not wrap around to 0 in query() or buckets().
    {
        CanQueryRequest q;
        q.after_seq = std::numeric_limits<std::uint64_t>::max();
        const CanQueryResult qr = ring.query(q);
        CHECK(qr.items.empty());
        CHECK(!qr.requested_evicted);
        CHECK(!qr.has_more);
    }
    {
        CanBucketsRequest bq;
        bq.after_seq = std::numeric_limits<std::uint64_t>::max();
        bq.bucket_count = 4;
        bq.exact = true;
        const CanBucketsResult br = ring.buckets(bq);
        CHECK(br.complete);
        CHECK_EQ(br.scanned_chunks, std::uint32_t{0});
        for (const auto& b : br.buckets)
        {
            CHECK_EQ(b.count, std::uint64_t{0});
        }
    }

    // Non-blocking alignment: scanned_chunks + skipped_chunks <= total_chunks_in_range when [from_ns, to_ns] filters.
    {
        CanQueryRequest q;
        q.filter.from_ns = sum.retention.latest_at_ns;
        q.filter.to_ns = sum.retention.latest_at_ns;
        const CanQueryResult qr = ring.query(q);
        CHECK(qr.scanned_chunks + qr.skipped_chunks <= qr.total_chunks_in_range);
    }
}

TEST_CASE(can_log_cutoff_out_of_order_preserves_seq_and_file_hardening)
{
    const fs::path dir = unique_temp_dir("hardening");
    const auto cleanup = [&] {
        std::error_code ec;
        fs::remove_all(dir, ec);
    };
    struct Guard
    {
        std::function<void()> fn;
        ~Guard() { fn(); }
    } guard{cleanup};

    // C6: Out-of-order timestamp rejected by CanCutoff splits boundary chunk without shifting surviving seqs.
    {
        CanRingLog ring({"CAN0"});
        const std::array<std::uint8_t, 8> payload{9, 8, 7, 6, 5, 4, 3, 2};
        CHECK(ring.append(from_ns(10'000'000LL), 0, 0x101u, false, false, false, 8, payload) == 1);
        CHECK(ring.append(from_ns(105'000'000LL), 0, 0x102u, false, false, false, 8, payload) == 2); // rejected
        for (int i = 0; i < 12; ++i)
        {
            CHECK(ring.append(from_ns((20 + i * 5) * 1'000'000LL), 0, 0x103u, false, false, false, 8, payload) ==
                  static_cast<std::uint64_t>(3 + i));
        }
        ring.close(CanCutoff{.max_at_ns = 100'000'000LL});
        const CanSummaryResult sum = ring.summary();
        CHECK_EQ(sum.retention.retained_frames, std::uint64_t{13});
        CHECK_EQ(sum.retention.total_frames, std::uint64_t{13});
        CHECK_EQ(sum.retention.oldest_seq, std::uint64_t{1});
        CHECK_EQ(sum.retention.latest_seq, std::uint64_t{14});

        const CanQueryResult qr = ring.query(CanQueryRequest{});
        CHECK_EQ(qr.items.size(), std::size_t{13});
        CHECK_EQ(qr.items[0].seq, std::uint64_t{1});
        CHECK_EQ(qr.items[0].at_ns, 10'000'000LL);
        for (std::size_t i = 1; i < qr.items.size(); ++i)
        {
            CHECK_EQ(qr.items[i].seq, static_cast<std::uint64_t>(2 + i));
            CHECK_EQ(qr.items[i].at_ns, static_cast<std::int64_t>((20 + (i - 1) * 5) * 1'000'000LL));
        }

        const fs::path split_path = dir / "split_cutoff.canlog";
        CHECK(ring.write_file(split_path).empty());
        CanLogFileReader reader;
        CHECK(reader.open(split_path).empty());
        const CanQueryResult fqr = reader.query(CanQueryRequest{});
        CHECK_EQ(fqr.items.size(), std::size_t{13});
        CHECK_EQ(fqr.items[1].seq, std::uint64_t{3});
        CHECK_EQ(fqr.items.back().seq, std::uint64_t{14});
    }

    // C3: Malformed huge network_count & malformed huge chunk payload_size must return error, never std::bad_alloc.
    {
        const fs::path bad_net = dir / "bad_net.canlog";
        std::array<std::uint8_t, kCanLogFileHeaderBytes> hdr{};
        std::memcpy(hdr.data(), kCanLogFileMagic.data(), 8);
        hdr[8] = 1; // format_version = 1
        hdr[10] = static_cast<std::uint8_t>(kCanLogFileHeaderBytes);
        hdr[12] = 1; // little-endian
        hdr[28] = 0xFF; hdr[29] = 0xFF; hdr[30] = 0xFF; hdr[31] = 0xFF; // network_count = UINT32_MAX
        hdr[32] = static_cast<std::uint8_t>(kCanLogFileHeaderBytes);    // net_table_offset = 64
        hdr[40] = static_cast<std::uint8_t>(kCanLogFileHeaderBytes);    // chunks_offset = 64
        std::ofstream out(bad_net, std::ios::binary);
        out.write(reinterpret_cast<const char*>(hdr.data()), static_cast<std::streamsize>(hdr.size()));
        out.close();

        CanLogFileReader reader;
        CHECK(!reader.open(bad_net).empty());
    }

    // C3 & C5: Corrupt payload CRC, zero-CRC bypass rejection, and unclean-close eviction accounting.
    {
        CanRingOptions opts;
        opts.max_bytes = 2048;
        opts.chunk_target_bytes = 512;
        CanRingLog ring({"CAN0"}, opts);
        const std::array<std::uint8_t, 8> payload{1, 2, 3, 4, 5, 6, 7, 8};
        for (int i = 0; i < 200; ++i)
        {
            ring.append(from_ns(i * 1'000'000LL), 0, 0x100u, false, false, false, 8, payload);
        }
        ring.close();
        const CanSummaryResult orig = ring.summary();
        CHECK(orig.retention.dropped_frames > 0);
        CHECK(orig.retention.oldest_seq > 1);

        const fs::path evicted_path = dir / "evicted.canlog";
        CHECK(ring.write_file(evicted_path).empty());
        std::ifstream in(evicted_path, std::ios::binary);
        const std::string raw((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
        in.close();

        // C5: Truncating the 64-byte footer must still recover dropped_frames = oldest_seq - 1 & requested_evicted = true.
        {
            const fs::path trunc_path = dir / "evicted_trunc.canlog";
            std::ofstream out(trunc_path, std::ios::binary);
            out.write(raw.data(), static_cast<std::streamsize>(raw.size() - kCanLogFileFooterBytes));
            out.close();

            CanLogFileReader reader;
            CHECK(reader.open(trunc_path).empty());
            const CanSummaryResult rsum = reader.summary();
            CHECK(!rsum.retention.clean_close);
            CHECK_EQ(rsum.retention.oldest_seq, orig.retention.oldest_seq);
            CHECK_EQ(rsum.retention.dropped_frames, orig.retention.oldest_seq - 1);
            CHECK_EQ(rsum.retention.total_frames, rsum.retention.retained_frames + rsum.retention.dropped_frames);
            CanQueryRequest q;
            q.after_seq = 1;
            CHECK(reader.query(q).requested_evicted);
        }

        // C3: Corrupting a byte inside Chunk 0 payload must throw std::runtime_error in query() and buckets().
        {
            std::string corrupt = raw;
            // Chunks start right after aligned network table; first chunk payload starts at chunks_offset + 192.
            const std::size_t chunks_off = static_cast<unsigned char>(corrupt[40]) |
                                           (static_cast<std::size_t>(static_cast<unsigned char>(corrupt[41])) << 8u);
            corrupt[chunks_off + kCanLogChunkHeaderBytes + 16] ^= static_cast<char>(0xFF);
            const fs::path corrupt_path = dir / "corrupt_crc.canlog";
            std::ofstream out(corrupt_path, std::ios::binary);
            out.write(corrupt.data(), static_cast<std::streamsize>(corrupt.size()));
            out.close();

            CanLogFileReader reader;
            CHECK(reader.open(corrupt_path).empty());
            bool query_threw = false;
            try
            {
                static_cast<void>(reader.query(CanQueryRequest{}));
            }
            catch (const std::runtime_error&)
            {
                query_threw = true;
            }
            CHECK(query_threw);

            bool buckets_threw = false;
            try
            {
                CanBucketsRequest bq;
                bq.exact = true;
                static_cast<void>(reader.buckets(bq));
            }
            catch (const std::runtime_error&)
            {
                buckets_threw = true;
            }
            CHECK(buckets_threw);

            // C3: Zeroing payload_crc32 in chunk index must NOT bypass CRC verification!
            const std::size_t foff = corrupt.size() - kCanLogFileFooterBytes;
            const std::size_t index_off = static_cast<unsigned char>(corrupt[foff + 0]) |
                                          (static_cast<std::size_t>(static_cast<unsigned char>(corrupt[foff + 1])) << 8u) |
                                          (static_cast<std::size_t>(static_cast<unsigned char>(corrupt[foff + 2])) << 16u) |
                                          (static_cast<std::size_t>(static_cast<unsigned char>(corrupt[foff + 3])) << 24u);
            // payload_crc32 is at byte offset 28 inside the 192-byte chunk header.
            corrupt[index_off + 28] = 0;
            corrupt[index_off + 29] = 0;
            corrupt[index_off + 30] = 0;
            corrupt[index_off + 31] = 0;
            const fs::path zero_crc_path = dir / "zero_crc.canlog";
            std::ofstream out2(zero_crc_path, std::ios::binary);
            out2.write(corrupt.data(), static_cast<std::streamsize>(corrupt.size()));
            out2.close();

            CanLogFileReader reader2;
            CHECK(reader2.open(zero_crc_path).empty());
            bool zero_crc_threw = false;
            try
            {
                static_cast<void>(reader2.query(CanQueryRequest{}));
            }
            catch (const std::runtime_error&)
            {
                zero_crc_threw = true;
            }
            CHECK(zero_crc_threw);
        }

        // C2: TimelineRecord::populate_can_after_close preserves exact conservation (kept + dropped == total_frames).
        {
            TimelineLimits lim;
            lim.can_frames_per_network = 10000;
            lim.can_frames_total = 20000;
            TimelineRecord tl(std::span<const RecordedVariable>{}, lim);
            tl.enable_can();
            tl.close(from_ns(250'000'000LL));
            tl.populate_can_after_close([&](TimelineRecord& r) { populate_timeline_preview(ring, r); });
            CHECK_EQ(tl.can_frames().size(), static_cast<std::size_t>(orig.retention.retained_frames));
            CHECK_EQ(tl.dropped_can(), orig.retention.dropped_frames);
            CHECK_EQ(tl.can_frames().size() + tl.dropped_can(), orig.retention.total_frames);
        }
    }
}

TEST_CASE(can_log_requested_evicted_from_ns_and_boundary_parity)
{
    const TempDirGuard tmp{unique_temp_dir("req_evicted")};
    const std::array<std::uint8_t, 8> payload{1, 2, 3, 4, 5, 6, 7, 8};

    // 1. Evicted ring (dropped_frames > 0, oldest_seq > 1): from_ns < oldest_at_ns must set requested_evicted = true,
    //    matching Python CanLogReader.query() and GUI CanTraceStore.query() on both CanRingLog and CanLogFileReader.
    {
        CanRingOptions opts;
        opts.max_bytes = 2500;
        opts.chunk_target_bytes = 300;
        CanRingLog ring({"CAN0"}, opts);
        for (std::uint64_t i = 0; i < 200; ++i)
        {
            ring.append(from_ns(static_cast<std::int64_t>((i + 1) * 1'000'000LL)), 0, 0x100u, false, false, false, 8,
                        payload);
        }
        ring.close();

        const CanSummaryResult sum = ring.summary();
        CHECK(sum.retention.dropped_frames > 0);
        CHECK(sum.retention.oldest_seq > 1);
        CHECK(sum.retention.oldest_at_ns.has_value());
        const std::uint64_t oldest_seq = sum.retention.oldest_seq;
        const std::int64_t oldest_ns = *sum.retention.oldest_at_ns;

        const fs::path log_path = tmp.dir / "evicted_parity.canlog";
        CHECK(ring.write_file(log_path).empty());
        CanLogFileReader reader;
        CHECK(reader.open(log_path).empty());

        const auto verify_source = [&](const auto& src) {
            // from_ns strictly before oldest_at_ns -> requested_evicted = true (straddling returns surviving frames).
            {
                CanQueryRequest q;
                q.filter.from_ns = oldest_ns - 1;
                const CanQueryResult r = src.query(q);
                CHECK(r.requested_evicted);
                CHECK(!r.items.empty());
                CHECK_EQ(r.items.front().seq, oldest_seq);
            }
            // from_ns = 0 with to_ns inside evicted region -> requested_evicted = true, 0 items.
            {
                CanQueryRequest q;
                q.filter.from_ns = 0;
                q.filter.to_ns = oldest_ns - 1;
                const CanQueryResult r = src.query(q);
                CHECK(r.requested_evicted);
                CHECK(r.items.empty());
            }
            // Exact boundary from_ns == oldest_at_ns -> requested_evicted = false.
            {
                CanQueryRequest q;
                q.filter.from_ns = oldest_ns;
                const CanQueryResult r = src.query(q);
                CHECK(!r.requested_evicted);
                CHECK(!r.items.empty());
                CHECK_EQ(r.items.front().seq, oldest_seq);
            }
            // from_ns > oldest_at_ns -> requested_evicted = false.
            {
                CanQueryRequest q;
                q.filter.from_ns = oldest_ns + 5'000'000LL;
                const CanQueryResult r = src.query(q);
                CHECK(!r.requested_evicted);
            }
            // Inverted range from_ns > to_ns does not falsely trigger requested_evicted via from_ns.
            {
                CanQueryRequest q;
                q.filter.from_ns = oldest_ns - 1'000'000LL;
                q.filter.to_ns = oldest_ns - 2'000'000LL;
                const CanQueryResult r = src.query(q);
                CHECK(!r.requested_evicted);
                CHECK(r.items.empty());
            }
            // Cursor exact boundaries.
            {
                CanQueryRequest q;
                q.after_seq = oldest_seq - 1;
                CHECK(!src.query(q).requested_evicted);
                q.after_seq = oldest_seq - 2;
                CHECK(src.query(q).requested_evicted);
            }
            {
                CanQueryRequest q;
                q.direction = CanScanDirection::Backward;
                q.before_seq = oldest_seq + 1;
                const CanQueryResult r = src.query(q);
                CHECK(!r.requested_evicted);
                CHECK_EQ(r.items.size(), std::size_t{1});
                CHECK_EQ(r.items[0].seq, oldest_seq);
            }
        };

        verify_source(ring);
        verify_source(reader);
    }

    // 2. Non-evicted ring (dropped_frames == 0, oldest_seq == 1): from_ns < oldest_at_ns is NOT evicted.
    {
        CanRingLog ring({"CAN0"});
        for (int i = 0; i < 10; ++i)
        {
            ring.append(from_ns((10 + i) * 1'000'000LL), 0, 0x100u, false, false, false, 8, payload);
        }
        ring.close();

        CanQueryRequest q;
        q.filter.from_ns = 0;
        const CanQueryResult r = ring.query(q);
        CHECK(!r.requested_evicted);
        CHECK_EQ(r.items.size(), std::size_t{10});

        CanQueryRequest qb;
        qb.direction = CanScanDirection::Backward;
        qb.before_seq = 1;
        const CanQueryResult rb = ring.query(qb);
        CHECK(!rb.requested_evicted);
        CHECK(rb.items.empty());
    }

    // 3. All-evicted ring (dropped_frames > 0, retained_frames == 0, oldest_seq == 0):
    //    both CanRingLog and CanLogFileReader must set requested_evicted = true whenever a cursor
    //    or valid from_ns is requested (matching Python CanLogReader and GUI CanTraceStore),
    //    while unbounded/empty/inverted/UINT64_MAX queries keep requested_evicted = false.
    {
        CanRingOptions opts;
        opts.max_bytes = 2500;
        opts.chunk_target_bytes = 300;
        CanRingLog ring({"CAN0"}, opts);
        for (std::uint64_t i = 0; i < 200; ++i)
        {
            ring.append(from_ns(static_cast<std::int64_t>((i + 1) * 1'000'000LL)), 0, 0x100u, false, false, false, 8,
                        payload);
        }
        ring.close(CanCutoff{.max_at_ns = 0});
        const CanSummaryResult sum = ring.summary();
        CHECK(sum.retention.dropped_frames > 0);
        CHECK_EQ(sum.retention.retained_frames, std::uint64_t{0});
        CHECK_EQ(sum.retention.oldest_seq, std::uint64_t{0});

        const fs::path all_evicted_path = tmp.dir / "all_evicted.canlog";
        CHECK(ring.write_file(all_evicted_path).empty());
        CanLogFileReader reader;
        CHECK(reader.open(all_evicted_path).empty());

        const auto verify_all_evicted = [&](const auto& src) {
            CanQueryRequest q1;
            q1.after_seq = 1;
            CHECK(src.query(q1).requested_evicted);

            CanQueryRequest q1_zero;
            q1_zero.after_seq = 0;
            CHECK(src.query(q1_zero).requested_evicted);

            CanQueryRequest q1_last_evicted;
            q1_last_evicted.after_seq = sum.retention.total_frames - 1;
            CHECK(src.query(q1_last_evicted).requested_evicted);

            CanQueryRequest q2;
            q2.before_seq = 50;
            CHECK(src.query(q2).requested_evicted);

            CanQueryRequest q3;
            q3.filter.from_ns = 0;
            CHECK(src.query(q3).requested_evicted);

            // Unbounded, tailing at/past total_frames, empty/inverted seq ranges, impossible filters, and UINT64_MAX stay false.
            CHECK(!src.query(CanQueryRequest{}).requested_evicted);

            CanQueryRequest q_at_total;
            q_at_total.after_seq = sum.retention.total_frames;
            CHECK(!src.query(q_at_total).requested_evicted);

            CanQueryRequest q_inv;
            q_inv.after_seq = 0;
            q_inv.filter.from_ns = 50'000'000LL;
            q_inv.filter.to_ns = 10'000'000LL;
            CHECK(!src.query(q_inv).requested_evicted);

            CanQueryRequest q_bzero;
            q_bzero.before_seq = 0;
            CHECK(!src.query(q_bzero).requested_evicted);

            CanQueryRequest q_bone;
            q_bone.before_seq = 1;
            CHECK(!src.query(q_bone).requested_evicted);

            CanQueryRequest q_inv_seq;
            q_inv_seq.after_seq = 50;
            q_inv_seq.before_seq = 10;
            CHECK(!src.query(q_inv_seq).requested_evicted);

            CanQueryRequest q_imp_da;
            q_imp_da.filter.das = {0x10u};
            q_imp_da.filter.da_kind = CanDaKind::None;
            q_imp_da.filter.from_ns = 0;
            CHECK(!src.query(q_imp_da).requested_evicted);

            CanQueryRequest q_imp_net;
            q_imp_net.filter.can_networks = {"NO_SUCH_NET"};
            q_imp_net.after_seq = 0;
            CHECK(!src.query(q_imp_net).requested_evicted);

            CanQueryRequest q_max;
            q_max.after_seq = std::numeric_limits<std::uint64_t>::max();
            CHECK(!src.query(q_max).requested_evicted);
        };

        verify_all_evicted(ring);
        verify_all_evicted(reader);
    }

    // 4. Synthetic .canlog with dropped_frames > 0 while oldest_seq == 1 (non-head drop):
    //    seq 1 is still retained so neither before_seq == 1 nor from_ns < oldest_at_ns may set requested_evicted.
    {
        CanRingLog ring({"CAN0"});
        for (int i = 0; i < 10; ++i)
        {
            ring.append(from_ns((10 + i) * 1'000'000LL), 0, 0x100u, false, false, false, 8, payload);
        }
        ring.close();
        const fs::path base_path = tmp.dir / "oldest_seq_one.canlog";
        CHECK(ring.write_file(base_path).empty());
        std::ifstream in(base_path, std::ios::binary);
        std::string raw((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
        in.close();
        CHECK(raw.size() >= kCanLogFileFooterBytes);
        // Patch footer total_frames (offset +24 in 64-byte footer) from 10 to 25 so dropped_frames == 15 while oldest_seq == 1.
        const std::size_t foff = raw.size() - kCanLogFileFooterBytes;
        raw[foff + 24] = static_cast<char>(25);
        for (std::size_t b = 1; b < 8; ++b)
        {
            raw[foff + 24 + b] = 0;
        }
        const fs::path patched_path = tmp.dir / "oldest_seq_one_dropped.canlog";
        {
            std::ofstream out(patched_path, std::ios::binary);
            out.write(raw.data(), static_cast<std::streamsize>(raw.size()));
        }
        CanLogFileReader reader;
        CHECK(reader.open(patched_path).empty());
        const CanSummaryResult rsum = reader.summary();
        CHECK_EQ(rsum.retention.oldest_seq, std::uint64_t{1});
        CHECK_EQ(rsum.retention.dropped_frames, std::uint64_t{15});

        CanQueryRequest q_time;
        q_time.filter.from_ns = 0;
        CHECK(!reader.query(q_time).requested_evicted);

        CanQueryRequest q_bwd;
        q_bwd.direction = CanScanDirection::Backward;
        q_bwd.before_seq = 1;
        CHECK(!reader.query(q_bwd).requested_evicted);
    }
}

TEST_CASE(can_log_has_more_false_positive_guard_and_scan_limit)
{
    const TempDirGuard tmp{unique_temp_dir("has_more_fp")};
    const std::array<std::uint8_t, 8> payload{0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88};

    // Helper: compute the 3 bit indices (0..511) used by id_bloom for a standard CAN ID.
    const auto std_bloom_bits = [](std::uint32_t std_id) -> std::array<std::size_t, 3> {
        const std::uint64_t h = can_log_splitmix64(static_cast<std::uint64_t>(std_id));
        return {static_cast<std::size_t>(h & 511u), static_cast<std::size_t>((h >> 9) & 511u),
                static_cast<std::size_t>((h >> 18) & 511u)};
    };

    // Deterministically find 3 standard IDs != kTargetId whose combined id_bloom bits cover kTargetId's 3 bits.
    constexpr std::uint32_t kTargetId = 0x700u;
    const auto target_bits = std_bloom_bits(kTargetId);
    std::array<std::uint32_t, 3> colliding_ids{0, 0, 0};
    for (std::size_t slot = 0; slot < 3; ++slot)
    {
        for (std::uint32_t cand = 1; cand <= 0x7FFu; ++cand)
        {
            if (cand == kTargetId || cand == 0x100u)
            {
                continue;
            }
            const auto cb = std_bloom_bits(cand);
            if (cb[0] == target_bits[slot] || cb[1] == target_bits[slot] || cb[2] == target_bits[slot])
            {
                colliding_ids[slot] = cand;
                break;
            }
        }
        CHECK(colliding_ids[slot] != 0);
    }

    // 1. DA mismatch across chunks (chunk passes pgn_bloom + sa_bitmap, fails DA): Forward & Backward.
    {
        CanRingOptions opts;
        opts.max_bytes = 1024 * 1024;
        opts.chunk_target_bytes = 256; // 11 x 24-byte frames = 264 bytes -> seals 1 chunk per 11 frames
        CanRingLog fwd_ring({"J1939"}, opts);
        std::int64_t t_ns = 1'000'000LL;
        // Chunk 0: 2 matching frames (PGN 0xEF00, DA 0x21, SA 0x10) + 9 non-matching DA (0x33).
        fwd_ring.append(from_ns(t_ns), 0, 0x18EF2110u, true, false, false, 8, payload);
        t_ns += 1'000'000LL;
        fwd_ring.append(from_ns(t_ns), 0, 0x18EF2110u, true, false, false, 8, payload);
        t_ns += 1'000'000LL;
        for (int i = 0; i < 31; ++i) // seals Chunk 0 + creates Chunks 1 & 2 of DA=0x33 only
        {
            fwd_ring.append(from_ns(t_ns), 0, 0x18EF3310u, true, false, false, 8, payload);
            t_ns += 1'000'000LL;
        }
        fwd_ring.close();
        CHECK(fwd_ring.summary().retention.chunk_count >= 3);

        CanQueryRequest q;
        q.filter.pgns = {0xEF00u};
        q.filter.sas = {0x10u};
        q.filter.das = {0x21u};
        q.limit = 2;
        q.scan_limit_chunks = 64;
        const CanQueryResult r = fwd_ring.query(q);
        CHECK_EQ(r.items.size(), std::size_t{2});
        CHECK(!r.has_more);
        CHECK(!r.cursor_seq.has_value());
        CHECK(!r.scan_limited);
        CHECK(r.scanned_chunks >= 3);

        // Mirror for Backward: 2 chunks of DA=0x33 first, then 2 matching DA=0x21 frames in the last chunk.
        CanRingLog bwd_ring({"J1939"}, opts);
        t_ns = 1'000'000LL;
        for (int i = 0; i < 31; ++i)
        {
            bwd_ring.append(from_ns(t_ns), 0, 0x18EF3310u, true, false, false, 8, payload);
            t_ns += 1'000'000LL;
        }
        bwd_ring.append(from_ns(t_ns), 0, 0x18EF2110u, true, false, false, 8, payload);
        t_ns += 1'000'000LL;
        bwd_ring.append(from_ns(t_ns), 0, 0x18EF2110u, true, false, false, 8, payload);
        bwd_ring.close();
        CHECK(bwd_ring.summary().retention.chunk_count >= 3);

        q.direction = CanScanDirection::Backward;
        const CanQueryResult rb = bwd_ring.query(q);
        CHECK_EQ(rb.items.size(), std::size_t{2});
        CHECK(rb.items[0].seq < rb.items[1].seq);
        CHECK(!rb.has_more);
        CHECK(!rb.cursor_seq.has_value());
        CHECK(!rb.scan_limited);
        CHECK(rb.scanned_chunks >= 3);

        // Contradictory das + da_kind short-circuits with 0 scanned chunks.
        {
            CanQueryRequest qc;
            qc.filter.das = {0x21u};
            qc.filter.da_kind = CanDaKind::Global;
            const CanQueryResult rc = fwd_ring.query(qc);
            CHECK(rc.items.empty());
            CHECK_EQ(rc.scanned_chunks, std::uint32_t{0});
            CHECK_EQ(rc.skipped_chunks, std::uint32_t{0});
        }
        {
            CanQueryRequest qc;
            qc.filter.das = {0xFFu};
            qc.filter.da_kind = CanDaKind::Specific;
            const CanQueryResult rc = fwd_ring.query(qc);
            CHECK(rc.items.empty());
            CHECK_EQ(rc.scanned_chunks, std::uint32_t{0});
            CHECK_EQ(rc.skipped_chunks, std::uint32_t{0});
        }
    }

    // 2. True 512-bit ID Bloom false positive: trailing chunk collides all 3 bits of kTargetId without containing it.
    {
        CanRingOptions opts;
        opts.max_bytes = 1024 * 1024;
        opts.chunk_target_bytes = 256; // 11 x 24-byte frames seals a chunk
        CanRingLog ring({"CAN0"}, opts);
        std::int64_t t_ns = 1'000'000LL;
        // Chunk 0 (11 frames): 2 x kTargetId + 9 x 0x100.
        ring.append(from_ns(t_ns), 0, kTargetId, false, false, false, 8, payload);
        t_ns += 1'000'000LL;
        ring.append(from_ns(t_ns), 0, kTargetId, false, false, false, 8, payload);
        t_ns += 1'000'000LL;
        for (int i = 0; i < 9; ++i)
        {
            ring.append(from_ns(t_ns), 0, 0x100u, false, false, false, 8, payload);
            t_ns += 1'000'000LL;
        }
        // Chunk 1 (11 frames): colliding IDs only -> Bloom false positive for kTargetId!
        for (int i = 0; i < 11; ++i)
        {
            ring.append(from_ns(t_ns), 0, colliding_ids[static_cast<std::size_t>(i % 3)], false, false, false, 8,
                        payload);
            t_ns += 1'000'000LL;
        }
        ring.close();
        CHECK_EQ(ring.summary().retention.chunk_count, std::uint32_t{2});

        // Forward with sufficient scan_limit_chunks: decodes Chunk 1, confirms no match -> has_more = false.
        {
            CanQueryRequest q;
            q.filter.can_ids = {kTargetId};
            q.limit = 2;
            q.scan_limit_chunks = 64;
            const CanQueryResult r = ring.query(q);
            CHECK_EQ(r.items.size(), std::size_t{2});
            CHECK(!r.has_more);
            CHECK(!r.cursor_seq.has_value());
            CHECK(!r.scan_limited);
            CHECK_EQ(r.scanned_chunks, std::uint32_t{2});
            CHECK_EQ(r.skipped_chunks, std::uint32_t{0});
        }
        // Forward with scan_limit_chunks = 1: stops before Chunk 1 with scan_limited = true, then continuation finishes empty.
        {
            CanQueryRequest q;
            q.filter.can_ids = {kTargetId};
            q.limit = 2;
            q.scan_limit_chunks = 1;
            const CanQueryResult r1 = ring.query(q);
            CHECK_EQ(r1.items.size(), std::size_t{2});
            CHECK(r1.has_more);
            CHECK(r1.scan_limited);
            CHECK(r1.cursor_seq.has_value());
            CHECK_EQ(*r1.cursor_seq, std::uint64_t{11});
            CHECK_EQ(r1.scanned_chunks, std::uint32_t{1});

            q.after_seq = r1.cursor_seq;
            const CanQueryResult r2 = ring.query(q);
            CHECK(r2.items.empty());
            CHECK(!r2.has_more);
            CHECK(!r2.scan_limited);
            CHECK(!r2.cursor_seq.has_value());
            CHECK_EQ(r2.scanned_chunks, std::uint32_t{1});
        }
    }

    // 3. Backward Bloom false positive + scan_limit_chunks = 1.
    {
        CanRingOptions opts;
        opts.max_bytes = 1024 * 1024;
        opts.chunk_target_bytes = 256;
        CanRingLog ring({"CAN0"}, opts);
        std::int64_t t_ns = 1'000'000LL;
        // Chunk 0 (11 frames): colliding IDs only.
        for (int i = 0; i < 11; ++i)
        {
            ring.append(from_ns(t_ns), 0, colliding_ids[static_cast<std::size_t>(i % 3)], false, false, false, 8,
                        payload);
            t_ns += 1'000'000LL;
        }
        // Chunk 1 (11 frames): 9 x 0x100 + 2 x kTargetId.
        for (int i = 0; i < 9; ++i)
        {
            ring.append(from_ns(t_ns), 0, 0x100u, false, false, false, 8, payload);
            t_ns += 1'000'000LL;
        }
        ring.append(from_ns(t_ns), 0, kTargetId, false, false, false, 8, payload);
        t_ns += 1'000'000LL;
        ring.append(from_ns(t_ns), 0, kTargetId, false, false, false, 8, payload);
        ring.close();
        CHECK_EQ(ring.summary().retention.chunk_count, std::uint32_t{2});

        {
            CanQueryRequest q;
            q.direction = CanScanDirection::Backward;
            q.filter.can_ids = {kTargetId};
            q.limit = 2;
            q.scan_limit_chunks = 64;
            const CanQueryResult r = ring.query(q);
            CHECK_EQ(r.items.size(), std::size_t{2});
            CHECK_EQ(r.items[0].seq, std::uint64_t{21});
            CHECK_EQ(r.items[1].seq, std::uint64_t{22});
            CHECK(!r.has_more);
            CHECK(!r.cursor_seq.has_value());
            CHECK(!r.scan_limited);
            CHECK_EQ(r.scanned_chunks, std::uint32_t{2});
        }
        {
            CanQueryRequest q;
            q.direction = CanScanDirection::Backward;
            q.filter.can_ids = {kTargetId};
            q.limit = 2;
            q.scan_limit_chunks = 1;
            const CanQueryResult r1 = ring.query(q);
            CHECK_EQ(r1.items.size(), std::size_t{2});
            CHECK(r1.has_more);
            CHECK(r1.scan_limited);
            CHECK(r1.cursor_seq.has_value());
            CHECK_EQ(*r1.cursor_seq, std::uint64_t{12});
            CHECK_EQ(r1.scanned_chunks, std::uint32_t{1});

            q.before_seq = r1.cursor_seq;
            const CanQueryResult r2 = ring.query(q);
            CHECK(r2.items.empty());
            CHECK(!r2.has_more);
            CHECK(!r2.scan_limited);
            CHECK(!r2.cursor_seq.has_value());
            CHECK_EQ(r2.scanned_chunks, std::uint32_t{1});
        }
    }

    // 4. True match after a Bloom false-positive gap chunk (Forward & Backward, both CanRingLog and CanLogFileReader).
    {
        CanRingOptions opts;
        opts.max_bytes = 1024 * 1024;
        opts.chunk_target_bytes = 256;
        CanRingLog ring({"CAN0"}, opts);
        std::int64_t t_ns = 1'000'000LL;
        // Chunk 0 (seq 1..11): 2 x kTargetId at seq 1, 2.
        ring.append(from_ns(t_ns), 0, kTargetId, false, false, false, 8, payload);
        t_ns += 1'000'000LL;
        ring.append(from_ns(t_ns), 0, kTargetId, false, false, false, 8, payload);
        t_ns += 1'000'000LL;
        for (int i = 0; i < 9; ++i)
        {
            ring.append(from_ns(t_ns), 0, 0x100u, false, false, false, 8, payload);
            t_ns += 1'000'000LL;
        }
        // Chunk 1 (seq 12..22): Bloom false positive (no kTargetId).
        for (int i = 0; i < 11; ++i)
        {
            ring.append(from_ns(t_ns), 0, colliding_ids[static_cast<std::size_t>(i % 3)], false, false, false, 8,
                        payload);
            t_ns += 1'000'000LL;
        }
        // Chunk 2 (seq 23..25): 1 x kTargetId at seq 25.
        ring.append(from_ns(t_ns), 0, 0x100u, false, false, false, 8, payload);
        t_ns += 1'000'000LL;
        ring.append(from_ns(t_ns), 0, 0x100u, false, false, false, 8, payload);
        t_ns += 1'000'000LL;
        ring.append(from_ns(t_ns), 0, kTargetId, false, false, false, 8, payload);
        ring.close();
        CHECK_EQ(ring.summary().retention.chunk_count, std::uint32_t{3});

        const fs::path log_path = tmp.dir / "gap_match.canlog";
        CHECK(ring.write_file(log_path).empty());
        CanLogFileReader reader;
        CHECK(reader.open(log_path).empty());

        const auto verify_gap = [&](const auto& src) {
            // Forward: page 1 gets seq 1,2 with has_more=true (confirmed by Chunk 2); page 2 gets seq 25, has_more=false.
            CanQueryRequest qf;
            qf.filter.can_ids = {kTargetId};
            qf.limit = 2;
            qf.scan_limit_chunks = 64;
            const CanQueryResult pf1 = src.query(qf);
            CHECK_EQ(pf1.items.size(), std::size_t{2});
            CHECK_EQ(pf1.items[0].seq, std::uint64_t{1});
            CHECK_EQ(pf1.items[1].seq, std::uint64_t{2});
            CHECK(pf1.has_more);
            CHECK(!pf1.scan_limited);
            CHECK(pf1.cursor_seq.has_value());
            CHECK_EQ(*pf1.cursor_seq, std::uint64_t{2});
            CHECK_EQ(pf1.scanned_chunks, std::uint32_t{3});

            qf.after_seq = pf1.cursor_seq;
            const CanQueryResult pf2 = src.query(qf);
            CHECK_EQ(pf2.items.size(), std::size_t{1});
            CHECK_EQ(pf2.items[0].seq, std::uint64_t{25});
            CHECK(!pf2.has_more);
            CHECK(!pf2.cursor_seq.has_value());

            // Backward: page 1 (limit=1) gets seq 25 with has_more=true (confirmed by Chunk 0); page 2 gets seq 1,2.
            CanQueryRequest qb;
            qb.direction = CanScanDirection::Backward;
            qb.filter.can_ids = {kTargetId};
            qb.limit = 1;
            qb.scan_limit_chunks = 64;
            const CanQueryResult pb1 = src.query(qb);
            CHECK_EQ(pb1.items.size(), std::size_t{1});
            CHECK_EQ(pb1.items[0].seq, std::uint64_t{25});
            CHECK(pb1.has_more);
            CHECK(!pb1.scan_limited);
            CHECK(pb1.cursor_seq.has_value());
            CHECK_EQ(*pb1.cursor_seq, std::uint64_t{25});
            CHECK_EQ(pb1.scanned_chunks, std::uint32_t{3});

            qb.before_seq = pb1.cursor_seq;
            qb.limit = 2;
            const CanQueryResult pb2 = src.query(qb);
            CHECK_EQ(pb2.items.size(), std::size_t{2});
            CHECK_EQ(pb2.items[0].seq, std::uint64_t{1});
            CHECK_EQ(pb2.items[1].seq, std::uint64_t{2});
            CHECK(!pb2.has_more);
            CHECK(!pb2.cursor_seq.has_value());

            // Range-cutoff false positive: Chunk 2 passes Bloom because of seq 25, but before_seq = 25
            // excludes seq 25 (max_seq = 24), so Forward limit = 2 must report has_more = false.
            CanQueryRequest qf_cut;
            qf_cut.filter.can_ids = {kTargetId};
            qf_cut.before_seq = 25;
            qf_cut.limit = 2;
            const CanQueryResult pf_cut = src.query(qf_cut);
            CHECK_EQ(pf_cut.items.size(), std::size_t{2});
            CHECK(!pf_cut.has_more);
            CHECK(!pf_cut.cursor_seq.has_value());

            // Symmetric Backward cutoff: Chunk 0 passes Bloom because of seq 1,2, but after_seq = 2
            // excludes them (min_seq = 3), so Backward limit = 1 must report has_more = false.
            CanQueryRequest qb_cut;
            qb_cut.direction = CanScanDirection::Backward;
            qb_cut.filter.can_ids = {kTargetId};
            qb_cut.after_seq = 2;
            qb_cut.limit = 1;
            const CanQueryResult pb_cut = src.query(qb_cut);
            CHECK_EQ(pb_cut.items.size(), std::size_t{1});
            CHECK_EQ(pb_cut.items[0].seq, std::uint64_t{25});
            CHECK(!pb_cut.has_more);
            CHECK(!pb_cut.cursor_seq.has_value());
        };

        verify_gap(ring);
        verify_gap(reader);
    }

    // 5. Empty-ring and inverted/out-of-range buckets() contracts.
    {
        CanRingLog empty_ring({"CAN0"});
        CanBucketsRequest bq;
        bq.bucket_count = 10;
        const CanBucketsResult br = empty_ring.buckets(bq);
        CHECK(br.buckets.empty());
        CHECK(br.complete);
        CHECK(!br.approximate);
        CHECK_EQ(br.scanned_chunks, std::uint32_t{0});

        empty_ring.append(from_ns(10'000'000LL), 0, 0x100u, false, false, false, 8, payload);
        empty_ring.append(from_ns(20'000'000LL), 0, 0x100u, false, false, false, 8, payload);
        empty_ring.close();

        // Explicit from_ns > to_ns -> empty buckets, complete = true.
        CanBucketsRequest bq_inv;
        bq_inv.from_ns = 30'000'000LL;
        bq_inv.to_ns = 10'000'000LL;
        bq_inv.bucket_count = 5;
        const CanBucketsResult br_inv = empty_ring.buckets(bq_inv);
        CHECK(br_inv.buckets.empty());
        CHECK(br_inv.complete);
        CHECK(!br_inv.approximate);

        // Single-sided from_ns > latest_at_ns -> empty buckets, complete = true.
        CanBucketsRequest bq_after;
        bq_after.from_ns = 50'000'000LL;
        bq_after.bucket_count = 5;
        const CanBucketsResult br_after = empty_ring.buckets(bq_after);
        CHECK(br_after.buckets.empty());
        CHECK(br_after.complete);
        CHECK(!br_after.approximate);
    }

    // 6. Approximate buckets() decodes only straddling boundary chunks for explicit [from_ns, to_ns] sub-windows,
    //    eliminating out-of-window overcount and seq leakage while keeping interior chunks header-only.
    {
        CanRingOptions opts;
        opts.max_bytes = 1024 * 1024;
        opts.chunk_target_bytes = 256; // 11 x 24-byte frames per chunk
        CanRingLog ring({"CAN0"}, opts);
        for (int i = 0; i < 44; ++i)
        {
            // Timestamps 0 ms, 1 ms, ..., 43 ms across 4 chunks: [0..10], [11..21], [22..32], [33..43].
            ring.append(from_ns(static_cast<std::int64_t>(i) * 1'000'000LL), 0, 0x100u, false, false, false, 8,
                        payload);
        }
        ring.close();
        CHECK_EQ(ring.summary().retention.chunk_count, std::uint32_t{4});

        // Sub-window [5 ms, 37 ms]: chunks 0 and 3 straddle (decoded), chunks 1 and 2 are interior (header-only).
        // Exact frames in [5 ms, 37 ms] = 33 frames (seq 6..38).
        CanBucketsRequest bq;
        bq.from_ns = 5'000'000LL;
        bq.to_ns = 37'000'000LL;
        bq.bucket_count = 8;
        bq.exact = false;
        const CanBucketsResult br = ring.buckets(bq);
        CHECK(br.approximate);
        CHECK(br.complete);
        CHECK_EQ(br.scanned_chunks, std::uint32_t{2});
        std::uint64_t total = 0;
        std::uint64_t min_seq = std::numeric_limits<std::uint64_t>::max();
        std::uint64_t max_seq = 0;
        for (const CanBucket& b : br.buckets)
        {
            total += b.count;
            if (b.count > 0)
            {
                min_seq = std::min(min_seq, b.first_seq);
                max_seq = std::max(max_seq, b.last_seq);
            }
        }
        CHECK_EQ(total, std::uint64_t{33});
        CHECK_EQ(min_seq, std::uint64_t{6});
        CHECK_EQ(max_seq, std::uint64_t{38});
    }
}

TEST_CASE(can_log_slice_by_8_crc32_matches_bitwise_reference_across_lengths_and_alignments)
{
    auto ref_crc32 = [](std::span<const std::uint8_t> bytes) noexcept -> std::uint32_t {
        std::uint32_t crc = 0xFFFFFFFFu;
        for (std::uint8_t b : bytes)
        {
            crc ^= b;
            for (int bit = 0; bit < 8; ++bit)
            {
                const std::uint32_t mask = -(crc & 1u);
                crc = (crc >> 1) ^ (0xEDB88320u & mask);
            }
        }
        return ~crc;
    };

    std::vector<std::uint8_t> buf(65536 + 16);
    for (std::size_t i = 0; i < buf.size(); ++i)
    {
        buf[i] = static_cast<std::uint8_t>((i * 131u + 17u) & 0xFFu);
    }

    // Lengths 0..128 at all offsets 0..7 (covering unaligned prefix, 8-byte loops, and tail).
    for (std::size_t offset = 0; offset < 8; ++offset)
    {
        for (std::size_t len = 0; len <= 128; ++len)
        {
            const std::span<const std::uint8_t> s(buf.data() + offset, len);
            CHECK_EQ(can_log_crc32(s), ref_crc32(s));
        }
    }
    // 64 KiB payload check.
    const std::span<const std::uint8_t> large(buf.data() + 3, 65536);
    CHECK_EQ(can_log_crc32(large), ref_crc32(large));
}

TEST_CASE(can_log_file_reader_stats_covers_all_chunks_and_j1939_pgns)
{
    TempDirGuard guard{unique_temp_dir("stats")};
    const fs::path file = guard.dir / "stats.canlog";

    CanRingOptions opts;
    opts.max_bytes = 4 * 1024 * 1024;
    opts.chunk_target_bytes = 256; // Forces >30 chunks
    CanRingLog ring({"J1939_CAN", "AUX_CAN"}, opts);

    const std::array<std::uint8_t, 8> d8{1, 2, 3, 4, 5, 6, 7, 8};
    // 300 frames across multiple chunks:
    // - 150x J1939 PDU2 EEC1 (PGN 0xF004, SA 0x00 and 0x03) on J1939_CAN
    // - 100x J1939 PDU1 PropA (PGN 0xEF00, DA 0x21, SA 0x10) on J1939_CAN
    // - 50x Standard ID 0x123 on AUX_CAN
    for (int i = 0; i < 300; ++i)
    {
        const SimTime at = from_ns(static_cast<std::int64_t>(i + 1) * 1'000'000LL);
        if (i < 100)
        {
            ring.append(at, 0, 0x0CF00400u, true, false, false, 8, d8);
        }
        else if (i < 150)
        {
            ring.append(at, 0, 0x0CF00403u, true, false, false, 8, d8);
        }
        else if (i < 250)
        {
            ring.append(at, 0, 0x18EF2110u, true, false, false, 8, d8);
        }
        else
        {
            ring.append(at, 1, 0x123u, false, false, false, 4, std::span(d8).first(4));
        }
    }
    ring.close();
    CHECK(ring.write_file(file).empty());

    CanLogFileReader reader;
    CHECK(reader.open(file).empty());
    CHECK(reader.is_open());
    const std::uint32_t expected_chunks = reader.summary().retention.chunk_count;
    CHECK(expected_chunks > 20);

    const CanStatsResult st = reader.stats();
    CHECK(st.complete);
    CHECK_EQ(st.scanned_frames, std::uint64_t{300});
    CHECK_EQ(st.scanned_chunks, expected_chunks);
    CHECK_EQ(st.by_network.size(), std::size_t{2});
    CHECK(st.by_network[0].first == "J1939_CAN");
    CHECK_EQ(st.by_network[0].second, std::uint64_t{250});
    CHECK(st.by_network[1].first == "AUX_CAN");
    CHECK_EQ(st.by_network[1].second, std::uint64_t{50});

    // 4 distinct (network, id, extended) entries sorted by count desc:
    // 0x0CF00400 (100), 0x18EF2110 (100), 0x0CF00403 (50), 0x123 (50).
    CHECK_EQ(st.by_id.size(), std::size_t{4});
    CHECK_EQ(st.by_id[0].count, std::uint64_t{100});
    CHECK_EQ(st.by_id[1].count, std::uint64_t{100});
    CHECK_EQ(st.by_id[2].count, std::uint64_t{50});
    CHECK_EQ(st.by_id[3].count, std::uint64_t{50});

    // 2 distinct J1939 PGNs: 0xF004 (150, SAs {0x00, 0x03}) and 0xEF00 (100, SAs {0x10}).
    CHECK_EQ(st.by_pgn.size(), std::size_t{2});
    CHECK_EQ(st.by_pgn[0].pgn, std::uint32_t{0x0F004u});
    CHECK_EQ(st.by_pgn[0].count, std::uint64_t{150});
    CHECK(st.by_pgn[0].sources == std::vector<std::uint8_t>({0x00u, 0x03u}));
    CHECK_EQ(st.by_pgn[0].first_at_ns, 1'000'000LL);
    CHECK_EQ(st.by_pgn[0].last_at_ns, 150'000'000LL);

    CHECK_EQ(st.by_pgn[1].pgn, std::uint32_t{0x0EF00u});
    CHECK_EQ(st.by_pgn[1].count, std::uint64_t{100});
    CHECK(st.by_pgn[1].sources == std::vector<std::uint8_t>({0x10u}));
    CHECK_EQ(st.by_pgn[1].first_at_ns, 151'000'000LL);
    CHECK_EQ(st.by_pgn[1].last_at_ns, 250'000'000LL);

    // Unclean-close forward recovery must tally per-network total_frames matching retained chunks.
    {
        const fs::path unclean = guard.dir / "stats_unclean.canlog";
        fs::copy_file(file, unclean, fs::copy_options::overwrite_existing);
        const std::uintmax_t sz = fs::file_size(unclean);
        CHECK(sz > 64);
        fs::resize_file(unclean, sz - 32); // Truncate footer -> triggers forward chunk recovery

        CanLogFileReader r_unclean;
        CHECK(r_unclean.open(unclean).empty());
        const CanStatsResult st_u = r_unclean.stats();
        CHECK(!st_u.retention.clean_close);
        CHECK(!st_u.complete);
        CHECK_EQ(st_u.scanned_frames, std::uint64_t{300});
        CHECK_EQ(st_u.can_networks.size(), std::size_t{2});
        CHECK_EQ(st_u.can_networks[0].total_frames, std::uint64_t{250});
        CHECK_EQ(st_u.can_networks[1].total_frames, std::uint64_t{50});
    }
}

TEST_CASE(can_log_diff_fast_skip_network_order_watermark_and_eviction)
{
    TempDirGuard guard{unique_temp_dir("diff")};
    const std::array<std::uint8_t, 8> d8{1, 2, 3, 4, 5, 6, 7, 8};
    const std::array<std::uint8_t, 8> d8_alt{9, 8, 7, 6, 5, 4, 3, 2};

    auto write_ring = [&](const fs::path& p, CanRingLog& ring) {
        ring.close();
        CHECK(ring.write_file(p).empty());
    };

    // 1. >264 chunks identical self-diff -> 100% fast-skipped, identical == true, 0 chunks decoded.
    {
        CanRingOptions opts;
        opts.max_bytes = 4 * 1024 * 1024;
        opts.chunk_target_bytes = 256; // 10 frames/chunk -> ~300 chunks for 3000 frames (>256!)
        CanRingLog ring({"CAN_A", "CAN_B"}, opts);
        for (int i = 0; i < 3000; ++i)
        {
            ring.append(from_ns(static_cast<std::int64_t>(i + 1) * 1'000'000LL), static_cast<std::uint16_t>(i & 1),
                        0x100u + static_cast<std::uint32_t>(i % 8), false, false, false, 8, d8);
        }
        const fs::path p = guard.dir / "many_chunks.canlog";
        write_ring(p, ring);

        CanLogFileReader r1;
        CanLogFileReader r2;
        CHECK(r1.open(p).empty());
        CHECK(r2.open(p).empty());
        const std::uint32_t chunks_count = r1.summary().retention.chunk_count;
        CHECK(chunks_count >= 270);

        const CanDiffResult d = diff_can_logs(r1, r2);
        CHECK(d.identical);
        CHECK(!d.requested_evicted_before);
        CHECK(!d.requested_evicted_after);
        CHECK_EQ(d.total_before, std::uint64_t{0});
        CHECK_EQ(d.total_after, std::uint64_t{0});
        CHECK_EQ(d.fast_skipped_chunks, chunks_count);
        CHECK_EQ(d.scanned_chunks_before, std::uint32_t{0});
        CHECK_EQ(d.scanned_chunks_after, std::uint32_t{0});
        CHECK(d.only_before.empty());
        CHECK(d.only_after.empty());
    }

    // 2. Same frames written with reversed network table order -> identical == true (network name comparison).
    {
        CanRingOptions opts;
        opts.chunk_target_bytes = 64;
        CanRingLog ra({"CAN_A", "CAN_B"}, opts);
        CanRingLog rb({"CAN_B", "CAN_A"}, opts);
        for (int i = 0; i < 20; ++i)
        {
            const SimTime at = from_ns(static_cast<std::int64_t>(i) * 1'000'000LL);
            const std::uint16_t na = static_cast<std::uint16_t>(i & 1);
            const std::uint16_t nb = static_cast<std::uint16_t>(1 - na);
            ra.append(at, na, 0x200u, false, false, false, 8, d8);
            rb.append(at, nb, 0x200u, false, false, false, 8, d8);
        }
        const fs::path pa = guard.dir / "net_order_a.canlog";
        const fs::path pb = guard.dir / "net_order_b.canlog";
        write_ring(pa, ra);
        write_ring(pb, rb);

        CanLogFileReader r_a;
        CanLogFileReader r_b;
        CHECK(r_a.open(pa).empty());
        CHECK(r_b.open(pb).empty());
        const CanDiffResult d = diff_can_logs(r_a, r_b);
        CHECK(d.identical);
        CHECK_EQ(d.total_before, std::uint64_t{0});
        CHECK_EQ(d.total_after, std::uint64_t{0});
    }

    // 3. Single-frame modification + from_ns/to_ns bounds + max_diffs cap.
    {
        CanRingOptions opts;
        opts.chunk_target_bytes = 256; // ~10 frames/chunk -> ~12 chunks for 120 frames
        CanRingLog ra({"CAN0"}, opts);
        CanRingLog rb({"CAN0"}, opts);
        for (int i = 0; i < 120; ++i)
        {
            const SimTime at = from_ns(static_cast<std::int64_t>(i) * 1'000'000LL);
            ra.append(at, 0, 0x100u, false, false, false, 8, d8);
            rb.append(at, 0, 0x100u, false, false, false, 8, (i == 55 || i == 95) ? d8_alt : d8);
        }
        const fs::path pa = guard.dir / "mod_a.canlog";
        const fs::path pb = guard.dir / "mod_b.canlog";
        write_ring(pa, ra);
        write_ring(pb, rb);

        CanLogFileReader r_a;
        CanLogFileReader r_b;
        CHECK(r_a.open(pa).empty());
        CHECK(r_b.open(pb).empty());

        // Full diff with max_diffs = 1 caps sample list at 1 while still detecting identical == false and exact totals = 2.
        CanDiffOptions opt1;
        opt1.max_diffs = 1;
        const CanDiffResult d1 = diff_can_logs(r_a, r_b, opt1);
        CHECK(!d1.identical);
        CHECK_EQ(d1.total_before, std::uint64_t{2});
        CHECK_EQ(d1.total_after, std::uint64_t{2});
        CHECK_EQ(d1.only_before.size(), std::size_t{1});
        CHECK_EQ(d1.only_after.size(), std::size_t{1});
        CHECK_EQ(d1.only_before[0].at_ns, 55'000'000LL);
        CHECK_EQ(d1.only_after[0].at_ns, 55'000'000LL);
        CHECK(d1.fast_skipped_chunks >= 8); // >=8 of ~12 chunks untouched

        // Window [0..50 ms] excludes both diffs -> identical == true.
        CanDiffOptions opt_win;
        opt_win.from_ns = 0;
        opt_win.to_ns = 50'000'000LL;
        const CanDiffResult dw = diff_can_logs(r_a, r_b, opt_win);
        CHECK(dw.identical);
        CHECK_EQ(dw.total_before, std::uint64_t{0});
        CHECK_EQ(dw.total_after, std::uint64_t{0});
    }

    // 4. Evicted frames force identical == false even when diffing a file against itself!
    {
        CanRingOptions opts;
        opts.max_bytes = 600;
        opts.chunk_target_bytes = 120;
        CanRingLog ring({"CAN0"}, opts);
        for (int i = 0; i < 80; ++i)
        {
            ring.append(from_ns(static_cast<std::int64_t>(i + 1) * 1'000'000LL), 0, 0x100u, false, false, false, 8, d8);
        }
        const fs::path p = guard.dir / "evicted.canlog";
        write_ring(p, ring);

        CanLogFileReader r1;
        CanLogFileReader r2;
        CHECK(r1.open(p).empty());
        CHECK(r2.open(p).empty());
        CHECK(r1.summary().retention.dropped_frames > 0);

        const CanDiffResult d = diff_can_logs(r1, r2);
        CHECK(!d.identical);
        CHECK(d.requested_evicted_before);
        CHECK(d.requested_evicted_after);
        CHECK(d.only_before.empty());
        CHECK(d.only_after.empty());

        // Restricting from_ns strictly past dropped_before_ns avoids the evicted region -> identical == true.
        const auto oldest = r1.summary().retention.oldest_at_ns;
        CHECK(oldest.has_value());
        CanDiffOptions opt_after;
        opt_after.from_ns = *oldest + 1;
        const CanDiffResult d_after = diff_can_logs(r1, r2, opt_after);
        CHECK(d_after.identical);
        CHECK(!d_after.requested_evicted_before);
        CHECK(!d_after.requested_evicted_after);

        // Unclean-close evicted .canlog lacks per-network drop bounds, so diff must stay conservative
        // (identical == false) for any [from_ns, to_ns], even past oldest_at_ns.
        const fs::path p_unclean = guard.dir / "evicted_unclean.canlog";
        fs::copy_file(p, p_unclean, fs::copy_options::overwrite_existing);
        const std::uintmax_t sz = fs::file_size(p_unclean);
        CHECK(sz > 64);
        fs::resize_file(p_unclean, sz - 32);
        CanLogFileReader ru1;
        CanLogFileReader ru2;
        CHECK(ru1.open(p_unclean).empty());
        CHECK(ru2.open(p_unclean).empty());
        CHECK(!ru1.summary().retention.clean_close);
        CHECK(ru1.summary().retention.dropped_frames > 0);
        const CanDiffResult du = diff_can_logs(ru1, ru2, opt_after);
        CHECK(!du.identical);
        CHECK(du.requested_evicted_before);
        CHECK(du.requested_evicted_after);
    }
}
