// SPDX-License-Identifier: MIT
//
// Unit, parity, error-path, and multi-threaded concurrency tests for the unified `latest()` engine
// (`CanRingLog::latest`, `CanLogFileReader::latest`), `CanLogFileReader::open_handle`, and the
// private C ABI (`vehicle_sil_can_log_c` / `vehicle_sil/can_log/c_api.h`).
#include "test_harness.hpp"
#include "vehicle_sil/can_log/c_api.h"
#include "vehicle_sil/can_log/can_log.hpp"

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <optional>
#include <random>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace fs = std::filesystem;
using namespace vehicle_sil;
using namespace vehicle_sil::can_log;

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
                         ("vsil_can_log_c_api_" + std::string(tag) + "_" + std::to_string(counter.fetch_add(1)) + "_" +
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

struct RawTestHandle
{
    std::intptr_t value = -1;

    explicit RawTestHandle(const fs::path& p)
    {
#ifdef _WIN32
        const HANDLE h = ::CreateFileW(p.c_str(), GENERIC_READ,
                                       FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                                       FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h != INVALID_HANDLE_VALUE && h != nullptr)
        {
            value = reinterpret_cast<std::intptr_t>(h);
        }
#else
        const int fd = ::open(p.c_str(), O_RDONLY | O_CLOEXEC);
        if (fd >= 0)
        {
            value = static_cast<std::intptr_t>(fd);
        }
#endif
    }

    ~RawTestHandle() { close_now(); }

    RawTestHandle(const RawTestHandle&) = delete;
    RawTestHandle& operator=(const RawTestHandle&) = delete;

    void close_now() noexcept
    {
        if (value == -1)
        {
            return;
        }
#ifdef _WIN32
        ::CloseHandle(reinterpret_cast<HANDLE>(value));
#else
        ::close(static_cast<int>(value));
#endif
        value = -1;
    }
};

std::string path_to_utf8(const fs::path& p)
{
    const std::u8string u8 = p.u8string();
    return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
}

void put_u16_le(std::uint8_t* dst, std::uint16_t v) noexcept
{
    dst[0] = static_cast<std::uint8_t>(v & 0xFFu);
    dst[1] = static_cast<std::uint8_t>((v >> 8) & 0xFFu);
}

void put_u32_le(std::uint8_t* dst, std::uint32_t v) noexcept
{
    dst[0] = static_cast<std::uint8_t>(v & 0xFFu);
    dst[1] = static_cast<std::uint8_t>((v >> 8) & 0xFFu);
    dst[2] = static_cast<std::uint8_t>((v >> 16) & 0xFFu);
    dst[3] = static_cast<std::uint8_t>((v >> 24) & 0xFFu);
}

void put_u64_le(std::uint8_t* dst, std::uint64_t v) noexcept
{
    for (int i = 0; i < 8; ++i)
    {
        dst[i] = static_cast<std::uint8_t>((v >> (8 * i)) & 0xFFu);
    }
}

void put_i64_le(std::uint8_t* dst, std::int64_t v) noexcept
{
    put_u64_le(dst, static_cast<std::uint64_t>(v));
}

// Writes a valid single-chunk `.canlog` (recovered cleanly via forward chunk recovery or with clean footer)
// allowing raw negative timestamps (`at_ns < 0`) to test untimed-frame interval preservation.
void write_raw_untimed_canlog(const fs::path& path)
{
    // Network table: 1 network "CAN0" -> u16(4) + "CAN0" = 6 bytes -> aligned to 8 bytes -> chunks_offset = 72.
    std::vector<std::uint8_t> payload;
    const auto add_raw = [&](std::int64_t at_ns, std::uint32_t id, std::uint8_t dlc,
                             std::initializer_list<std::uint8_t> bytes) {
        const std::size_t off = payload.size();
        payload.resize(off + 16 + bytes.size(), 0);
        put_i64_le(payload.data() + off + 0, at_ns);
        put_u32_le(payload.data() + off + 8, id);
        put_u16_le(payload.data() + off + 12, 0);
        payload[off + 14] = static_cast<std::uint8_t>(dlc & 0x0Fu);
        payload[off + 15] = static_cast<std::uint8_t>(bytes.size());
        std::size_t k = 0;
        for (const std::uint8_t b : bytes)
        {
            payload[off + 16 + k++] = b;
        }
    };

    // Key 0x100: untimed (-1) -> timed (10ms) -> untimed (-1) -> timed (35ms) -> untimed (-1)
    add_raw(-1, 0x100, 2, {0x01, 0x02});
    add_raw(10'000'000LL, 0x100, 2, {0x03, 0x04});
    add_raw(-1, 0x100, 3, {0x05, 0x06, 0x07});
    add_raw(35'000'000LL, 0x100, 1, {0x08});
    add_raw(-1, 0x100, 4, {0x09, 0x0A, 0x0B, 0x0C});
    // Key 0x200: only untimed frames (-1, -5) -> last_at_ns = nullopt, last_interval_ns = nullopt
    add_raw(-1, 0x200, 1, {0xAA});
    add_raw(-5, 0x200, 1, {0xBB});

    const std::uint32_t crc = can_log_crc32(payload);
    std::vector<std::uint8_t> file_bytes;
    file_bytes.resize(72 + kCanLogChunkHeaderBytes + payload.size(), 0);

    // File header (64 bytes)
    std::memcpy(file_bytes.data() + 0, kCanLogFileMagic.data(), 8);
    put_u16_le(file_bytes.data() + 8, kCanLogFormatVersion);
    put_u16_le(file_bytes.data() + 10, static_cast<std::uint16_t>(kCanLogFileHeaderBytes));
    put_u32_le(file_bytes.data() + 12, kCanLogFileFlagLittleEndian);
    put_u64_le(file_bytes.data() + 16, kDefaultCanMaxBytes);
    put_u32_le(file_bytes.data() + 24, kDefaultCanChunkTargetBytes);
    put_u32_le(file_bytes.data() + 28, 1);  // network_count = 1
    put_u64_le(file_bytes.data() + 32, 64); // net_table_offset
    put_u64_le(file_bytes.data() + 40, 72); // chunks_offset

    // Network table at 64..70 ("CAN0")
    put_u16_le(file_bytes.data() + 64, 4);
    std::memcpy(file_bytes.data() + 66, "CAN0", 4);

    // Chunk header at 72..264
    std::uint8_t* ch = file_bytes.data() + 72;
    std::memcpy(ch + 0, kCanLogChunkMagic.data(), 4);
    ch[4] = kCanLogCodecNone;
    ch[5] = kCanChunkFlagHasStd;
    put_u64_le(ch + 8, 1);  // first_seq
    put_u32_le(ch + 16, 7); // frame_count
    put_u32_le(ch + 20, static_cast<std::uint32_t>(payload.size()));
    put_u32_le(ch + 24, static_cast<std::uint32_t>(payload.size()));
    put_u32_le(ch + 28, crc);
    put_i64_le(ch + 32, -5);
    put_i64_le(ch + 40, 35'000'000LL);
    put_u64_le(ch + 48, 1ULL);
    put_u64_le(ch + 56, 72ULL);

    std::memcpy(ch + kCanLogChunkHeaderBytes, payload.data(), payload.size());

    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out.write(reinterpret_cast<const char*>(file_bytes.data()), static_cast<std::streamsize>(file_bytes.size()));
    out.close();
    CHECK(static_cast<bool>(out));
}

void assert_latest_parity(const CanLatestResult& a, const CanLatestResult& b, const vsl_can_latest_result& c)
{
    CHECK_EQ(a.retention.retained_frames, b.retention.retained_frames);
    CHECK_EQ(a.retention.total_frames, b.retention.total_frames);
    CHECK_EQ(a.retention.dropped_frames, b.retention.dropped_frames);
    CHECK_EQ(a.retention.chunk_count, b.retention.chunk_count);
    CHECK_EQ(a.retention.oldest_seq, b.retention.oldest_seq);
    CHECK_EQ(a.retention.latest_seq, b.retention.latest_seq);
    CHECK(a.can_networks == b.can_networks);
    CHECK_EQ(a.overflow, b.overflow);
    CHECK_EQ(a.entries.size(), b.entries.size());

    CHECK_EQ(c.retention.retained_frames, a.retention.retained_frames);
    CHECK_EQ(c.retention.total_frames, a.retention.total_frames);
    CHECK_EQ(c.retention.dropped_frames, a.retention.dropped_frames);
    CHECK_EQ(c.retention.chunk_count, a.retention.chunk_count);
    CHECK_EQ(c.network_count, a.can_networks.size());
    CHECK_EQ(c.entry_count, a.entries.size());
    CHECK_EQ(c.overflow, a.overflow);

    for (std::size_t i = 0; i < a.can_networks.size(); ++i)
    {
        CHECK(std::string(c.networks[i]) == a.can_networks[i]);
    }

    for (std::size_t i = 0; i < a.entries.size(); ++i)
    {
        const CanLatestEntry& ea = a.entries[i];
        const CanLatestEntry& eb = b.entries[i];
        const vsl_can_latest_entry& ec = c.entries[i];

        CHECK_EQ(ea.latest.seq, eb.latest.seq);
        CHECK_EQ(ea.latest.at_ns, eb.latest.at_ns);
        CHECK_EQ(ea.latest.net_idx, eb.latest.net_idx);
        CHECK_EQ(ea.latest.id, eb.latest.id);
        CHECK_EQ(ea.latest.flags, eb.latest.flags);
        CHECK_EQ(ea.latest.dlc, eb.latest.dlc);
        CHECK_EQ(ea.latest.data_len, eb.latest.data_len);
        CHECK(std::memcmp(ea.latest.data.data(), eb.latest.data.data(), ea.latest.data_len) == 0);
        CHECK(ea.prev_data == eb.prev_data);
        CHECK(ea.prev_dlc == eb.prev_dlc);
        CHECK_EQ(ea.count, eb.count);
        CHECK(ea.last_interval_ns == eb.last_interval_ns);
        CHECK(ea.last_at_ns == eb.last_at_ns);

        CHECK_EQ(ec.latest.seq, ea.latest.seq);
        CHECK_EQ(ec.latest.at_ns, ea.latest.at_ns);
        CHECK_EQ(ec.latest.net_idx, ea.latest.net_idx);
        CHECK_EQ(ec.latest.id, ea.latest.id);
        CHECK_EQ(ec.latest.flags, ea.latest.flags);
        CHECK_EQ(ec.latest.dlc, ea.latest.dlc);
        CHECK_EQ(ec.latest.data_len, ea.latest.data_len);
        CHECK(std::memcmp(ec.latest.data, ea.latest.data.data(), ea.latest.data_len) == 0);
        CHECK_EQ(ec.count, ea.count);
        CHECK_EQ(ec.has_prev_data != 0, ea.prev_data.has_value());
        if (ea.prev_data)
        {
            CHECK_EQ(static_cast<std::size_t>(ec.prev_data_len), ea.prev_data->size());
            if (!ea.prev_data->empty())
            {
                CHECK(std::memcmp(ec.prev_data, ea.prev_data->data(), ea.prev_data->size()) == 0);
            }
        }
        CHECK_EQ(ec.has_prev_dlc != 0, ea.prev_dlc.has_value());
        if (ea.prev_dlc)
        {
            CHECK_EQ(ec.prev_dlc, *ea.prev_dlc);
        }
        CHECK_EQ(ec.has_last_interval_ns != 0, ea.last_interval_ns.has_value());
        if (ea.last_interval_ns)
        {
            CHECK_EQ(ec.last_interval_ns, *ea.last_interval_ns);
        }
        CHECK_EQ(ec.has_last_at_ns != 0, ea.last_at_ns.has_value());
        if (ea.last_at_ns)
        {
            CHECK_EQ(ec.last_at_ns, *ea.last_at_ns);
        }
    }
}

} // namespace

TEST_CASE(latest_5000_frame_ring_file_and_c_abi_exact_parity)
{
    TempDirGuard tmp{unique_temp_dir("parity5000")};
    CanRingOptions opts;
    opts.max_bytes = 16 * 1024 * 1024;
    opts.chunk_target_bytes = 4096; // ~30+ sealed chunks + active tail
    CanRingLog ring({"CAN_A", "CAN_B", "FD_NET"}, opts);

    // Frame 1: early stalled key on CAN_A (0x055 std) — must stay at index 0 in insertion order.
    const std::array<std::uint8_t, 2> early_bytes{0xDE, 0xAD};
    CHECK_EQ(ring.append(from_ns(1'000'000LL), 0, 0x055, false, false, false, 2, early_bytes), 1u);

    // Frame 2 & 3: RTR DLC-only change on CAN_B (0x321 std, rtr=true, dlc 4 -> 8, empty data).
    CHECK_EQ(ring.append(from_ns(2'000'000LL), 1, 0x321, false, true, false, 4, {}), 2u);
    CHECK_EQ(ring.append(from_ns(5'000'000LL), 1, 0x321, false, true, false, 8, {}), 3u);

    // Frame 4 & 5: same numeric ID 0x180 as standard vs extended on CAN_A (must be distinct keys!).
    const std::array<std::uint8_t, 4> std_payload{1, 2, 3, 4};
    const std::array<std::uint8_t, 4> ext_payload{5, 6, 7, 8};
    CHECK_EQ(ring.append(from_ns(6'000'000LL), 0, 0x180, false, false, false, 4, std_payload), 4u);
    CHECK_EQ(ring.append(from_ns(7'000'000LL), 0, 0x180, true, false, false, 4, ext_payload), 5u);

    // Remaining 4,995 frames (total = 5,000 frames) including 64-byte CAN FD frames and large ns deltas.
    constexpr std::int64_t kBaseLargeNs = 10'000'000'000'000LL; // 10,000 s in ns
    for (std::size_t i = 5; i < 5000; ++i)
    {
        const std::uint16_t net_idx = static_cast<std::uint16_t>(i % 3u);
        const bool is_fd = (net_idx == 2u);
        const bool is_ext = (i % 2u == 0u);
        const std::uint32_t cid = is_ext ? (0x0CF00400u + static_cast<std::uint32_t>(i % 32u))
                                         : (0x200u + static_cast<std::uint32_t>(i % 16u));
        std::array<std::uint8_t, 64> buf{};
        const std::size_t len = is_fd ? 64u : 8u;
        for (std::size_t b = 0; b < len; ++b)
        {
            buf[b] = static_cast<std::uint8_t>((i + b) & 0xFFu);
        }
        const std::int64_t at_ns = kBaseLargeNs + static_cast<std::int64_t>(i) * 1'000'123LL;
        CHECK_EQ(ring.append(from_ns(at_ns), net_idx, cid, is_ext, false, is_fd, is_fd ? 15u : 8u,
                             std::span<const std::uint8_t>(buf.data(), len)),
                 static_cast<std::uint64_t>(i + 1));
    }

    // Query live ring BEFORE close() (active_chunk_ non-empty) and AFTER write_file().
    const CanLatestResult live_res = ring.latest();
    CHECK_EQ(live_res.retention.retained_frames, 5000u);
    CHECK(live_res.retention.chunk_count > 10u);
    CHECK_EQ(live_res.overflow, 0u);
    CHECK(live_res.entries.size() > 20u);

    // Verify early stalled key 0x055 is still first, count == 1, prev_data/prev_dlc/last_interval_ns == nullopt.
    CHECK_EQ(live_res.entries[0].latest.net_idx, 0u);
    CHECK_EQ(live_res.entries[0].latest.id, 0x055u);
    CHECK(!live_res.entries[0].latest.extended());
    CHECK_EQ(live_res.entries[0].count, 1u);
    CHECK(!live_res.entries[0].prev_data.has_value());
    CHECK(!live_res.entries[0].prev_dlc.has_value());
    CHECK(!live_res.entries[0].last_interval_ns.has_value());
    CHECK(live_res.entries[0].last_at_ns == std::optional<std::int64_t>{1'000'000LL});

    // Verify RTR DLC-only change at index 1: prev_data is empty vector, prev_dlc == 4, latest.dlc == 8!
    CHECK_EQ(live_res.entries[1].latest.id, 0x321u);
    CHECK(live_res.entries[1].latest.rtr());
    CHECK_EQ(live_res.entries[1].latest.dlc, 8u);
    CHECK(live_res.entries[1].prev_data.has_value());
    CHECK(live_res.entries[1].prev_data->empty());
    CHECK(live_res.entries[1].prev_dlc == std::optional<std::uint8_t>{4u});
    CHECK_EQ(live_res.entries[1].count, 2u);
    CHECK(live_res.entries[1].last_interval_ns == std::optional<std::int64_t>{3'000'000LL});

    // Verify 0x180 std and 0x180 ext are distinct entries at indices 2 and 3.
    CHECK_EQ(live_res.entries[2].latest.id, 0x180u);
    CHECK(!live_res.entries[2].latest.extended());
    CHECK_EQ(live_res.entries[3].latest.id, 0x180u);
    CHECK(live_res.entries[3].latest.extended());

    const fs::path log_path = tmp.dir / "parity5000.canlog";
    ring.close();
    CHECK(ring.write_file(log_path).empty());

    const CanLatestResult closed_ring_res = ring.latest();
    CanLogFileReader file_reader;
    CHECK(file_reader.open(log_path).empty());
    const CanLatestResult file_res = file_reader.latest();

    vsl_can_log_reader* c_reader = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&c_reader), VSL_CAN_LOG_OK);
    const std::string utf8_log = path_to_utf8(log_path);
    CHECK_EQ(vsl_can_log_reader_open(c_reader, utf8_log.c_str()), VSL_CAN_LOG_OK);

    vsl_can_latest_result c_res{};
    CHECK_EQ(vsl_can_log_reader_latest(c_reader, kDefaultCanLatestMaxKeys, &c_res), VSL_CAN_LOG_OK);
    assert_latest_parity(closed_ring_res, file_res, c_res);
    vsl_can_log_latest_result_free(&c_res);
    vsl_can_log_reader_destroy(c_reader);
}

TEST_CASE(latest_max_keys_overflow_eviction_and_untimed_preservation)
{
    TempDirGuard tmp{unique_temp_dir("evict_overflow")};

    // 1. Small ring buffer that evicts older chunks: CanRingLog, CanLogFileReader, and C ABI agree identically.
    CanRingOptions small_opts;
    small_opts.max_bytes = 2048;
    small_opts.chunk_target_bytes = 256;
    CanRingLog small_ring({"CAN0", "CAN1"}, small_opts);

    CHECK(unit::throws<std::invalid_argument>([&] { static_cast<void>(small_ring.latest(0)); }));

    for (std::size_t i = 0; i < 400; ++i)
    {
        const std::array<std::uint8_t, 8> data{
            static_cast<std::uint8_t>(i & 0xFFu),
            static_cast<std::uint8_t>((i >> 8) & 0xFFu),
            0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF,
        };
        small_ring.append(from_ns(static_cast<std::int64_t>((i + 1) * 500'000LL)),
                          static_cast<std::uint16_t>(i & 1u),
                          0x100u + static_cast<std::uint32_t>(i % 12u),
                          false, false, false, 8, data);
    }
    small_ring.close();
    const CanLatestResult ring_full = small_ring.latest();
    CHECK(ring_full.retention.dropped_frames > 0u);
    CHECK(ring_full.retention.oldest_seq > 1u);

    const fs::path evicted_path = tmp.dir / "evicted.canlog";
    CHECK(small_ring.write_file(evicted_path).empty());

    CanLogFileReader freader;
    CHECK(freader.open(evicted_path).empty());
    CHECK(unit::throws<std::invalid_argument>([&] { static_cast<void>(freader.latest(0)); }));

    vsl_can_log_reader* creader = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&creader), VSL_CAN_LOG_OK);
    const std::string utf8_evicted = path_to_utf8(evicted_path);
    CHECK_EQ(vsl_can_log_reader_open(creader, utf8_evicted.c_str()), VSL_CAN_LOG_OK);

    vsl_can_latest_result c_full{};
    CHECK_EQ(vsl_can_log_reader_latest(creader, 4096, &c_full), VSL_CAN_LOG_OK);
    assert_latest_parity(ring_full, freader.latest(), c_full);
    vsl_can_log_latest_result_free(&c_full);

    // Capped max_keys = 4: tracks first 4 keys without evicting them, counts remaining frames in overflow.
    const CanLatestResult ring_capped = small_ring.latest(4);
    const CanLatestResult file_capped = freader.latest(4);
    vsl_can_latest_result c_capped{};
    CHECK_EQ(vsl_can_log_reader_latest(creader, 4, &c_capped), VSL_CAN_LOG_OK);
    CHECK_EQ(ring_capped.entries.size(), 4u);
    CHECK(ring_capped.overflow > 0u);
    std::uint64_t tracked_sum = 0;
    for (const CanLatestEntry& e : ring_capped.entries)
    {
        tracked_sum += e.count;
    }
    CHECK_EQ(tracked_sum + ring_capped.overflow, ring_capped.retention.retained_frames);
    assert_latest_parity(ring_capped, file_capped, c_capped);
    vsl_can_log_latest_result_free(&c_capped);
    vsl_can_log_reader_destroy(creader);

    // 2. Untimed frames (`at_ns < 0`) preserve last_interval_ns and last_at_ns across untimed updates.
    const fs::path untimed_path = tmp.dir / "untimed.canlog";
    write_raw_untimed_canlog(untimed_path);
    CanLogFileReader ureader;
    CHECK(ureader.open(untimed_path).empty());
    const CanLatestResult ures = ureader.latest();
    CHECK_EQ(ures.entries.size(), 2u);
    // 0x100 saw (-1, 10ms, -1, 35ms, -1): count=5, latest.at_ns=-1, last_at_ns=35ms, last_interval_ns=25ms!
    CHECK_EQ(ures.entries[0].latest.id, 0x100u);
    CHECK_EQ(ures.entries[0].count, 5u);
    CHECK_EQ(ures.entries[0].latest.at_ns, -1);
    CHECK(ures.entries[0].prev_dlc == std::optional<std::uint8_t>{1u});
    CHECK(ures.entries[0].last_at_ns == std::optional<std::int64_t>{35'000'000LL});
    CHECK(ures.entries[0].last_interval_ns == std::optional<std::int64_t>{25'000'000LL});
    // 0x200 saw only (-1, -5): count=2, last_at_ns=nullopt, last_interval_ns=nullopt!
    CHECK_EQ(ures.entries[1].latest.id, 0x200u);
    CHECK_EQ(ures.entries[1].count, 2u);
    CHECK(!ures.entries[1].last_at_ns.has_value());
    CHECK(!ures.entries[1].last_interval_ns.has_value());
}

TEST_CASE(c_api_lifecycle_open_handle_errors_and_cursor_paging)
{
    TempDirGuard tmp{unique_temp_dir("lifecycle")};
    CHECK_EQ(vsl_can_log_c_abi_version(), VSL_CAN_LOG_C_ABI_VERSION);

    // Null & invalid-arg checks across C ABI boundary (zero exceptions).
    CHECK_EQ(vsl_can_log_reader_create(nullptr), VSL_CAN_LOG_ERR_INVALID_ARG);
    CHECK(std::strlen(vsl_can_log_last_error()) > 0u);
    vsl_can_log_reader_destroy(nullptr);
    vsl_can_log_summary_result_free(nullptr);
    vsl_can_log_latest_result_free(nullptr);
    vsl_can_log_query_result_free(nullptr);

    vsl_can_log_reader* reader = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&reader), VSL_CAN_LOG_OK);
    CHECK(reader != nullptr);

    uint8_t is_open = 1;
    CHECK_EQ(vsl_can_log_reader_is_open(reader, &is_open), VSL_CAN_LOG_OK);
    CHECK_EQ(is_open, 0u);

    vsl_can_latest_result unopened_lat{};
    CHECK_EQ(vsl_can_log_reader_latest(reader, 16, &unopened_lat), VSL_CAN_LOG_ERR_NOT_OPEN);
    CHECK_EQ(vsl_can_log_reader_open(reader, ""), VSL_CAN_LOG_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_log_reader_open_handle(reader, -1, nullptr), VSL_CAN_LOG_ERR_INVALID_ARG);
#ifndef _WIN32
    CHECK_EQ(vsl_can_log_reader_open_handle(reader, -2, nullptr), VSL_CAN_LOG_ERR_INVALID_ARG);
#endif

    // Build a multi-chunk file with 250 frames for cursor-paged query & open_handle verification.
    CanRingOptions opts;
    opts.max_bytes = 4 * 1024 * 1024;
    opts.chunk_target_bytes = 512;
    CanRingLog ring({"J1939_CAN", "BODY_CAN"}, opts);
    for (std::size_t i = 0; i < 250; ++i)
    {
        const std::array<std::uint8_t, 8> data{
            static_cast<std::uint8_t>(i & 0xFFu), 1, 2, 3, 4, 5, 6, 7,
        };
        const bool ext = (i % 2u == 0u);
        const std::uint32_t cid = ext ? (0x0CF00400u | static_cast<std::uint32_t>(i % 4u)) : 0x123u;
        ring.append(from_ns(static_cast<std::int64_t>((i + 1) * 1'000'000LL)),
                    static_cast<std::uint16_t>(i % 2u), cid, ext, false, false, 8, data);
    }
    ring.close();
    const fs::path log_path = tmp.dir / "paged.canlog";
    CHECK(ring.write_file(log_path).empty());
    const std::string utf8_path = path_to_utf8(log_path);

    // Open via OS handle duplication (`open_handle`), close caller's handle immediately, and unlink file on disk!
    {
        RawTestHandle raw_h(log_path);
        CHECK(raw_h.value != -1);
        CHECK_EQ(vsl_can_log_reader_open_handle(reader, raw_h.value, utf8_path.c_str()), VSL_CAN_LOG_OK);
        raw_h.close_now();
    }
    CHECK_EQ(vsl_can_log_reader_is_open(reader, &is_open), VSL_CAN_LOG_OK);
    CHECK_EQ(is_open, 1u);

    uint8_t id_present = 0;
    vsl_can_file_identity open_id{};
    CHECK_EQ(vsl_can_log_reader_open_file_identity(reader, &id_present, &open_id), VSL_CAN_LOG_OK);
    CHECK_EQ(id_present, 1u);

    uint8_t changed = 1;
    CHECK_EQ(vsl_can_log_reader_has_changed_on_disk(reader, &changed), VSL_CAN_LOG_OK);
    CHECK_EQ(changed, 0u);

    // Zero-limit probe (`limit = 0, zero_limit_probe = 1`) reports `has_more = 1` with 0 items and no cursor.
    {
        vsl_can_query_request zreq{};
        zreq.extended = -1;
        zreq.rtr = -1;
        zreq.fd = -1;
        zreq.da_kind = VSL_CAN_DA_KIND_ANY;
        zreq.direction = VSL_CAN_DIRECTION_FORWARD;
        zreq.limit = 0;
        zreq.zero_limit_probe = 1;
        zreq.scan_limit_chunks = 2;
        vsl_can_query_result zres{};
        CHECK_EQ(vsl_can_log_reader_query(reader, &zreq, &zres), VSL_CAN_LOG_OK);
        CHECK_EQ(zres.item_count, 0u);
        CHECK_EQ(zres.has_more, 1u);
        CHECK_EQ(zres.has_cursor_seq, 0u);
        vsl_can_log_query_result_free(&zres);
    }

    // Forward cursor paging (`limit = 23`, `scan_limit_chunks = 2`) over all 250 frames.
    std::vector<std::uint64_t> paged_seqs;
    std::uint64_t cursor = 0;
    bool has_cursor = false;
    std::size_t pages = 0;
    while (true)
    {
        vsl_can_query_request req{};
        req.extended = -1;
        req.rtr = -1;
        req.fd = -1;
        req.da_kind = VSL_CAN_DA_KIND_ANY;
        req.direction = VSL_CAN_DIRECTION_FORWARD;
        req.limit = 23;
        req.scan_limit_chunks = 2;
        if (has_cursor)
        {
            req.has_after_seq = 1;
            req.after_seq = cursor;
        }
        vsl_can_query_result qres{};
        CHECK_EQ(vsl_can_log_reader_query(reader, &req, &qres), VSL_CAN_LOG_OK);
        ++pages;
        for (std::size_t i = 0; i < qres.item_count; ++i)
        {
            paged_seqs.push_back(qres.items[i].seq);
        }
        const bool more = qres.has_more != 0;
        const bool got_cursor = qres.has_cursor_seq != 0;
        const std::uint64_t next_cursor = qres.cursor_seq;
        vsl_can_log_query_result_free(&qres);
        if (!more)
        {
            break;
        }
        CHECK(got_cursor);
        CHECK(next_cursor > cursor);
        cursor = next_cursor;
        has_cursor = true;
    }
    CHECK(pages > 5u);
    CHECK_EQ(paged_seqs.size(), 250u);
    for (std::size_t i = 0; i < 250; ++i)
    {
        CHECK_EQ(paged_seqs[i], static_cast<std::uint64_t>(i + 1));
    }

    // Backward cursor paging (`limit = 31`, `scan_limit_chunks = 2`) over J1939 PGN 0xF004 only.
    const std::uint32_t target_pgn = 0xF004u;
    std::vector<std::uint64_t> back_seqs;
    std::uint64_t before_cursor = 0;
    bool has_before = false;
    while (true)
    {
        vsl_can_query_request req{};
        req.pgns = &target_pgn;
        req.pgn_count = 1;
        req.extended = -1;
        req.rtr = -1;
        req.fd = -1;
        req.da_kind = VSL_CAN_DA_KIND_ANY;
        req.direction = VSL_CAN_DIRECTION_BACKWARD;
        req.limit = 31;
        req.scan_limit_chunks = 2;
        if (has_before)
        {
            req.has_before_seq = 1;
            req.before_seq = before_cursor;
        }
        vsl_can_query_result qres{};
        CHECK_EQ(vsl_can_log_reader_query(reader, &req, &qres), VSL_CAN_LOG_OK);
        // Each page is returned in ascending seq order; prepend page to reconstruct full ascending list.
        std::vector<std::uint64_t> page_seqs;
        for (std::size_t i = 0; i < qres.item_count; ++i)
        {
            page_seqs.push_back(qres.items[i].seq);
        }
        for (std::size_t i = 1; i < page_seqs.size(); ++i)
        {
            CHECK(page_seqs[i - 1] < page_seqs[i]);
        }
        back_seqs.insert(back_seqs.begin(), page_seqs.begin(), page_seqs.end());
        const bool more = qres.has_more != 0;
        const bool got_cursor = qres.has_cursor_seq != 0;
        const std::uint64_t next_before = qres.cursor_seq;
        vsl_can_log_query_result_free(&qres);
        if (!more)
        {
            break;
        }
        CHECK(got_cursor);
        if (has_before)
        {
            CHECK(next_before < before_cursor);
        }
        before_cursor = next_before;
        has_before = true;
    }
    CHECK_EQ(back_seqs.size(), 125u); // exact half of 250 frames had extended 0x0CF0040x

    // Corrupt file payload byte -> C ABI returns VSL_CAN_LOG_ERR_CORRUPT cleanly without throwing.
    vsl_can_chunk_meta ch0{};
    size_t chunks_copied = 0;
    CHECK_EQ(vsl_can_log_reader_copy_chunks(reader, &ch0, 1, &chunks_copied), VSL_CAN_LOG_OK);
    CHECK_EQ(chunks_copied, 1u);

    const fs::path bad_path = tmp.dir / "corrupt.canlog";
    fs::copy_file(log_path, bad_path);
    {
        const auto corrupt_pos = static_cast<std::streamoff>(ch0.file_offset + kCanLogChunkHeaderBytes + 4);
        std::fstream mut(bad_path, std::ios::in | std::ios::out | std::ios::binary);
        mut.seekg(corrupt_pos);
        char byte = 0;
        mut.read(&byte, 1);
        byte ^= static_cast<char>(0xFF);
        mut.seekp(corrupt_pos);
        mut.write(&byte, 1);
    }
    vsl_can_log_reader* bad_reader = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&bad_reader), VSL_CAN_LOG_OK);
    const std::string utf8_bad = path_to_utf8(bad_path);
    CHECK_EQ(vsl_can_log_reader_open(bad_reader, utf8_bad.c_str()), VSL_CAN_LOG_OK);
    vsl_can_latest_result bad_lat{};
    CHECK_EQ(vsl_can_log_reader_latest(bad_reader, 100, &bad_lat), VSL_CAN_LOG_ERR_CORRUPT);
    CHECK(std::string_view(vsl_can_log_last_error()).find("CRC-32") != std::string_view::npos);
    vsl_can_log_reader_destroy(bad_reader);

    CHECK_EQ(vsl_can_log_reader_close(reader), VSL_CAN_LOG_OK);
    CHECK_EQ(vsl_can_log_reader_close(reader), VSL_CAN_LOG_OK); // idempotent
    vsl_can_log_reader_destroy(reader);
}

TEST_CASE(c_api_concurrent_multithread_reads)
{
    TempDirGuard tmp{unique_temp_dir("mt_c_api")};
    CanRingOptions opts;
    opts.max_bytes = 4 * 1024 * 1024;
    opts.chunk_target_bytes = 512;
    CanRingLog ring({"CAN0", "CAN1"}, opts);
    for (std::size_t i = 0; i < 300; ++i)
    {
        const std::array<std::uint8_t, 4> data{static_cast<std::uint8_t>(i & 0xFFu), 0x11, 0x22, 0x33};
        ring.append(from_ns(static_cast<std::int64_t>((i + 1) * 100'000LL)),
                    static_cast<std::uint16_t>(i & 1u),
                    0x100u + static_cast<std::uint32_t>(i % 8u),
                    false, false, false, 4, data);
    }
    ring.close();
    const fs::path path = tmp.dir / "mt.canlog";
    CHECK(ring.write_file(path).empty());

    vsl_can_log_reader* reader = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&reader), VSL_CAN_LOG_OK);
    const std::string utf8 = path_to_utf8(path);
    CHECK_EQ(vsl_can_log_reader_open(reader, utf8.c_str()), VSL_CAN_LOG_OK);

    std::atomic<bool> failed{false};
    std::vector<std::thread> workers;
    workers.reserve(6);
    for (int t = 0; t < 6; ++t)
    {
        workers.emplace_back([reader, t, &failed] {
            for (int iter = 0; iter < 25; ++iter)
            {
                vsl_can_latest_result lat{};
                if (vsl_can_log_reader_latest(reader, 64, &lat) != VSL_CAN_LOG_OK || lat.entry_count != 8u)
                {
                    failed.store(true, std::memory_order_relaxed);
                }
                vsl_can_log_latest_result_free(&lat);

                vsl_can_query_request req{};
                req.extended = -1;
                req.rtr = -1;
                req.fd = -1;
                req.da_kind = VSL_CAN_DA_KIND_ANY;
                req.direction = ((iter + t) % 2 == 0) ? VSL_CAN_DIRECTION_FORWARD : VSL_CAN_DIRECTION_BACKWARD;
                req.limit = 50;
                req.scan_limit_chunks = 64;
                vsl_can_query_result qres{};
                if (vsl_can_log_reader_query(reader, &req, &qres) != VSL_CAN_LOG_OK || qres.item_count != 50u)
                {
                    failed.store(true, std::memory_order_relaxed);
                }
                vsl_can_log_query_result_free(&qres);

                vsl_can_summary_result sum{};
                if (vsl_can_log_reader_summary(reader, &sum) != VSL_CAN_LOG_OK ||
                    sum.retention.retained_frames != 300u)
                {
                    failed.store(true, std::memory_order_relaxed);
                }
                vsl_can_log_summary_result_free(&sum);

                uint8_t changed = 1;
                if (vsl_can_log_reader_has_changed_on_disk(reader, &changed) != VSL_CAN_LOG_OK || changed != 0u)
                {
                    failed.store(true, std::memory_order_relaxed);
                }
            }
        });
    }
    for (std::thread& th : workers)
    {
        th.join();
    }
    vsl_can_log_reader_destroy(reader);
    CHECK(!failed.load());
}

TEST_CASE(latest_1x_0x123_plus_4999x_0x456_fixed_time_and_small_ring_eviction)
{
    TempDirGuard tmp{unique_temp_dir("latest_0x123_0x456")};
    constexpr std::int64_t kFixedAtNs = 25'000'000LL; // 25.0 ms

    // 1. Full retention: 1 frame of 0x123 followed by 4,999 frames of 0x456 at fixed virtual time.
    CanRingOptions full_opts;
    full_opts.max_bytes = 16 * 1024 * 1024;
    full_opts.chunk_target_bytes = 4096;
    CanRingLog full_ring({"CAN0"}, full_opts);

    const std::array<std::uint8_t, 4> payload_123{0x12, 0x34, 0x56, 0x78};
    CHECK_EQ(full_ring.append(from_ns(kFixedAtNs), 0, 0x123u, false, false, false, 4, payload_123), 1u);
    for (std::size_t i = 0; i < 4999; ++i)
    {
        const std::uint16_t seq_tail = static_cast<std::uint16_t>(i + 1u);
        const std::array<std::uint8_t, 4> payload_456{
            0x45, 0x60, static_cast<std::uint8_t>((seq_tail >> 8) & 0xFFu), static_cast<std::uint8_t>(seq_tail & 0xFFu)};
        CHECK_EQ(full_ring.append(from_ns(kFixedAtNs), 0, 0x456u, false, false, false, 4, payload_456),
                 static_cast<std::uint64_t>(i + 2u));
    }

    const CanLatestResult live_full = full_ring.latest();
    CHECK_EQ(live_full.retention.total_frames, 5000u);
    CHECK_EQ(live_full.retention.retained_frames, 5000u);
    CHECK_EQ(live_full.retention.dropped_frames, 0u);
    CHECK_EQ(live_full.entries.size(), 2u);
    if (live_full.entries.size() != 2u)
    {
        return;
    }
    CHECK_EQ(live_full.entries[0].latest.id, 0x123u);
    CHECK_EQ(live_full.entries[0].count, 1u);
    CHECK_EQ(live_full.entries[0].latest.at_ns, kFixedAtNs);
    CHECK(!live_full.entries[0].prev_data.has_value());
    CHECK(!live_full.entries[0].prev_dlc.has_value());
    CHECK_EQ(live_full.entries[1].latest.id, 0x456u);
    CHECK_EQ(live_full.entries[1].count, 4999u);
    CHECK_EQ(live_full.entries[1].latest.at_ns, kFixedAtNs);
    CHECK(live_full.entries[1].last_interval_ns == std::optional<std::int64_t>{0});
    CHECK(live_full.entries[1].prev_dlc == std::optional<std::uint8_t>{4});
    CHECK_EQ(live_full.entries[1].latest.data[2], static_cast<std::uint8_t>((4999u >> 8) & 0xFFu));
    CHECK_EQ(live_full.entries[1].latest.data[3], static_cast<std::uint8_t>(4999u & 0xFFu));

    full_ring.close();
    const fs::path full_path = tmp.dir / "full5000.canlog";
    CHECK(full_ring.write_file(full_path).empty());
    CanLogFileReader file_reader;
    CHECK(file_reader.open(full_path).empty());
    const CanLatestResult saved_full = file_reader.latest();

    vsl_can_log_reader* c_reader = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&c_reader), VSL_CAN_LOG_OK);
    const std::string utf8 = path_to_utf8(full_path);
    CHECK_EQ(vsl_can_log_reader_open(c_reader, utf8.c_str()), VSL_CAN_LOG_OK);
    vsl_can_latest_result c_full{};
    CHECK_EQ(vsl_can_log_reader_latest(c_reader, 4096, &c_full), VSL_CAN_LOG_OK);
    assert_latest_parity(live_full, saved_full, c_full);
    vsl_can_log_latest_result_free(&c_full);
    vsl_can_log_reader_destroy(c_reader);

    // 2. Small-ring eviction: min max_bytes (64 KiB) with 64-byte FD frames forces recording-level eviction,
    // dropping the early 0x123 frame and reporting dropped_frames > 0.
    CanRingOptions small_opts;
    small_opts.max_bytes = kMinCanMaxBytes; // 64 KiB
    small_opts.chunk_target_bytes = 4096;
    CanRingLog small_ring({"CAN0"}, small_opts);
    CHECK_EQ(small_ring.append(from_ns(1'000'000LL), 0, 0x123u, false, false, false, 4, payload_123), 1u);
    std::array<std::uint8_t, 64> fd_payload{};
    fd_payload.fill(0xAB);
    for (std::size_t i = 0; i < 2000; ++i)
    {
        small_ring.append(from_ns(static_cast<std::int64_t>((i + 2) * 1'000'000LL)), 0, 0x456u, false, false, true, 15,
                          fd_payload);
    }
    const CanLatestResult evicted = small_ring.latest();
    CHECK(evicted.retention.dropped_frames > 0u);
    CHECK(evicted.retention.retained_frames < evicted.retention.total_frames);
    CHECK_EQ(evicted.entries.size(), 1u);
    if (evicted.entries.size() == 1u)
    {
        CHECK_EQ(evicted.entries[0].latest.id, 0x456u);
        CHECK_EQ(evicted.entries[0].count, evicted.retention.retained_frames);
    }
}

TEST_CASE(c_api_file_size_and_file_sha256_pinned_handle_and_errors)
{
    TempDirGuard tmp{unique_temp_dir("c_api_sha256")};
    CanRingLog ring_a({"CAN0"});
    const std::array<std::uint8_t, 3> p_a{0x10, 0x20, 0x30};
    ring_a.append(from_ns(1'000'000LL), 0, 0x123u, false, false, false, 3, p_a);
    ring_a.close();
    const fs::path path = tmp.dir / "pinned.canlog";
    const CanLogWriteResult wr_a = ring_a.write_file_atomic(path);
    CHECK(wr_a.ok());
    CHECK_EQ(wr_a.sha256.size(), 64u);

    vsl_can_log_reader* reader = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&reader), VSL_CAN_LOG_OK);

    // Invalid arguments & NOT_OPEN checks
    std::uint64_t sz = 0;
    char hex_buf[65]{};
    CHECK_EQ(vsl_can_log_reader_file_size(nullptr, &sz), VSL_CAN_LOG_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_log_reader_file_size(reader, nullptr), VSL_CAN_LOG_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_log_reader_file_size(reader, &sz), VSL_CAN_LOG_ERR_NOT_OPEN);
    CHECK_EQ(vsl_can_log_reader_file_sha256(nullptr, hex_buf, sizeof(hex_buf)), VSL_CAN_LOG_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_log_reader_file_sha256(reader, nullptr, sizeof(hex_buf)), VSL_CAN_LOG_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_log_reader_file_sha256(reader, hex_buf, 64), VSL_CAN_LOG_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_log_reader_file_sha256(reader, hex_buf, sizeof(hex_buf)), VSL_CAN_LOG_ERR_NOT_OPEN);

    const std::string utf8 = path_to_utf8(path);
    CHECK_EQ(vsl_can_log_reader_open(reader, utf8.c_str()), VSL_CAN_LOG_OK);
    CHECK_EQ(vsl_can_log_reader_file_size(reader, &sz), VSL_CAN_LOG_OK);
    CHECK_EQ(sz, wr_a.bytes);
    CHECK_EQ(vsl_can_log_reader_file_sha256(reader, hex_buf, sizeof(hex_buf)), VSL_CAN_LOG_OK);
    CHECK(std::string(hex_buf) == wr_a.sha256);

    // Atomic replacement on disk leaves the already-open reader pinned to A's size & digest
    // while reporting has_changed_on_disk == 1.
    CanRingLog ring_b({"CAN0"});
    const std::array<std::uint8_t, 5> p_b{0xAA, 0xBB, 0xCC, 0xDD, 0xEE};
    ring_b.append(from_ns(2'000'000LL), 0, 0x456u, false, false, false, 5, p_b);
    ring_b.append(from_ns(3'000'000LL), 0, 0x457u, false, false, false, 5, p_b);
    ring_b.close();
    const CanLogWriteResult wr_b = ring_b.write_file_atomic(path);
    CHECK(wr_b.ok());
    CHECK(wr_b.sha256 != wr_a.sha256);

    std::uint8_t changed = 0;
    CHECK_EQ(vsl_can_log_reader_has_changed_on_disk(reader, &changed), VSL_CAN_LOG_OK);
    CHECK_EQ(changed, 1u);

    // Multi-threaded concurrent file_size + file_sha256 calls on the pinned reader all return A's metadata.
    std::atomic<bool> failed{false};
    std::vector<std::thread> workers;
    workers.reserve(4);
    for (int t = 0; t < 4; ++t)
    {
        workers.emplace_back([reader, &wr_a, &failed] {
            for (int i = 0; i < 16; ++i)
            {
                std::uint64_t got_sz = 0;
                char got_hex[65]{};
                if (vsl_can_log_reader_file_size(reader, &got_sz) != VSL_CAN_LOG_OK || got_sz != wr_a.bytes)
                {
                    failed.store(true, std::memory_order_relaxed);
                }
                if (vsl_can_log_reader_file_sha256(reader, got_hex, sizeof(got_hex)) != VSL_CAN_LOG_OK ||
                    std::string_view(got_hex) != wr_a.sha256)
                {
                    failed.store(true, std::memory_order_relaxed);
                }
            }
        });
    }
    for (std::thread& th : workers)
    {
        th.join();
    }
    CHECK(!failed.load());

    // A fresh reader opened on the same path sees B's size & SHA-256.
    vsl_can_log_reader* reader_b = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&reader_b), VSL_CAN_LOG_OK);
    CHECK_EQ(vsl_can_log_reader_open(reader_b, utf8.c_str()), VSL_CAN_LOG_OK);
    std::uint64_t sz_b = 0;
    char hex_b[65]{};
    CHECK_EQ(vsl_can_log_reader_file_size(reader_b, &sz_b), VSL_CAN_LOG_OK);
    CHECK_EQ(sz_b, wr_b.bytes);
    CHECK_EQ(vsl_can_log_reader_file_sha256(reader_b, hex_b, sizeof(hex_b)), VSL_CAN_LOG_OK);
    CHECK(std::string(hex_b) == wr_b.sha256);

    vsl_can_log_reader_destroy(reader_b);
    vsl_can_log_reader_destroy(reader);
}

TEST_CASE(query_allow_unbounded_zero_limit_probe_ring_cap_and_corrupt_record)
{
    TempDirGuard tmp{unique_temp_dir("query_unbounded")};

    // 1. Build a >=300-chunk file (> 256 chunks, 3300 frames) with:
    //    - 1 match for DA=0x99 in chunk 0 (seq 1, 0x18EF9910)
    //    - 2 matches for DA=0x77 past chunk 256 (chunk_idx 310, 0x18EF7710)
    //    - 1 match for DA=0x88 in the final chunk (seq 3300, 0x18EF8810)
    //    - all other frames have DA=0x21 (0x18EF2110) so Bloom filter matches every chunk for DA queries!
    CanRingOptions opts;
    opts.max_bytes = 32 * 1024 * 1024;
    opts.chunk_target_bytes = 256; // 11 frames of 24 bytes each per chunk -> 300 chunks for 3300 frames
    CanRingLog ring({"CAN0"}, opts);
    const std::array<std::uint8_t, 8> payload{1, 2, 3, 4, 5, 6, 7, 8};

    std::uint64_t total_seq = 0;
    std::uint64_t first_da77_seq = 0;
    std::uint64_t last_da88_seq = 0;
    for (int chunk_idx = 0; chunk_idx < 330; ++chunk_idx)
    {
        for (int k = 0; k < 10; ++k)
        {
            ++total_seq;
            std::uint32_t cid = 0x18EF2110u; // PDU1, PGN=0xEF00, DA=0x21, SA=0x10
            if (chunk_idx == 0 && k == 0)
            {
                cid = 0x18EF9910u; // DA=0x99
            }
            else if (chunk_idx == 310 && (k == 0 || k == 1))
            {
                cid = 0x18EF7710u; // DA=0x77
                if (first_da77_seq == 0)
                {
                    first_da77_seq = total_seq;
                }
            }
            else if (chunk_idx == 329 && k == 9)
            {
                cid = 0x18EF8810u; // DA=0x88
                last_da88_seq = total_seq;
            }
            ring.append(from_ns(static_cast<std::int64_t>(total_seq) * 1'000'000LL), 0, cid, true, false, false, 8,
                        payload);
        }
    }
    ring.close();
    const CanSummaryResult ring_sum = ring.summary();
    CHECK_EQ(ring_sum.retention.retained_frames, 3300u);
    CHECK(ring_sum.retention.chunk_count >= 290u);

    // 1a. CanRingLog::query() MUST unconditionally enforce 2000 / 256 caps even when allow_unbounded = true!
    {
        CanQueryRequest ring_req;
        ring_req.allow_unbounded = true;
        ring_req.limit = 2500;
        ring_req.scan_limit_chunks = kMaxCanScanLimitChunks; // 256 chunks (2816 frames) -> limit still clamps to 2000!
        const CanQueryResult ring_res = ring.query(ring_req);
        CHECK_EQ(ring_res.items.size(), kMaxCanQueryLimit);
        CHECK(ring_res.has_more);
        CHECK(!ring_res.scan_limited);
        CHECK(ring_res.cursor_seq == std::optional<std::uint64_t>{kMaxCanQueryLimit});
    }
    {
        CanQueryRequest ring_sparse;
        ring_sparse.allow_unbounded = true;
        ring_sparse.filter.das = {0x77u};
        ring_sparse.limit = 10;
        ring_sparse.scan_limit_chunks = 0; // bounded ring treats 0 -> default 64!
        const CanQueryResult res64 = ring.query(ring_sparse);
        CHECK(res64.items.empty());
        CHECK(res64.has_more);
        CHECK(res64.scan_limited);
        CHECK_EQ(res64.scanned_chunks, kDefaultCanScanLimitChunks);

        ring_sparse.scan_limit_chunks = 400; // bounded ring clamps to 256!
        const CanQueryResult res256 = ring.query(ring_sparse);
        CHECK(res256.items.empty());
        CHECK(res256.has_more);
        CHECK(res256.scan_limited);
        CHECK_EQ(res256.scanned_chunks, kMaxCanScanLimitChunks);
    }

    const fs::path log_path = tmp.dir / "unbounded300.canlog";
    CHECK(ring.write_file(log_path).empty());

    vsl_can_log_reader* c_reader = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&c_reader), VSL_CAN_LOG_OK);
    const std::string utf8 = path_to_utf8(log_path);
    CHECK_EQ(vsl_can_log_reader_open(c_reader, utf8.c_str()), VSL_CAN_LOG_OK);

    // 2. C ABI with allow_unbounded = 1: limit = 2500 returns 2500 items, scan_limit_chunks = 0 finds DA=0x77 past 256 chunks.
    {
        vsl_can_query_request req{};
        req.extended = -1;
        req.rtr = -1;
        req.fd = -1;
        req.da_kind = VSL_CAN_DA_KIND_ANY;
        req.direction = VSL_CAN_DIRECTION_FORWARD;
        req.limit = 2500;
        req.scan_limit_chunks = 0;
        req.allow_unbounded = 1;
        vsl_can_query_result qres{};
        CHECK_EQ(vsl_can_log_reader_query(c_reader, &req, &qres), VSL_CAN_LOG_OK);
        CHECK_EQ(qres.item_count, 2500u);
        CHECK_EQ(qres.has_more, 1u);
        CHECK_EQ(qres.scan_limited, 0u);
        CHECK_EQ(qres.has_cursor_seq, 1u);
        CHECK_EQ(qres.cursor_seq, 2500u);
        vsl_can_log_query_result_free(&qres);
    }
    {
        const std::uint8_t da77 = 0x77u;
        vsl_can_query_request req{};
        req.das = &da77;
        req.da_count = 1;
        req.extended = -1;
        req.rtr = -1;
        req.fd = -1;
        req.da_kind = VSL_CAN_DA_KIND_ANY;
        req.direction = VSL_CAN_DIRECTION_FORWARD;
        req.limit = 10;
        req.scan_limit_chunks = 0; // unbounded!
        req.allow_unbounded = 1;
        vsl_can_query_result qres{};
        CHECK_EQ(vsl_can_log_reader_query(c_reader, &req, &qres), VSL_CAN_LOG_OK);
        CHECK_EQ(qres.item_count, 2u);
        CHECK_EQ(qres.items[0].seq, first_da77_seq);
        CHECK_EQ(qres.items[1].seq, first_da77_seq + 1u);
        CHECK_EQ(qres.has_more, 0u);
        CHECK_EQ(qres.scan_limited, 0u);
        CHECK_EQ(qres.scanned_chunks, ring_sum.retention.chunk_count);
        vsl_can_log_query_result_free(&qres);
    }

    // 3. True zero_limit_probe = 1: stops immediately on 1st match (chunk 1) fwd & bwd,
    //    and reports scan_limited = 1 with has_cursor_seq = 0 if budget expires before any match.
    {
        const std::uint8_t da99 = 0x99u;
        vsl_can_query_request zfwd{};
        zfwd.das = &da99;
        zfwd.da_count = 1;
        zfwd.extended = -1;
        zfwd.rtr = -1;
        zfwd.fd = -1;
        zfwd.da_kind = VSL_CAN_DA_KIND_ANY;
        zfwd.direction = VSL_CAN_DIRECTION_FORWARD;
        zfwd.limit = 0;
        zfwd.zero_limit_probe = 1;
        zfwd.scan_limit_chunks = 64;
        vsl_can_query_result zres{};
        CHECK_EQ(vsl_can_log_reader_query(c_reader, &zfwd, &zres), VSL_CAN_LOG_OK);
        CHECK_EQ(zres.item_count, 0u);
        CHECK_EQ(zres.has_more, 1u);
        CHECK_EQ(zres.scan_limited, 0u);
        CHECK_EQ(zres.has_cursor_seq, 0u);
        CHECK_EQ(zres.scanned_chunks, 1u);
        vsl_can_log_query_result_free(&zres);
    }
    {
        const std::uint8_t da88 = 0x88u;
        vsl_can_query_request zbwd{};
        zbwd.das = &da88;
        zbwd.da_count = 1;
        zbwd.extended = -1;
        zbwd.rtr = -1;
        zbwd.fd = -1;
        zbwd.da_kind = VSL_CAN_DA_KIND_ANY;
        zbwd.direction = VSL_CAN_DIRECTION_BACKWARD;
        zbwd.limit = 0;
        zbwd.zero_limit_probe = 1;
        zbwd.scan_limit_chunks = 64;
        vsl_can_query_result zres{};
        CHECK_EQ(vsl_can_log_reader_query(c_reader, &zbwd, &zres), VSL_CAN_LOG_OK);
        CHECK_EQ(zres.item_count, 0u);
        CHECK_EQ(zres.has_more, 1u);
        CHECK_EQ(zres.scan_limited, 0u);
        CHECK_EQ(zres.has_cursor_seq, 0u);
        CHECK_EQ(zres.scanned_chunks, 1u);
        vsl_can_log_query_result_free(&zres);
    }
    {
        // Zero-limit probe where scan budget exhausts before reaching DA=0x77 in chunk 280.
        const std::uint8_t da77 = 0x77u;
        vsl_can_query_request zlim{};
        zlim.das = &da77;
        zlim.da_count = 1;
        zlim.extended = -1;
        zlim.rtr = -1;
        zlim.fd = -1;
        zlim.da_kind = VSL_CAN_DA_KIND_ANY;
        zlim.direction = VSL_CAN_DIRECTION_FORWARD;
        zlim.limit = 0;
        zlim.zero_limit_probe = 1;
        zlim.scan_limit_chunks = 5;
        vsl_can_query_result zres{};
        CHECK_EQ(vsl_can_log_reader_query(c_reader, &zlim, &zres), VSL_CAN_LOG_OK);
        CHECK_EQ(zres.item_count, 0u);
        CHECK_EQ(zres.has_more, 1u);
        CHECK_EQ(zres.scan_limited, 1u);
        CHECK_EQ(zres.has_cursor_seq, 0u);
        CHECK_EQ(zres.scanned_chunks, 5u);
        vsl_can_log_query_result_free(&zres);
    }

    // 4. CompiledFilter impossible parity: extended = false with all can_ids > 0x7FF -> 0/0/0, requested_evicted = 0.
    {
        const std::uint32_t ext_id = 0x18EF9910u;
        vsl_can_query_request imp{};
        imp.can_ids = &ext_id;
        imp.can_id_count = 1;
        imp.extended = 0;
        imp.rtr = -1;
        imp.fd = -1;
        imp.da_kind = VSL_CAN_DA_KIND_ANY;
        imp.direction = VSL_CAN_DIRECTION_FORWARD;
        imp.limit = 10;
        imp.scan_limit_chunks = 64;
        vsl_can_query_result imp_res{};
        CHECK_EQ(vsl_can_log_reader_query(c_reader, &imp, &imp_res), VSL_CAN_LOG_OK);
        CHECK_EQ(imp_res.item_count, 0u);
        CHECK_EQ(imp_res.scanned_chunks, 0u);
        CHECK_EQ(imp_res.skipped_chunks, 0u);
        CHECK_EQ(imp_res.total_chunks_in_range, 0u);
        CHECK_EQ(imp_res.requested_evicted, 0u);
        vsl_can_log_query_result_free(&imp_res);
    }

    vsl_can_log_reader_destroy(c_reader);

    // 5. Corrupt mid-chunk record framing with valid CRC-32 + clean footer must throw in C++ and return ERR_CORRUPT in C ABI.
    const fs::path bad_rec_path = tmp.dir / "bad_record.canlog";
    {
        std::vector<std::uint8_t> bad_payload(32, 0); // 32 bytes >= 2 * 16 passes index check, but record 0 claims len=20
        put_i64_le(bad_payload.data() + 0, 1'000'000LL);
        put_u32_le(bad_payload.data() + 8, 0x100u);
        put_u16_le(bad_payload.data() + 12, 0);
        bad_payload[14] = 8;
        bad_payload[15] = 20; // 16 + 20 = 36 > 32 -> corrupt mid-chunk framing!
        const std::uint32_t crc = can_log_crc32(bad_payload);

        const std::size_t chunk_off = 72;
        const std::size_t index_off = chunk_off + kCanLogChunkHeaderBytes + bad_payload.size(); // 296 (8-byte aligned)
        const std::size_t drop_off = index_off + kCanLogChunkHeaderBytes;                       // 488
        const std::size_t footer_off = drop_off + kCanLogDropEntryBytes;                        // 528
        std::vector<std::uint8_t> file_bytes(footer_off + kCanLogFileFooterBytes, 0);
        std::memcpy(file_bytes.data() + 0, kCanLogFileMagic.data(), 8);
        put_u16_le(file_bytes.data() + 8, kCanLogFormatVersion);
        put_u16_le(file_bytes.data() + 10, static_cast<std::uint16_t>(kCanLogFileHeaderBytes));
        put_u32_le(file_bytes.data() + 12, kCanLogFileFlagLittleEndian);
        put_u64_le(file_bytes.data() + 16, kDefaultCanMaxBytes);
        put_u32_le(file_bytes.data() + 24, kDefaultCanChunkTargetBytes);
        put_u32_le(file_bytes.data() + 28, 1);
        put_u64_le(file_bytes.data() + 32, 64);
        put_u64_le(file_bytes.data() + 40, chunk_off);
        put_u16_le(file_bytes.data() + 64, 4);
        std::memcpy(file_bytes.data() + 66, "CAN0", 4);

        std::uint8_t* ch = file_bytes.data() + chunk_off;
        std::memcpy(ch + 0, kCanLogChunkMagic.data(), 4);
        ch[4] = kCanLogCodecNone;
        ch[5] = kCanChunkFlagHasStd;
        put_u64_le(ch + 8, 1);
        put_u32_le(ch + 16, 2); // claims 2 frames
        put_u32_le(ch + 20, static_cast<std::uint32_t>(bad_payload.size()));
        put_u32_le(ch + 24, static_cast<std::uint32_t>(bad_payload.size()));
        put_u32_le(ch + 28, crc);
        put_i64_le(ch + 32, 1'000'000LL);
        put_i64_le(ch + 40, 1'000'000LL);
        put_u64_le(ch + 48, 1ULL);
        put_u64_le(ch + 56, chunk_off);
        std::memcpy(ch + kCanLogChunkHeaderBytes, bad_payload.data(), bad_payload.size());

        // Chunk index (copy of chunk header)
        std::memcpy(file_bytes.data() + index_off, ch, kCanLogChunkHeaderBytes);
        // Drop table (1 network, 0 dropped)
        std::uint8_t* dt = file_bytes.data() + drop_off;
        put_u64_le(dt + 0, 2);
        put_i64_le(dt + 24, -1);
        put_i64_le(dt + 32, -1);
        // Clean footer
        std::uint8_t* ft = file_bytes.data() + footer_off;
        put_u64_le(ft + 0, index_off);
        put_u64_le(ft + 8, drop_off);
        put_u32_le(ft + 16, 1); // chunk_count
        put_u32_le(ft + 20, kCanLogFooterFlagCleanClose);
        put_u64_le(ft + 24, 2); // total_frames
        put_u64_le(ft + 32, 2); // retained_frames
        put_u64_le(ft + 40, 1); // oldest_seq
        put_u64_le(ft + 48, 2); // latest_seq
        std::memcpy(ft + 56, kCanLogFooterMagic.data(), 8);

        std::ofstream out(bad_rec_path, std::ios::binary | std::ios::trunc);
        out.write(reinterpret_cast<const char*>(file_bytes.data()), static_cast<std::streamsize>(file_bytes.size()));
        out.close();
    }
    CanLogFileReader bad_cpp;
    CHECK(bad_cpp.open(bad_rec_path).empty());
    CHECK_EQ(bad_cpp.chunks().size(), 1u);
    CHECK(unit::throws<std::runtime_error>([&] {
        CanQueryRequest q;
        q.direction = CanScanDirection::Forward;
        static_cast<void>(bad_cpp.query(q));
    }));
    CHECK(unit::throws<std::runtime_error>([&] {
        CanQueryRequest q;
        q.direction = CanScanDirection::Backward;
        static_cast<void>(bad_cpp.query(q));
    }));

    vsl_can_log_reader* bad_c = nullptr;
    CHECK_EQ(vsl_can_log_reader_create(&bad_c), VSL_CAN_LOG_OK);
    const std::string utf8_bad = path_to_utf8(bad_rec_path);
    CHECK_EQ(vsl_can_log_reader_open(bad_c, utf8_bad.c_str()), VSL_CAN_LOG_OK);
    for (int dir : {VSL_CAN_DIRECTION_FORWARD, VSL_CAN_DIRECTION_BACKWARD})
    {
        vsl_can_query_request req{};
        req.extended = -1;
        req.rtr = -1;
        req.fd = -1;
        req.da_kind = VSL_CAN_DA_KIND_ANY;
        req.direction = dir;
        req.limit = 10;
        vsl_can_query_result qres{};
        CHECK_EQ(vsl_can_log_reader_query(bad_c, &req, &qres), VSL_CAN_LOG_ERR_CORRUPT);
    }
    vsl_can_log_reader_destroy(bad_c);
    CHECK(last_da88_seq == 3300u);
}
