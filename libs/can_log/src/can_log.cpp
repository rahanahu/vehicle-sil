// SPDX-License-Identifier: MIT
#ifdef _WIN32
#if !defined(_WIN32_WINNT) || (_WIN32_WINNT < 0x0602)
#undef _WIN32_WINNT
#define _WIN32_WINNT 0x0602
#endif
#endif

#include "vehicle_sil/can_log/can_log.hpp"

#include "pgn_prefix.hpp"
#include "sha256.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstddef>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <functional>
#include <limits>
#include <random>
#include <stdexcept>
#include <system_error>
#include <thread>
#include <unordered_map>
#include <utility>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace vehicle_sil::can_log {

namespace {

constexpr std::size_t kRecordHeaderBytes = 16;

constexpr std::uint64_t align8(std::uint64_t n) noexcept
{
    return (n + 7u) & ~std::uint64_t{7};
}

// Portable exact floor((a * b) / d) using 64x64->128-bit product + 128/64 long division (no __int128,
// works identically on GCC, Clang, and MSVC with zero signed or unsigned overflow UB).
std::uint64_t mul_div_u64(std::uint64_t a, std::uint64_t b, std::uint64_t d) noexcept
{
    if (d == 0 || a == 0 || b == 0)
    {
        return 0;
    }
    const std::uint64_t a_lo = a & 0xFFFFFFFFULL;
    const std::uint64_t a_hi = a >> 32;
    const std::uint64_t b_lo = b & 0xFFFFFFFFULL;
    const std::uint64_t b_hi = b >> 32;

    const std::uint64_t p0 = a_lo * b_lo;
    const std::uint64_t p1 = a_lo * b_hi;
    const std::uint64_t p2 = a_hi * b_lo;
    const std::uint64_t p3 = a_hi * b_hi;

    const std::uint64_t mid = (p0 >> 32) + (p1 & 0xFFFFFFFFULL) + (p2 & 0xFFFFFFFFULL);
    const std::uint64_t lo = (p0 & 0xFFFFFFFFULL) | (mid << 32);
    const std::uint64_t hi = p3 + (p1 >> 32) + (p2 >> 32) + (mid >> 32);

    if (hi == 0)
    {
        return lo / d;
    }
    if (hi >= d)
    {
        return std::numeric_limits<std::uint64_t>::max();
    }
    std::uint64_t rem = hi;
    std::uint64_t quot = 0;
    for (int bit = 63; bit >= 0; --bit)
    {
        const std::uint64_t carry = rem >> 63;
        rem = (rem << 1) | ((lo >> bit) & 1ULL);
        if (carry != 0 || rem >= d)
        {
            rem -= d;
            quot |= (std::uint64_t{1} << bit);
        }
    }
    return quot;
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

std::uint16_t get_u16_le(const std::uint8_t* src) noexcept
{
    return static_cast<std::uint16_t>(static_cast<std::uint16_t>(src[0]) |
                                      (static_cast<std::uint16_t>(src[1]) << 8));
}

std::uint32_t get_u32_le(const std::uint8_t* src) noexcept
{
    return static_cast<std::uint32_t>(src[0]) | (static_cast<std::uint32_t>(src[1]) << 8) |
           (static_cast<std::uint32_t>(src[2]) << 16) | (static_cast<std::uint32_t>(src[3]) << 24);
}

std::uint64_t get_u64_le(const std::uint8_t* src) noexcept
{
    std::uint64_t v = 0;
    for (int i = 0; i < 8; ++i)
    {
        v |= static_cast<std::uint64_t>(src[i]) << (8 * i);
    }
    return v;
}

std::int64_t get_i64_le(const std::uint8_t* src) noexcept
{
    return static_cast<std::int64_t>(get_u64_le(src));
}

void set_bloom_512(std::array<std::uint64_t, 8>& bloom, std::uint64_t key) noexcept
{
    const std::uint64_t h = can_log_splitmix64(key);
    const std::size_t b0 = static_cast<std::size_t>(h & 511u);
    const std::size_t b1 = static_cast<std::size_t>((h >> 9) & 511u);
    const std::size_t b2 = static_cast<std::size_t>((h >> 18) & 511u);
    bloom[b0 >> 6] |= (std::uint64_t{1} << (b0 & 63u));
    bloom[b1 >> 6] |= (std::uint64_t{1} << (b1 & 63u));
    bloom[b2 >> 6] |= (std::uint64_t{1} << (b2 & 63u));
}

bool test_bloom_512(const std::array<std::uint64_t, 8>& bloom, std::uint64_t key) noexcept
{
    const std::uint64_t h = can_log_splitmix64(key);
    const std::size_t b0 = static_cast<std::size_t>(h & 511u);
    const std::size_t b1 = static_cast<std::size_t>((h >> 9) & 511u);
    const std::size_t b2 = static_cast<std::size_t>((h >> 18) & 511u);
    return ((bloom[b0 >> 6] >> (b0 & 63u)) & 1u) != 0 && ((bloom[b1 >> 6] >> (b1 & 63u)) & 1u) != 0 &&
           ((bloom[b2 >> 6] >> (b2 & 63u)) & 1u) != 0;
}

void set_bloom_256(std::array<std::uint64_t, 4>& bloom, std::uint64_t key) noexcept
{
    const std::uint64_t h = can_log_splitmix64(key);
    const std::size_t b0 = static_cast<std::size_t>(h & 255u);
    const std::size_t b1 = static_cast<std::size_t>((h >> 8) & 255u);
    const std::size_t b2 = static_cast<std::size_t>((h >> 16) & 255u);
    bloom[b0 >> 6] |= (std::uint64_t{1} << (b0 & 63u));
    bloom[b1 >> 6] |= (std::uint64_t{1} << (b1 & 63u));
    bloom[b2 >> 6] |= (std::uint64_t{1} << (b2 & 63u));
}

bool test_bloom_256(const std::array<std::uint64_t, 4>& bloom, std::uint64_t key) noexcept
{
    const std::uint64_t h = can_log_splitmix64(key);
    const std::size_t b0 = static_cast<std::size_t>(h & 255u);
    const std::size_t b1 = static_cast<std::size_t>((h >> 8) & 255u);
    const std::size_t b2 = static_cast<std::size_t>((h >> 16) & 255u);
    return ((bloom[b0 >> 6] >> (b0 & 63u)) & 1u) != 0 && ((bloom[b1 >> 6] >> (b1 & 63u)) & 1u) != 0 &&
           ((bloom[b2 >> 6] >> (b2 & 63u)) & 1u) != 0;
}

void set_sa_bitmap(std::array<std::uint64_t, 4>& bitmap, std::uint8_t sa) noexcept
{
    bitmap[sa >> 6] |= (std::uint64_t{1} << (sa & 63u));
}

bool test_sa_bitmap(const std::array<std::uint64_t, 4>& bitmap, std::uint8_t sa) noexcept
{
    return ((bitmap[sa >> 6] >> (sa & 63u)) & 1u) != 0;
}

std::uint64_t id_bloom_key(std::uint32_t id, bool extended) noexcept
{
    return (extended ? (std::uint64_t{1} << 32) : std::uint64_t{0}) | static_cast<std::uint64_t>(id);
}

void encode_chunk_header(std::uint8_t* out, const CanChunkHeader& hdr) noexcept
{
    std::memset(out, 0, kCanLogChunkHeaderBytes);
    std::memcpy(out + 0, kCanLogChunkMagic.data(), 4);
    out[4] = hdr.codec;
    out[5] = hdr.chunk_flags;
    put_u16_le(out + 6, 0);
    put_u64_le(out + 8, hdr.first_seq);
    put_u32_le(out + 16, hdr.frame_count);
    put_u32_le(out + 20, hdr.payload_size);
    put_u32_le(out + 24, hdr.uncompressed_size);
    put_u32_le(out + 28, hdr.payload_crc32);
    put_i64_le(out + 32, hdr.min_at_ns);
    put_i64_le(out + 40, hdr.max_at_ns);
    put_u64_le(out + 48, hdr.net_mask);
    put_u64_le(out + 56, hdr.file_offset);
    for (std::size_t i = 0; i < 8; ++i)
    {
        put_u64_le(out + 64 + i * 8, hdr.id_bloom[i]);
    }
    for (std::size_t i = 0; i < 4; ++i)
    {
        put_u64_le(out + 128 + i * 8, hdr.pgn_bloom[i]);
    }
    for (std::size_t i = 0; i < 4; ++i)
    {
        put_u64_le(out + 160 + i * 8, hdr.sa_bitmap[i]);
    }
}

bool decode_chunk_header(const std::uint8_t* in, CanChunkHeader& hdr) noexcept
{
    if (std::memcmp(in, kCanLogChunkMagic.data(), 4) != 0)
    {
        return false;
    }
    hdr.codec = in[4];
    hdr.chunk_flags = in[5];
    hdr.first_seq = get_u64_le(in + 8);
    hdr.frame_count = get_u32_le(in + 16);
    hdr.payload_size = get_u32_le(in + 20);
    hdr.uncompressed_size = get_u32_le(in + 24);
    hdr.payload_crc32 = get_u32_le(in + 28);
    hdr.min_at_ns = get_i64_le(in + 32);
    hdr.max_at_ns = get_i64_le(in + 40);
    hdr.net_mask = get_u64_le(in + 48);
    hdr.file_offset = get_u64_le(in + 56);
    for (std::size_t i = 0; i < 8; ++i)
    {
        hdr.id_bloom[i] = get_u64_le(in + 64 + i * 8);
    }
    for (std::size_t i = 0; i < 4; ++i)
    {
        hdr.pgn_bloom[i] = get_u64_le(in + 128 + i * 8);
    }
    for (std::size_t i = 0; i < 4; ++i)
    {
        hdr.sa_bitmap[i] = get_u64_le(in + 160 + i * 8);
    }
    return true;
}

void append_record_to_chunk(CanChunk& chunk, std::uint64_t seq, std::int64_t at_ns, std::uint16_t net_idx,
                            std::uint32_t id, bool extended, bool rtr, bool fd, std::uint8_t dlc,
                            std::span<const std::uint8_t> data) noexcept
{
    const std::uint32_t masked_id = id & (extended ? 0x1FFFFFFFu : 0x7FFu);
    const std::uint8_t clamped_dlc = std::min<std::uint8_t>(dlc, 15u);
    const std::size_t max_len = fd ? std::size_t{64} : std::size_t{8};
    const std::size_t len = rtr ? std::size_t{0} : std::min<std::size_t>(data.size(), max_len);
    const std::uint8_t flags_dlc = static_cast<std::uint8_t>(
        (clamped_dlc & 0x0Fu) | (extended ? 0x10u : 0u) | (rtr ? 0x20u : 0u) | (fd ? 0x40u : 0u));

    const std::size_t pos = chunk.payload.size();
    chunk.payload.resize(pos + kRecordHeaderBytes + len);
    std::uint8_t* dst = chunk.payload.data() + pos;
    put_i64_le(dst + 0, at_ns);
    put_u32_le(dst + 8, masked_id);
    put_u16_le(dst + 12, net_idx);
    dst[14] = flags_dlc;
    dst[15] = static_cast<std::uint8_t>(len);
    if (len > 0)
    {
        std::memcpy(dst + kRecordHeaderBytes, data.data(), len);
    }

    CanChunkHeader& hdr = chunk.header;
    if (hdr.frame_count == 0)
    {
        hdr.first_seq = seq;
        hdr.min_at_ns = at_ns;
        hdr.max_at_ns = at_ns;
    }
    else
    {
        hdr.min_at_ns = std::min(hdr.min_at_ns, at_ns);
        hdr.max_at_ns = std::max(hdr.max_at_ns, at_ns);
    }
    ++hdr.frame_count;
    hdr.payload_size = static_cast<std::uint32_t>(chunk.payload.size());
    hdr.uncompressed_size = hdr.payload_size;
    hdr.chunk_flags |= static_cast<std::uint8_t>(extended ? kCanChunkFlagHasExt : kCanChunkFlagHasStd);
    if (rtr)
    {
        hdr.chunk_flags |= kCanChunkFlagHasRtr;
    }
    if (fd)
    {
        hdr.chunk_flags |= kCanChunkFlagHasFd;
    }
    if (net_idx < 64u)
    {
        hdr.net_mask |= (std::uint64_t{1} << net_idx);
    }
    else
    {
        hdr.chunk_flags |= kCanChunkFlagHighNetIdx;
    }
    set_bloom_512(hdr.id_bloom, id_bloom_key(masked_id, extended));
    if (extended)
    {
        set_bloom_256(hdr.pgn_bloom, can_j1939_pgn(masked_id));
        set_sa_bitmap(hdr.sa_bitmap, static_cast<std::uint8_t>(masked_id & 0xFFu));
    }

    if (net_idx < chunk.net_counts.size())
    {
        if (chunk.net_counts[net_idx] == 0)
        {
            chunk.net_min_at_ns[net_idx] = at_ns;
        }
        else
        {
            chunk.net_min_at_ns[net_idx] = std::min(chunk.net_min_at_ns[net_idx], at_ns);
        }
        ++chunk.net_counts[net_idx];
    }
}

bool decode_record_at(std::span<const std::uint8_t> payload, std::size_t offset, std::uint64_t seq,
                      CanFrameRecord& out, std::size_t& next_offset) noexcept
{
    return decode_can_record_at(payload, offset, seq, out, next_offset);
}

struct CanIdRange
{
    std::uint32_t lo = 0;
    std::uint32_t hi = 0;
};

struct CompiledCanIdPrefix
{
    static constexpr std::size_t kMaxRanges = 16;
    static constexpr std::uint32_t kBloomProbeCap = 32u;

    bool active = false;
    bool impossible = false;
    std::array<CanIdRange, kMaxRanges> std_ranges{};
    std::size_t std_range_count = 0;
    std::uint32_t std_id_count = 0; // saturated at kBloomProbeCap + 1
    std::array<CanIdRange, kMaxRanges> ext_ranges{};
    std::size_t ext_range_count = 0;
    std::uint32_t ext_id_count = 0; // saturated at kBloomProbeCap + 1

    static void push_range(std::array<CanIdRange, kMaxRanges>& ranges, std::size_t& count, CanIdRange r) noexcept
    {
        if (count < kMaxRanges)
        {
            ranges[count++] = r;
        }
    }

    static std::uint32_t finalize_ranges(std::array<CanIdRange, kMaxRanges>& ranges, std::size_t& count) noexcept
    {
        if (count == 0)
        {
            return 0;
        }
        std::sort(ranges.begin(), ranges.begin() + static_cast<std::ptrdiff_t>(count),
                  [](const CanIdRange& a, const CanIdRange& b) {
                      return a.lo < b.lo || (a.lo == b.lo && a.hi < b.hi);
                  });
        std::size_t out_n = 0;
        for (std::size_t i = 0; i < count; ++i)
        {
            if (out_n == 0 || ranges[i].lo > ranges[out_n - 1].hi + 1u)
            {
                ranges[out_n++] = ranges[i];
            }
            else if (ranges[i].hi > ranges[out_n - 1].hi)
            {
                ranges[out_n - 1].hi = ranges[i].hi;
            }
        }
        count = out_n;
        std::uint64_t total = 0;
        for (std::size_t i = 0; i < count; ++i)
        {
            total += static_cast<std::uint64_t>(ranges[i].hi - ranges[i].lo) + 1u;
            if (total > kBloomProbeCap)
            {
                return kBloomProbeCap + 1u;
            }
        }
        return static_cast<std::uint32_t>(total);
    }

    static void compile_band(std::string_view sv, std::uint64_t val, std::uint64_t max_id, std::size_t pad_width,
                             std::array<CanIdRange, kMaxRanges>& ranges, std::size_t& count) noexcept
    {
        const std::size_t len = sv.size();
        auto add_clamped = [&](std::uint64_t lo, std::uint64_t hi) noexcept {
            if (lo <= max_id)
            {
                const std::uint64_t b = std::min(hi, max_id);
                if (lo <= b)
                {
                    push_range(ranges, count, CanIdRange{static_cast<std::uint32_t>(lo), static_cast<std::uint32_t>(b)});
                }
            }
        };

        // Rule 1: exact numeric match (ignoring leading zeros; parseCanHexId bounds <= 0x1FFFFFFF,
        // and max_id <= 0x1FFFFFFF so val <= max_id is exact for both STD and EXT).
        if (val <= max_id)
        {
            push_range(ranges, count, CanIdRange{static_cast<std::uint32_t>(val), static_cast<std::uint32_t>(val)});
        }

        // Rule 2: zero-padded display prefix (3 digits for STD, 8 digits for EXT).
        if (len <= pad_width)
        {
            const unsigned shift = static_cast<unsigned>(4u * (pad_width - len));
            const std::uint64_t lo = val << shift;
            const std::uint64_t hi = lo | ((std::uint64_t{1} << shift) - 1u);
            add_clamped(lo, hi);
        }

        // Rule 3: unpadded minimal hex prefix.
        if (sv[0] == '0')
        {
            if (len == 1)
            {
                push_range(ranges, count, CanIdRange{0u, 0u});
            }
        }
        else if (len <= pad_width)
        {
            for (std::size_t total_len = len; total_len <= pad_width; ++total_len)
            {
                const unsigned shift = static_cast<unsigned>(4u * (total_len - len));
                const std::uint64_t lo = val << shift;
                const std::uint64_t hi = lo | ((std::uint64_t{1} << shift) - 1u);
                add_clamped(lo, hi);
            }
        }
    }

    [[nodiscard]] static CompiledCanIdPrefix compile(std::string_view raw) noexcept
    {
        CompiledCanIdPrefix out;
        std::size_t begin = 0;
        std::size_t end = raw.size();
        while (begin < end && std::isspace(static_cast<unsigned char>(raw[begin])) != 0)
        {
            ++begin;
        }
        while (end > begin && std::isspace(static_cast<unsigned char>(raw[end - 1])) != 0)
        {
            --end;
        }
        if (begin == end)
        {
            return out;
        }
        std::string_view sv = raw.substr(begin, end - begin);
        if (sv.size() >= 2 && sv[0] == '0' && (sv[1] == 'x' || sv[1] == 'X'))
        {
            sv.remove_prefix(2);
        }
        out.active = true;
        if (sv.empty() || sv.size() > 8)
        {
            out.impossible = true;
            return out;
        }
        std::uint64_t val = 0;
        for (const char ch : sv)
        {
            std::uint64_t d = 0;
            if (ch >= '0' && ch <= '9')
            {
                d = static_cast<std::uint64_t>(ch - '0');
            }
            else if (ch >= 'a' && ch <= 'f')
            {
                d = static_cast<std::uint64_t>(10 + (ch - 'a'));
            }
            else if (ch >= 'A' && ch <= 'F')
            {
                d = static_cast<std::uint64_t>(10 + (ch - 'A'));
            }
            else
            {
                out.impossible = true;
                return out;
            }
            val = (val << 4) | d;
        }

        compile_band(sv, val, 0x7FFULL, 3u, out.std_ranges, out.std_range_count);
        compile_band(sv, val, 0x1FFFFFFFULL, 8u, out.ext_ranges, out.ext_range_count);
        out.std_id_count = finalize_ranges(out.std_ranges, out.std_range_count);
        out.ext_id_count = finalize_ranges(out.ext_ranges, out.ext_range_count);
        if (out.std_range_count == 0 && out.ext_range_count == 0)
        {
            out.impossible = true;
        }
        return out;
    }

    [[nodiscard]] bool matches(std::uint32_t id, bool extended) const noexcept
    {
        if (!active)
        {
            return true;
        }
        if (impossible)
        {
            return false;
        }
        const auto& ranges = extended ? ext_ranges : std_ranges;
        const std::size_t count = extended ? ext_range_count : std_range_count;
        for (std::size_t i = 0; i < count; ++i)
        {
            if (id >= ranges[i].lo && id <= ranges[i].hi)
            {
                return true;
            }
        }
        return false;
    }

    [[nodiscard]] bool bloom_allows_band(const std::array<std::uint64_t, 8>& bloom, bool extended) const noexcept
    {
        const auto& ranges = extended ? ext_ranges : std_ranges;
        const std::size_t count = extended ? ext_range_count : std_range_count;
        const std::uint32_t id_count = extended ? ext_id_count : std_id_count;
        if (count == 0)
        {
            return false;
        }
        if (id_count > kBloomProbeCap)
        {
            return true;
        }
        for (std::size_t i = 0; i < count; ++i)
        {
            for (std::uint32_t cid = ranges[i].lo; cid <= ranges[i].hi; ++cid)
            {
                if (test_bloom_512(bloom, id_bloom_key(cid, extended)))
                {
                    return true;
                }
                if (cid == ranges[i].hi)
                {
                    break;
                }
            }
        }
        return false;
    }
};

struct CompiledFilter
{
    bool impossible = false;
    bool has_net_filter = false;
    std::vector<bool> net_allowed{};
    std::uint64_t allowed_net_mask = 0;
    bool allow_high_net_idx = false;
    std::optional<bool> extended{};
    std::optional<bool> rtr{};
    std::optional<bool> fd{};
    std::vector<std::uint32_t> can_ids{};
    CompiledCanIdPrefix can_id_prefix{};
    std::vector<std::uint32_t> pgns{};
    detail::CompiledPgnPrefix pgn_prefix{};
    std::vector<std::uint8_t> sas{};
    std::vector<std::uint8_t> das{};
    std::optional<CanDaKind> da_kind{};
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};
    bool needs_extended = false;

    static CompiledFilter compile(const CanFilter& f, const std::vector<std::string>& networks)
    {
        CompiledFilter cf;
        cf.extended = f.extended;
        cf.rtr = f.rtr;
        cf.fd = f.fd;
        cf.can_ids = f.can_ids;
        cf.can_id_prefix = CompiledCanIdPrefix::compile(f.can_id_prefix);
        cf.pgns = f.pgns;
        cf.pgn_prefix = detail::CompiledPgnPrefix::compile(f.pgn_prefix);
        cf.sas = f.sas;
        cf.das = f.das;
        cf.da_kind = f.da_kind;
        cf.from_ns = f.from_ns;
        cf.to_ns = f.to_ns;
        cf.needs_extended =
            !f.pgns.empty() || cf.pgn_prefix.active || !f.sas.empty() || !f.das.empty() || f.da_kind.has_value();

        if (cf.can_id_prefix.impossible || cf.pgn_prefix.impossible)
        {
            cf.impossible = true;
            return cf;
        }
        if (cf.can_id_prefix.active)
        {
            const bool allow_std = !cf.needs_extended && (!cf.extended.has_value() || !*cf.extended);
            const bool allow_ext = !cf.extended.has_value() || *cf.extended;
            const bool can_match_any =
                (allow_std && cf.can_id_prefix.std_range_count > 0) || (allow_ext && cf.can_id_prefix.ext_range_count > 0);
            if (!can_match_any)
            {
                cf.impossible = true;
                return cf;
            }
        }

        if (cf.from_ns && cf.to_ns && *cf.from_ns > *cf.to_ns)
        {
            cf.impossible = true;
            return cf;
        }
        if (cf.needs_extended && cf.extended.has_value() && !*cf.extended)
        {
            cf.impossible = true;
            return cf;
        }
        if (cf.extended.has_value() && !*cf.extended && !f.can_ids.empty() &&
            std::all_of(f.can_ids.begin(), f.can_ids.end(), [](std::uint32_t cid) { return cid > 0x7FFu; }))
        {
            cf.impossible = true;
            return cf;
        }
        if (!f.das.empty() && cf.da_kind.has_value())
        {
            if (*cf.da_kind == CanDaKind::None)
            {
                cf.impossible = true;
                return cf;
            }
            if (*cf.da_kind == CanDaKind::Global &&
                std::find(f.das.begin(), f.das.end(), std::uint8_t{0xFFu}) == f.das.end())
            {
                cf.impossible = true;
                return cf;
            }
            if (*cf.da_kind == CanDaKind::Specific &&
                std::all_of(f.das.begin(), f.das.end(), [](std::uint8_t d) { return d == 0xFFu; }))
            {
                cf.impossible = true;
                return cf;
            }
        }
        if (!f.can_networks.empty())
        {
            cf.has_net_filter = true;
            cf.net_allowed.assign(networks.size(), false);
            bool any = false;
            for (const std::string& wanted : f.can_networks)
            {
                for (std::size_t i = 0; i < networks.size(); ++i)
                {
                    if (networks[i] == wanted)
                    {
                        cf.net_allowed[i] = true;
                        any = true;
                        if (i < 64u)
                        {
                            cf.allowed_net_mask |= (std::uint64_t{1} << i);
                        }
                        else
                        {
                            cf.allow_high_net_idx = true;
                        }
                    }
                }
            }
            if (!any)
            {
                cf.impossible = true;
            }
        }
        return cf;
    }

    [[nodiscard]] bool chunk_may_match(const CanChunkHeader& hdr) const noexcept
    {
        if (impossible || hdr.frame_count == 0)
        {
            return false;
        }
        if (from_ns && hdr.max_at_ns < *from_ns)
        {
            return false;
        }
        if (to_ns && hdr.min_at_ns > *to_ns)
        {
            return false;
        }
        if (has_net_filter)
        {
            const bool low_match = (hdr.net_mask & allowed_net_mask) != 0;
            const bool high_match = allow_high_net_idx && ((hdr.chunk_flags & kCanChunkFlagHighNetIdx) != 0);
            if (!low_match && !high_match)
            {
                return false;
            }
        }
        if (needs_extended || (extended.has_value() && *extended))
        {
            if ((hdr.chunk_flags & kCanChunkFlagHasExt) == 0)
            {
                return false;
            }
        }
        else if (extended.has_value() && !*extended)
        {
            if ((hdr.chunk_flags & kCanChunkFlagHasStd) == 0)
            {
                return false;
            }
        }
        if (rtr.has_value() && *rtr && (hdr.chunk_flags & kCanChunkFlagHasRtr) == 0)
        {
            return false;
        }
        if (fd.has_value() && *fd && (hdr.chunk_flags & kCanChunkFlagHasFd) == 0)
        {
            return false;
        }
        if (!can_ids.empty())
        {
            bool any = false;
            for (const std::uint32_t cid : can_ids)
            {
                if (needs_extended || (extended.has_value() && *extended))
                {
                    if (test_bloom_512(hdr.id_bloom, id_bloom_key(cid & 0x1FFFFFFFu, true)))
                    {
                        any = true;
                        break;
                    }
                }
                else if (extended.has_value() && !*extended)
                {
                    if (cid <= 0x7FFu && test_bloom_512(hdr.id_bloom, id_bloom_key(cid, false)))
                    {
                        any = true;
                        break;
                    }
                }
                else
                {
                    if ((cid <= 0x7FFu && test_bloom_512(hdr.id_bloom, id_bloom_key(cid, false))) ||
                        test_bloom_512(hdr.id_bloom, id_bloom_key(cid & 0x1FFFFFFFu, true)))
                    {
                        any = true;
                        break;
                    }
                }
            }
            if (!any)
            {
                return false;
            }
        }
        if (can_id_prefix.active)
        {
            const bool check_std = (!needs_extended && (!extended.has_value() || !*extended)) &&
                                   ((hdr.chunk_flags & kCanChunkFlagHasStd) != 0);
            const bool check_ext = (!extended.has_value() || *extended) && ((hdr.chunk_flags & kCanChunkFlagHasExt) != 0);
            const bool std_possible = check_std && can_id_prefix.bloom_allows_band(hdr.id_bloom, false);
            const bool ext_possible = check_ext && can_id_prefix.bloom_allows_band(hdr.id_bloom, true);
            if (!std_possible && !ext_possible)
            {
                return false;
            }
        }
        if (!pgns.empty())
        {
            bool any = false;
            for (const std::uint32_t pgn : pgns)
            {
                if (test_bloom_256(hdr.pgn_bloom, pgn))
                {
                    any = true;
                    break;
                }
            }
            if (!any)
            {
                return false;
            }
        }
        if (const auto exact = pgn_prefix.single_exact_pgn(); exact.has_value())
        {
            if (!test_bloom_256(hdr.pgn_bloom, *exact))
            {
                return false;
            }
        }
        if (!sas.empty())
        {
            bool any = false;
            for (const std::uint8_t sa : sas)
            {
                if (test_sa_bitmap(hdr.sa_bitmap, sa))
                {
                    any = true;
                    break;
                }
            }
            if (!any)
            {
                return false;
            }
        }
        return true;
    }

    [[nodiscard]] bool frame_matches(const CanFrameRecord& f) const noexcept
    {
        if (impossible)
        {
            return false;
        }
        if (from_ns && f.at_ns < *from_ns)
        {
            return false;
        }
        if (to_ns && f.at_ns > *to_ns)
        {
            return false;
        }
        if (has_net_filter)
        {
            if (f.net_idx >= net_allowed.size() || !net_allowed[f.net_idx])
            {
                return false;
            }
        }
        const bool is_ext = f.extended();
        if (extended.has_value() && is_ext != *extended)
        {
            return false;
        }
        if (needs_extended && !is_ext)
        {
            return false;
        }
        if (rtr.has_value() && f.rtr() != *rtr)
        {
            return false;
        }
        if (fd.has_value() && f.fd() != *fd)
        {
            return false;
        }
        if (!can_ids.empty() && std::find(can_ids.begin(), can_ids.end(), f.id) == can_ids.end())
        {
            return false;
        }
        if (can_id_prefix.active && !can_id_prefix.matches(f.id, is_ext))
        {
            return false;
        }
        if (needs_extended)
        {
            const std::uint32_t pf = (f.id >> 16) & 0xFFu;
            const std::uint8_t ps = static_cast<std::uint8_t>((f.id >> 8) & 0xFFu);
            const std::uint8_t sa = static_cast<std::uint8_t>(f.id & 0xFFu);
            const bool pdu1 = pf < 240u;
            if (!pgns.empty() || pgn_prefix.active)
            {
                const std::uint32_t pgn = can_j1939_pgn(f.id);
                if (!pgns.empty() && std::find(pgns.begin(), pgns.end(), pgn) == pgns.end())
                {
                    return false;
                }
                if (pgn_prefix.active && !pgn_prefix.matches(pgn))
                {
                    return false;
                }
            }
            if (!sas.empty() && std::find(sas.begin(), sas.end(), sa) == sas.end())
            {
                return false;
            }
            if (!das.empty())
            {
                if (!pdu1 || std::find(das.begin(), das.end(), ps) == das.end())
                {
                    return false;
                }
            }
            if (da_kind.has_value())
            {
                const CanDaKind actual = !pdu1 ? CanDaKind::None : (ps == 0xFFu ? CanDaKind::Global : CanDaKind::Specific);
                if (actual != *da_kind)
                {
                    return false;
                }
            }
        }
        return true;
    }
};

// Shared query execution engine over an indexed sequence of chunks (in-memory or on-disk).
template <typename GetHeaderFn, typename GetPayloadFn>
CanQueryResult run_query_engine(const CanRetention& retention, const std::vector<std::string>& networks,
                                std::size_t chunk_count, GetHeaderFn&& get_header, GetPayloadFn&& get_payload,
                                const CanQueryRequest& req)
{
    CanQueryResult res;
    res.retention = retention;
    res.can_networks = networks;

    const bool zero_probe = req.zero_limit_probe;
    std::uint32_t limit = 0;
    if (!zero_probe)
    {
        if (req.allow_unbounded)
        {
            limit = req.limit == 0 ? kDefaultCanQueryLimit : req.limit;
        }
        else
        {
            limit = req.limit == 0 ? kDefaultCanQueryLimit : std::min(req.limit, kMaxCanQueryLimit);
        }
    }

    std::optional<std::uint32_t> scan_limit;
    if (req.allow_unbounded)
    {
        if (req.scan_limit_chunks > 0)
        {
            scan_limit = req.scan_limit_chunks;
        }
    }
    else
    {
        scan_limit = req.scan_limit_chunks == 0 ? kDefaultCanScanLimitChunks
                                                : std::min(req.scan_limit_chunks, kMaxCanScanLimitChunks);
    }

    if (req.after_seq && *req.after_seq == std::numeric_limits<std::uint64_t>::max())
    {
        return res;
    }
    if (req.before_seq && *req.before_seq == 0)
    {
        return res;
    }

    const std::uint64_t req_min_seq = req.after_seq ? (*req.after_seq + 1) : std::uint64_t{1};
    const std::uint64_t req_max_seq =
        req.before_seq ? (*req.before_seq - 1) : std::numeric_limits<std::uint64_t>::max();
    if (req_min_seq > req_max_seq)
    {
        return res;
    }

    const CompiledFilter cf = CompiledFilter::compile(req.filter, networks);
    if (cf.impossible)
    {
        return res;
    }

    if (retention.dropped_frames > 0)
    {
        if (retention.retained_frames == 0)
        {
            if ((req.after_seq && *req.after_seq < retention.total_frames) || req.before_seq || req.filter.from_ns)
            {
                res.requested_evicted = true;
            }
        }
        else if (retention.oldest_seq > 1)
        {
            if (req.after_seq && *req.after_seq + 1 < retention.oldest_seq)
            {
                res.requested_evicted = true;
            }
            if (req.before_seq && *req.before_seq <= retention.oldest_seq)
            {
                res.requested_evicted = true;
            }
            if (req.filter.from_ns && retention.oldest_at_ns && *req.filter.from_ns < *retention.oldest_at_ns)
            {
                res.requested_evicted = true;
            }
        }
    }

    if (chunk_count == 0 || retention.retained_frames == 0)
    {
        return res;
    }

    const std::uint64_t min_seq = std::max(retention.oldest_seq, req_min_seq);
    const std::uint64_t max_seq = std::min(retention.latest_seq, req_max_seq);
    if (min_seq > max_seq)
    {
        return res;
    }

    // Binary search for [first_ci, last_ci] overlapping [min_seq, max_seq].
    std::size_t lo = 0;
    std::size_t hi = chunk_count;
    while (lo < hi)
    {
        const std::size_t mid = lo + (hi - lo) / 2;
        if (get_header(mid).last_seq() < min_seq)
        {
            lo = mid + 1;
        }
        else
        {
            hi = mid;
        }
    }
    const std::size_t first_ci = lo;
    if (first_ci >= chunk_count || get_header(first_ci).first_seq > max_seq)
    {
        return res;
    }
    lo = first_ci;
    hi = chunk_count;
    while (lo < hi)
    {
        const std::size_t mid = lo + (hi - lo) / 2;
        if (get_header(mid).first_seq <= max_seq)
        {
            lo = mid + 1;
        }
        else
        {
            hi = mid;
        }
    }
    const std::size_t last_ci = lo - 1;
    res.total_chunks_in_range = static_cast<std::uint32_t>(last_ci - first_ci + 1);

    std::vector<std::uint8_t> scratch;
    if (req.direction == CanScanDirection::Forward)
    {
        for (std::size_t ci = first_ci; ci <= last_ci; ++ci)
        {
            const CanChunkHeader& hdr = get_header(ci);
            if (!cf.chunk_may_match(hdr))
            {
                ++res.skipped_chunks;
                continue;
            }
            if (scan_limit && res.scanned_chunks >= *scan_limit)
            {
                res.scan_limited = true;
                res.has_more = true;
                res.cursor_seq =
                    zero_probe ? std::nullopt
                               : (hdr.first_seq > 0 ? std::optional<std::uint64_t>(hdr.first_seq - 1) : std::nullopt);
                break;
            }
            ++res.scanned_chunks;
            const std::span<const std::uint8_t> payload = get_payload(ci, scratch);
            std::size_t off = 0;
            for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
            {
                const std::uint64_t seq = hdr.first_seq + r;
                CanFrameRecord rec{};
                std::size_t next_off = 0;
                if (!decode_record_at(payload, off, seq, rec, next_off))
                {
                    throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                             std::to_string(hdr.file_offset));
                }
                off = next_off;
                if (seq < min_seq)
                {
                    continue;
                }
                if (seq > max_seq)
                {
                    break;
                }
                if (!cf.frame_matches(rec))
                {
                    continue;
                }
                if (res.items.size() < limit)
                {
                    res.items.push_back(rec);
                }
                else
                {
                    res.has_more = true;
                    res.cursor_seq = (limit > 0 && !res.items.empty())
                                         ? std::optional<std::uint64_t>(res.items.back().seq)
                                         : std::nullopt;
                    return res;
                }
            }
        }
    }
    else
    {
        std::vector<std::size_t> offsets;
        for (std::size_t step = 0; step <= last_ci - first_ci; ++step)
        {
            const std::size_t ci = last_ci - step;
            const CanChunkHeader& hdr = get_header(ci);
            if (!cf.chunk_may_match(hdr))
            {
                ++res.skipped_chunks;
                continue;
            }
            if (scan_limit && res.scanned_chunks >= *scan_limit)
            {
                res.scan_limited = true;
                res.has_more = true;
                res.cursor_seq = zero_probe ? std::nullopt : std::optional<std::uint64_t>(hdr.last_seq() + 1);
                break;
            }
            ++res.scanned_chunks;
            const std::span<const std::uint8_t> payload = get_payload(ci, scratch);
            if (res.items.size() == limit)
            {
                // Already filled `limit` items (or zero_limit_probe with limit == 0); confirm this candidate chunk
                // contains at least one actual matching frame before reporting `has_more` (avoids Bloom / DA false
                // positives).
                std::size_t off = 0;
                for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
                {
                    const std::uint64_t seq = hdr.first_seq + r;
                    CanFrameRecord rec{};
                    std::size_t next_off = 0;
                    if (!decode_record_at(payload, off, seq, rec, next_off))
                    {
                        throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                                 std::to_string(hdr.file_offset));
                    }
                    off = next_off;
                    if (seq < min_seq)
                    {
                        continue;
                    }
                    if (seq > max_seq)
                    {
                        break;
                    }
                    if (cf.frame_matches(rec))
                    {
                        res.has_more = true;
                        res.cursor_seq = (limit > 0 && !res.items.empty())
                                             ? std::optional<std::uint64_t>(res.items.back().seq)
                                             : std::nullopt;
                        std::reverse(res.items.begin(), res.items.end());
                        return res;
                    }
                }
                continue;
            }
            offsets.clear();
            offsets.reserve(hdr.frame_count);
            std::size_t off = 0;
            for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
            {
                if (off + kRecordHeaderBytes > payload.size())
                {
                    throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                             std::to_string(hdr.file_offset));
                }
                const std::uint8_t len = payload[off + 15];
                if (len > 64u || off + kRecordHeaderBytes + len > payload.size())
                {
                    throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                             std::to_string(hdr.file_offset));
                }
                offsets.push_back(off);
                off += kRecordHeaderBytes + len;
            }
            for (std::size_t idx = offsets.size(); idx > 0; --idx)
            {
                const std::size_t r = idx - 1;
                const std::uint64_t seq = hdr.first_seq + r;
                if (seq > max_seq)
                {
                    continue;
                }
                if (seq < min_seq)
                {
                    break;
                }
                CanFrameRecord rec{};
                std::size_t next_off = 0;
                if (!decode_record_at(payload, offsets[r], seq, rec, next_off))
                {
                    throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                             std::to_string(hdr.file_offset));
                }
                if (!cf.frame_matches(rec))
                {
                    continue;
                }
                if (res.items.size() < limit)
                {
                    res.items.push_back(rec);
                }
                else
                {
                    res.has_more = true;
                    res.cursor_seq = (limit > 0 && !res.items.empty())
                                         ? std::optional<std::uint64_t>(res.items.back().seq)
                                         : std::nullopt;
                    std::reverse(res.items.begin(), res.items.end());
                    return res;
                }
            }
        }
        std::reverse(res.items.begin(), res.items.end());
    }
    return res;
}

template <typename GetHeaderFn, typename GetPayloadFn>
CanBucketsResult run_buckets_engine(const CanRetention& retention, const std::vector<std::string>& networks,
                                    std::size_t chunk_count, GetHeaderFn&& get_header, GetPayloadFn&& get_payload,
                                    const CanBucketsRequest& req)
{
    CanBucketsResult res;
    res.retention = retention;
    if (chunk_count == 0 || retention.retained_frames == 0 || !retention.oldest_at_ns || !retention.latest_at_ns)
    {
        return res;
    }

    const std::int64_t range_from = req.from_ns.value_or(req.filter.from_ns.value_or(*retention.oldest_at_ns));
    const std::int64_t range_to = req.to_ns.value_or(req.filter.to_ns.value_or(*retention.latest_at_ns));
    if (range_from > range_to)
    {
        return res;
    }

    const std::uint32_t bcount =
        req.bucket_count == 0 ? kDefaultCanBucketCount : std::min(req.bucket_count, kMaxCanBucketCount);
    const std::uint64_t u_from = static_cast<std::uint64_t>(range_from);
    const std::uint64_t span = static_cast<std::uint64_t>(range_to) - u_from;

    res.buckets.resize(bcount);
    for (std::uint32_t i = 0; i < bcount; ++i)
    {
        const std::int64_t b_from = static_cast<std::int64_t>(u_from + mul_div_u64(span, i, bcount));
        const std::int64_t b_to =
            (i + 1 == bcount) ? range_to : static_cast<std::int64_t>(u_from + mul_div_u64(span, i + 1, bcount));
        res.buckets[i].from_ns = b_from;
        res.buckets[i].to_ns = b_to;
    }

    const auto bucket_index_for = [&](std::int64_t at_ns) -> std::uint32_t {
        if (span == 0 || at_ns <= range_from)
        {
            return 0;
        }
        if (at_ns >= range_to)
        {
            return bcount - 1;
        }
        const std::uint64_t rel = static_cast<std::uint64_t>(at_ns) - u_from;
        const std::uint64_t idx = mul_div_u64(rel, bcount, span);
        return static_cast<std::uint32_t>(std::min<std::uint64_t>(idx, bcount - 1));
    };

    CanFilter effective_filter = req.filter;
    effective_filter.from_ns =
        effective_filter.from_ns ? std::max(*effective_filter.from_ns, range_from) : range_from;
    effective_filter.to_ns = effective_filter.to_ns ? std::min(*effective_filter.to_ns, range_to) : range_to;

    if (req.force_empty)
    {
        return res;
    }

    const CompiledFilter cf = CompiledFilter::compile(effective_filter, networks);
    if (cf.impossible)
    {
        return res;
    }

    const std::uint32_t scan_limit =
        req.allow_unbounded
            ? (req.scan_limit_chunks == 0 ? std::numeric_limits<std::uint32_t>::max() : req.scan_limit_chunks)
            : (req.scan_limit_chunks == 0 ? kMaxCanScanLimitChunks
                                          : std::min(req.scan_limit_chunks, kMaxCanScanLimitChunks));

    // Fast header-only approximate path for interior chunks when unfiltered and exact is not requested;
    // decode only boundary chunks that straddle explicit [range_from, range_to] so sub-window counts
    // and first_seq/last_seq never include out-of-window frames.
    if (!req.exact && !req.filter.has_frame_filter() && !req.after_seq.has_value())
    {
        res.approximate = true;
        res.complete = true;
        std::vector<std::uint8_t> scratch;
        for (std::size_t ci = 0; ci < chunk_count; ++ci)
        {
            const CanChunkHeader& hdr = get_header(ci);
            if (hdr.frame_count == 0 || hdr.max_at_ns < range_from || hdr.min_at_ns > range_to)
            {
                ++res.skipped_chunks;
                continue;
            }
            if (hdr.min_at_ns >= range_from && hdr.max_at_ns <= range_to)
            {
                const std::uint32_t first_b = bucket_index_for(hdr.min_at_ns);
                const std::uint32_t last_b = bucket_index_for(hdr.max_at_ns);
                const std::uint32_t num_b = last_b - first_b + 1;
                const std::uint64_t per = hdr.frame_count / num_b;
                const std::uint64_t rem = hdr.frame_count % num_b;
                for (std::uint32_t b = first_b; b <= last_b; ++b)
                {
                    const std::uint64_t add = per + ((b - first_b) < rem ? 1u : 0u);
                    if (add == 0)
                    {
                        continue;
                    }
                    CanBucket& bucket = res.buckets[b];
                    bucket.count += add;
                    if (bucket.first_seq == 0 || hdr.first_seq < bucket.first_seq)
                    {
                        bucket.first_seq = hdr.first_seq;
                    }
                    if (hdr.last_seq() > bucket.last_seq)
                    {
                        bucket.last_seq = hdr.last_seq();
                    }
                }
                continue;
            }
            if (res.scanned_chunks >= scan_limit)
            {
                res.complete = false;
                res.cursor_seq = hdr.first_seq > 0 ? std::optional<std::uint64_t>(hdr.first_seq - 1) : std::nullopt;
                break;
            }
            ++res.scanned_chunks;
            const std::span<const std::uint8_t> payload = get_payload(ci, scratch);
            std::size_t off = 0;
            for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
            {
                const std::uint64_t seq = hdr.first_seq + r;
                CanFrameRecord rec{};
                std::size_t next_off = 0;
                if (!decode_record_at(payload, off, seq, rec, next_off))
                {
                    throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                             std::to_string(hdr.file_offset));
                }
                off = next_off;
                if (rec.at_ns < range_from || rec.at_ns > range_to)
                {
                    continue;
                }
                const std::uint32_t b = bucket_index_for(rec.at_ns);
                CanBucket& bucket = res.buckets[b];
                ++bucket.count;
                if (bucket.first_seq == 0 || seq < bucket.first_seq)
                {
                    bucket.first_seq = seq;
                }
                if (seq > bucket.last_seq)
                {
                    bucket.last_seq = seq;
                }
            }
        }
        return res;
    }

    // Exact filtered path with bounded scan_limit_chunks.
    res.approximate = false;
    if (req.after_seq && *req.after_seq == std::numeric_limits<std::uint64_t>::max())
    {
        res.complete = true;
        return res;
    }
    const std::uint64_t min_seq = req.after_seq ? (*req.after_seq + 1) : retention.oldest_seq;

    std::vector<std::uint8_t> scratch;
    for (std::size_t ci = 0; ci < chunk_count; ++ci)
    {
        const CanChunkHeader& hdr = get_header(ci);
        if (hdr.last_seq() < min_seq || !cf.chunk_may_match(hdr))
        {
            ++res.skipped_chunks;
            continue;
        }
        if (res.scanned_chunks >= scan_limit)
        {
            res.complete = false;
            res.cursor_seq = hdr.first_seq > 0 ? std::optional<std::uint64_t>(hdr.first_seq - 1) : std::nullopt;
            break;
        }
        ++res.scanned_chunks;
        const std::span<const std::uint8_t> payload = get_payload(ci, scratch);
        std::size_t off = 0;
        for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
        {
            const std::uint64_t seq = hdr.first_seq + r;
            CanFrameRecord rec{};
            std::size_t next_off = 0;
            if (!decode_record_at(payload, off, seq, rec, next_off))
            {
                throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                         std::to_string(hdr.file_offset));
            }
            off = next_off;
            if (seq < min_seq || !cf.frame_matches(rec))
            {
                continue;
            }
            const std::uint32_t b = bucket_index_for(rec.at_ns);
            CanBucket& bucket = res.buckets[b];
            ++bucket.count;
            if (bucket.first_seq == 0 || seq < bucket.first_seq)
            {
                bucket.first_seq = seq;
            }
            if (seq > bucket.last_seq)
            {
                bucket.last_seq = seq;
            }
        }
    }
    return res;
}

std::string make_staging_nonce()
{
    static std::atomic<std::uint64_t> seq{0};
    std::random_device rd;
    const auto now = static_cast<std::uint64_t>(std::chrono::steady_clock::now().time_since_epoch().count());
    const auto tid = static_cast<std::uint64_t>(std::hash<std::thread::id>{}(std::this_thread::get_id()));
    std::uint64_t v = (static_cast<std::uint64_t>(rd()) << 32) ^ static_cast<std::uint64_t>(rd());
    v ^= now * 0x9E3779B97F4A7C15ULL;
    v ^= tid + 0xBF58476D1CE4E5B9ULL;
    v ^= seq.fetch_add(1, std::memory_order_relaxed) * 0x94D049BB133111EBULL;
    char buf[17];
    std::snprintf(buf, sizeof(buf), "%016llx", static_cast<unsigned long long>(v));
    return std::string(buf);
}

class StagingCanLogWriter
{
public:
    StagingCanLogWriter() = default;
    ~StagingCanLogWriter() { abort_cleanup(); }

    StagingCanLogWriter(const StagingCanLogWriter&) = delete;
    StagingCanLogWriter& operator=(const StagingCanLogWriter&) = delete;

    [[nodiscard]] std::string open_beside(const std::filesystem::path& target)
    {
        const std::filesystem::path dir = target.has_parent_path() ? target.parent_path() : std::filesystem::path(".");
        const std::filesystem::path base = target.filename();
        for (int attempt = 0; attempt < 16; ++attempt)
        {
            std::filesystem::path candidate = dir / base;
            candidate += ".writing-" + make_staging_nonce() + ".tmp";
#ifdef _WIN32
            const HANDLE h = ::CreateFileW(candidate.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                                           FILE_ATTRIBUTE_NORMAL, nullptr);
            if (h == INVALID_HANDLE_VALUE || h == nullptr)
            {
                const DWORD err = ::GetLastError();
                if (err == ERROR_FILE_EXISTS || err == ERROR_ALREADY_EXISTS)
                {
                    continue;
                }
                return "cannot create staging CAN log file (Windows error " + std::to_string(err) + ")";
            }
            handle_ = reinterpret_cast<std::intptr_t>(h);
            staging_path_ = std::move(candidate);
            buf_.reserve(kBufferBytes);
            return {};
#else
            int fd = -1;
            do
            {
                fd = ::open(candidate.c_str(), O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0666);
            } while (fd < 0 && errno == EINTR);
            if (fd < 0)
            {
                if (errno == EEXIST)
                {
                    continue;
                }
                return std::string("cannot create staging CAN log file (") + std::strerror(errno) + ")";
            }
            handle_ = static_cast<std::intptr_t>(fd);
            staging_path_ = std::move(candidate);
            buf_.reserve(kBufferBytes);
            return {};
#endif
        }
        return "cannot create unique staging CAN log file";
    }

    [[nodiscard]] bool write(const std::uint8_t* data, std::size_t size)
    {
        if (!error_.empty() || size == 0)
        {
            return error_.empty();
        }
        hasher_.update(std::span<const std::uint8_t>(data, size));
        bytes_written_ += static_cast<std::uint64_t>(size);
        if (buf_.size() + size > kBufferBytes)
        {
            if (!flush_buffer())
            {
                return false;
            }
            if (size >= kBufferBytes)
            {
                return write_raw(data, size);
            }
        }
        buf_.insert(buf_.end(), data, data + size);
        return true;
    }

    [[nodiscard]] std::string finish_and_close()
    {
        if (error_.empty())
        {
            static_cast<void>(flush_buffer());
        }
        if (handle_ != -1)
        {
#ifdef _WIN32
            const HANDLE h = reinterpret_cast<HANDLE>(std::exchange(handle_, -1));
            if (::CloseHandle(h) == 0 && error_.empty())
            {
                error_ = "closing staging CAN log file failed (Windows error " + std::to_string(::GetLastError()) + ")";
            }
#else
            const int fd = static_cast<int>(std::exchange(handle_, -1));
            if (::close(fd) != 0 && error_.empty())
            {
                error_ = std::string("closing staging CAN log file failed (") + std::strerror(errno) + ")";
            }
#endif
        }
        return error_;
    }

    [[nodiscard]] const std::filesystem::path& staging_path() const noexcept { return staging_path_; }
    [[nodiscard]] std::uint64_t bytes_written() const noexcept { return bytes_written_; }
    [[nodiscard]] std::string finalize_sha256_hex() { return hasher_.finalize_hex(); }

    void disarm() noexcept { staging_path_.clear(); }

    void abort_cleanup() noexcept
    {
        if (handle_ != -1)
        {
#ifdef _WIN32
            ::CloseHandle(reinterpret_cast<HANDLE>(std::exchange(handle_, -1)));
#else
            ::close(static_cast<int>(std::exchange(handle_, -1)));
#endif
        }
        if (!staging_path_.empty())
        {
            std::error_code ignored;
            std::filesystem::remove(staging_path_, ignored);
            staging_path_.clear();
        }
    }

private:
    static constexpr std::size_t kBufferBytes = 65536;

    [[nodiscard]] bool flush_buffer()
    {
        if (buf_.empty())
        {
            return true;
        }
        const bool ok = write_raw(buf_.data(), buf_.size());
        buf_.clear();
        return ok;
    }

    [[nodiscard]] bool write_raw(const std::uint8_t* data, std::size_t size)
    {
        std::size_t off = 0;
        while (off < size)
        {
#ifdef _WIN32
            const DWORD want = static_cast<DWORD>(std::min<std::size_t>(size - off, std::size_t{1u} << 30));
            DWORD wrote = 0;
            if (!::WriteFile(reinterpret_cast<HANDLE>(handle_), data + off, want, &wrote, nullptr) || wrote == 0)
            {
                error_ = "writing CAN log binary file failed (Windows error " + std::to_string(::GetLastError()) + ")";
                return false;
            }
            off += wrote;
#else
            const std::size_t want = std::min<std::size_t>(size - off, std::size_t{1u} << 30);
            const ssize_t wrote = ::write(static_cast<int>(handle_), data + off, want);
            if (wrote < 0)
            {
                if (errno == EINTR)
                {
                    continue;
                }
                error_ = std::string("writing CAN log binary file failed (") + std::strerror(errno) + ")";
                return false;
            }
            if (wrote == 0)
            {
                error_ = "writing CAN log binary file failed (short write)";
                return false;
            }
            off += static_cast<std::size_t>(wrote);
#endif
        }
        return true;
    }

    std::intptr_t handle_ = -1;
    std::filesystem::path staging_path_{};
    std::vector<std::uint8_t> buf_{};
    detail::Sha256 hasher_{};
    std::uint64_t bytes_written_ = 0;
    std::string error_{};
};

std::string atomic_replace_file_impl(const std::filesystem::path& staging, const std::filesystem::path& target)
{
#ifdef _WIN32
    // Prefer Win10+ FileRenameInfoEx with POSIX_SEMANTICS so atomic replacement succeeds even when
    // another reader holds `target` open with FILE_SHARE_DELETE, without touching the old file's data.
    // Normalize `target` to a preferred backslash absolute path because FileRenameInfoEx rejects
    // forward slashes (ERROR_INVALID_PARAMETER) and non-qualified relative paths with RootDirectory=null.
    struct RenameInfoExLayout
    {
        DWORD Flags;
        HANDLE RootDirectory;
        DWORD FileNameLength;
        WCHAR FileName[1];
    };
    std::error_code abs_ec;
    std::filesystem::path normalized = std::filesystem::absolute(target, abs_ec);
    if (abs_ec || normalized.empty())
    {
        normalized = target;
    }
    normalized.make_preferred();
    const std::wstring dst = normalized.native();
    const HANDLE h = ::CreateFileW(staging.c_str(), DELETE | SYNCHRONIZE,
                                   FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                                   FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE && h != nullptr)
    {
        const std::size_t total_bytes = offsetof(RenameInfoExLayout, FileName) + (dst.size() + 1) * sizeof(WCHAR);
        std::vector<std::uint8_t> info_buf(total_bytes, 0);
        auto* info = reinterpret_cast<RenameInfoExLayout*>(info_buf.data());
        info->Flags = 0x00000001u | 0x00000002u; // FILE_RENAME_FLAG_REPLACE_IF_EXISTS | POSIX_SEMANTICS
        info->RootDirectory = nullptr;
        info->FileNameLength = static_cast<DWORD>(dst.size() * sizeof(WCHAR));
        std::memcpy(info->FileName, dst.c_str(), (dst.size() + 1) * sizeof(WCHAR));
        const BOOL ok = ::SetFileInformationByHandle(
            h, static_cast<FILE_INFO_BY_HANDLE_CLASS>(22), info_buf.data(), static_cast<DWORD>(info_buf.size()));
        ::CloseHandle(h);
        if (ok != 0)
        {
            return {};
        }
    }
    if (::MoveFileExW(staging.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING) != 0)
    {
        return {};
    }
    const DWORD err = ::GetLastError();
    if (err == ERROR_ACCESS_DENIED)
    {
        // Fallback for open FILE_SHARE_DELETE handles on volumes lacking FileRenameInfoEx.
        std::filesystem::path displaced = normalized;
        displaced += ".displaced-" + make_staging_nonce() + ".tmp";
        if (::MoveFileExW(dst.c_str(), displaced.c_str(), MOVEFILE_REPLACE_EXISTING) != 0)
        {
            if (::MoveFileExW(staging.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING) != 0)
            {
                static_cast<void>(::DeleteFileW(displaced.c_str()));
                return {};
            }
            const DWORD err2 = ::GetLastError();
            static_cast<void>(::MoveFileExW(displaced.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING));
            return "replacing file failed (Windows error " + std::to_string(err2) + ")";
        }
    }
    return "replacing file failed (Windows error " + std::to_string(err) + ")";
#else
    if (::rename(staging.c_str(), target.c_str()) != 0)
    {
        return std::string("replacing file failed (") + std::strerror(errno) + ")";
    }
    return {};
#endif
}

std::string write_canlog_sink(StagingCanLogWriter& out, const std::vector<std::string>& networks,
                              const CanRetention& retention, const std::vector<CanNetworkSummary>& net_summaries,
                              const std::vector<std::shared_ptr<const CanChunk>>& chunks)
{
    // 1. Build network table bytes and compute aligned chunks_offset.
    std::vector<std::uint8_t> net_table;
    for (const std::string& name : networks)
    {
        const std::size_t n = std::min<std::size_t>(name.size(), std::numeric_limits<std::uint16_t>::max());
        const std::size_t pos = net_table.size();
        net_table.resize(pos + 2 + n);
        put_u16_le(net_table.data() + pos, static_cast<std::uint16_t>(n));
        if (n > 0)
        {
            std::memcpy(net_table.data() + pos + 2, name.data(), n);
        }
    }
    const std::uint64_t net_table_offset = kCanLogFileHeaderBytes;
    const std::uint64_t chunks_offset = align8(net_table_offset + net_table.size());
    net_table.resize(static_cast<std::size_t>(chunks_offset - net_table_offset), 0);

    // 2. Write 64-byte File Header.
    std::array<std::uint8_t, kCanLogFileHeaderBytes> file_hdr{};
    std::memcpy(file_hdr.data() + 0, kCanLogFileMagic.data(), 8);
    put_u16_le(file_hdr.data() + 8, kCanLogFormatVersion);
    put_u16_le(file_hdr.data() + 10, static_cast<std::uint16_t>(kCanLogFileHeaderBytes));
    put_u32_le(file_hdr.data() + 12, kCanLogFileFlagLittleEndian);
    put_u64_le(file_hdr.data() + 16, retention.max_bytes);
    put_u32_le(file_hdr.data() + 24, retention.chunk_target_bytes);
    put_u32_le(file_hdr.data() + 28, static_cast<std::uint32_t>(networks.size()));
    put_u64_le(file_hdr.data() + 32, net_table_offset);
    put_u64_le(file_hdr.data() + 40, chunks_offset);
    if (!out.write(file_hdr.data(), file_hdr.size()))
    {
        return out.finish_and_close();
    }

    // 3. Write Network Table.
    if (!net_table.empty() && !out.write(net_table.data(), net_table.size()))
    {
        return out.finish_and_close();
    }

    // 4. Write Chunks (each 192 B Header + payload + zero pad to 8 B).
    std::vector<CanChunkHeader> disk_headers;
    disk_headers.reserve(chunks.size());
    std::uint64_t cursor = chunks_offset;
    static constexpr std::array<std::uint8_t, 8> kZeros{};
    std::array<std::uint8_t, kCanLogChunkHeaderBytes> ch_buf{};
    for (const auto& chunk : chunks)
    {
        CanChunkHeader hdr = chunk->header;
        hdr.payload_size = static_cast<std::uint32_t>(chunk->payload.size());
        hdr.uncompressed_size = hdr.payload_size;
        hdr.payload_crc32 = can_log_crc32(chunk->payload);
        hdr.file_offset = cursor;
        encode_chunk_header(ch_buf.data(), hdr);
        if (!out.write(ch_buf.data(), ch_buf.size()))
        {
            return out.finish_and_close();
        }
        if (!chunk->payload.empty() && !out.write(chunk->payload.data(), chunk->payload.size()))
        {
            return out.finish_and_close();
        }
        const std::uint64_t unaligned_end = cursor + kCanLogChunkHeaderBytes + chunk->payload.size();
        const std::uint64_t aligned_end = align8(unaligned_end);
        if (aligned_end > unaligned_end &&
            !out.write(kZeros.data(), static_cast<std::size_t>(aligned_end - unaligned_end)))
        {
            return out.finish_and_close();
        }
        cursor = aligned_end;
        disk_headers.push_back(hdr);
    }

    // 5. Write EOF Chunk Index Table.
    const std::uint64_t index_offset = cursor;
    for (const CanChunkHeader& hdr : disk_headers)
    {
        encode_chunk_header(ch_buf.data(), hdr);
        if (!out.write(ch_buf.data(), ch_buf.size()))
        {
            return out.finish_and_close();
        }
        cursor += kCanLogChunkHeaderBytes;
    }

    // 6. Write Per-Network Drop Table.
    const std::uint64_t drop_table_offset = cursor;
    std::array<std::uint8_t, kCanLogDropEntryBytes> drop_buf{};
    for (std::size_t i = 0; i < networks.size(); ++i)
    {
        const CanNetworkSummary ns = i < net_summaries.size() ? net_summaries[i] : CanNetworkSummary{};
        put_u64_le(drop_buf.data() + 0, ns.total_frames);
        put_u64_le(drop_buf.data() + 8, ns.dropped_frames);
        put_u64_le(drop_buf.data() + 16, ns.untimed_dropped);
        put_i64_le(drop_buf.data() + 24, ns.dropped_from_ns.value_or(-1));
        put_i64_le(drop_buf.data() + 32, ns.dropped_before_ns.value_or(-1));
        if (!out.write(drop_buf.data(), drop_buf.size()))
        {
            return out.finish_and_close();
        }
        cursor += kCanLogDropEntryBytes;
    }

    // 7. Write 64-byte File Footer.
    std::array<std::uint8_t, kCanLogFileFooterBytes> footer{};
    put_u64_le(footer.data() + 0, index_offset);
    put_u64_le(footer.data() + 8, drop_table_offset);
    put_u32_le(footer.data() + 16, static_cast<std::uint32_t>(disk_headers.size()));
    put_u32_le(footer.data() + 20, kCanLogFooterFlagCleanClose);
    put_u64_le(footer.data() + 24, retention.total_frames);
    put_u64_le(footer.data() + 32, retention.retained_frames);
    put_u64_le(footer.data() + 40, retention.oldest_seq);
    put_u64_le(footer.data() + 48, retention.latest_seq);
    std::memcpy(footer.data() + 56, kCanLogFooterMagic.data(), 8);
    if (!out.write(footer.data(), footer.size()))
    {
        return out.finish_and_close();
    }
    return out.finish_and_close();
}

// Splits a boundary chunk around rejected interior records so surviving frames keep their
// exact canonical frame_seq without renumbering or creating intra-chunk sequence drift.
template <typename Container>
void append_admitted_runs(const CanChunk& src, const CanCutoff& cutoff, std::size_t num_networks, Container& dst,
                          std::uint64_t& new_bytes, std::uint64_t& trimmed_total,
                          std::vector<std::uint64_t>& trimmed_per_net)
{
    std::unique_ptr<CanChunk> run;
    const auto flush_run = [&] {
        if (run && run->header.frame_count > 0)
        {
            run->header.payload_size = static_cast<std::uint32_t>(run->payload.size());
            run->header.uncompressed_size = run->header.payload_size;
            run->header.payload_crc32 = can_log_crc32(run->payload);
            std::shared_ptr<const CanChunk> finalized(std::move(run));
            new_bytes += finalized->stored_bytes();
            dst.push_back(std::move(finalized));
        }
        run.reset();
    };
    std::size_t off = 0;
    for (std::uint32_t r = 0; r < src.header.frame_count; ++r)
    {
        const std::uint64_t seq = src.header.first_seq + r;
        CanFrameRecord rec{};
        std::size_t next_off = 0;
        if (!decode_record_at(src.payload, off, seq, rec, next_off))
        {
            break;
        }
        off = next_off;
        if (cutoff.admits(rec.at_ns))
        {
            if (!run)
            {
                run = std::make_unique<CanChunk>();
                run->net_counts.assign(num_networks, 0);
                run->net_min_at_ns.assign(num_networks, 0);
            }
            append_record_to_chunk(*run, seq, rec.at_ns, rec.net_idx, rec.id, rec.extended(), rec.rtr(), rec.fd(),
                                   rec.dlc, std::span<const std::uint8_t>(rec.data.data(), rec.data_len));
        }
        else
        {
            flush_run();
            ++trimmed_total;
            if (rec.net_idx < trimmed_per_net.size())
            {
                ++trimmed_per_net[rec.net_idx];
            }
        }
    }
    flush_run();
}

template <typename GetHeaderFn, typename GetPayloadFn>
CanLatestResult run_latest_engine(const CanRetention& retention, const std::vector<std::string>& networks,
                                  std::size_t chunk_count, GetHeaderFn&& get_header, GetPayloadFn&& get_payload,
                                  std::size_t max_keys)
{
    if (max_keys < 1)
    {
        throw std::invalid_argument("max_keys must be >= 1");
    }

    CanLatestResult res;
    res.retention = retention;
    res.can_networks = networks;
    if (chunk_count == 0 || retention.retained_frames == 0)
    {
        return res;
    }

    // Canonicalize duplicate network-table strings to their first index so the key is strictly
    // (network_name, extended, id) while keeping O(1) integer hashing in the hot frame loop.
    std::vector<std::uint32_t> canon_net(networks.size(), 0);
    for (std::size_t i = 0; i < networks.size(); ++i)
    {
        std::size_t first = i;
        for (std::size_t j = 0; j < i; ++j)
        {
            if (networks[j] == networks[i])
            {
                first = j;
                break;
            }
        }
        canon_net[i] = static_cast<std::uint32_t>(first);
    }
    const std::uint32_t unknown_net_canon = static_cast<std::uint32_t>(networks.size());

    struct LatestSlot
    {
        CanFrameRecord latest{};
        bool has_prev = false;
        std::uint8_t prev_data_len = 0;
        std::uint8_t prev_dlc = 0;
        std::array<std::uint8_t, 64> prev_data{};
        std::uint64_t count = 0;
        bool has_last_interval = false;
        std::int64_t last_interval_ns = 0;
        bool has_last_at = false;
        std::int64_t last_at_ns = 0;
    };

    const std::size_t init_cap = std::min<std::size_t>(max_keys, 256);
    std::vector<LatestSlot> slots;
    slots.reserve(init_cap);
    std::unordered_map<std::uint64_t, std::size_t> key_to_slot;
    key_to_slot.reserve(init_cap);

    std::vector<std::uint8_t> scratch;
    for (std::size_t ci = 0; ci < chunk_count; ++ci)
    {
        const CanChunkHeader& hdr = get_header(ci);
        const std::span<const std::uint8_t> payload = get_payload(ci, scratch);
        std::size_t off = 0;
        for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
        {
            const std::uint64_t seq = hdr.first_seq + r;
            CanFrameRecord rec{};
            std::size_t next_off = 0;
            if (!decode_record_at(payload, off, seq, rec, next_off))
            {
                throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                         std::to_string(hdr.file_offset));
            }
            off = next_off;

            const std::uint32_t eff_net =
                rec.net_idx < canon_net.size() ? canon_net[rec.net_idx] : unknown_net_canon;
            const std::uint64_t key = (static_cast<std::uint64_t>(eff_net) << 33) |
                                      (rec.extended() ? (std::uint64_t{1} << 32) : std::uint64_t{0}) |
                                      static_cast<std::uint64_t>(rec.id);

            const auto it = key_to_slot.find(key);
            if (it == key_to_slot.end())
            {
                if (slots.size() >= max_keys)
                {
                    ++res.overflow;
                    continue;
                }
                const std::size_t idx = slots.size();
                key_to_slot.emplace(key, idx);
                LatestSlot slot{};
                slot.latest = rec;
                slot.count = 1;
                if (rec.at_ns >= 0)
                {
                    slot.has_last_at = true;
                    slot.last_at_ns = rec.at_ns;
                }
                slots.push_back(slot);
            }
            else
            {
                LatestSlot& slot = slots[it->second];
                slot.has_prev = true;
                slot.prev_dlc = slot.latest.dlc;
                slot.prev_data_len = slot.latest.data_len;
                if (slot.prev_data_len > 0)
                {
                    std::memcpy(slot.prev_data.data(), slot.latest.data.data(), slot.prev_data_len);
                }
                slot.latest = rec;
                ++slot.count;
                if (rec.at_ns >= 0)
                {
                    if (slot.has_last_at)
                    {
                        // Both rec.at_ns >= 0 and slot.last_at_ns >= 0, so signed int64_t subtraction never overflows.
                        slot.last_interval_ns = rec.at_ns - slot.last_at_ns;
                        slot.has_last_interval = true;
                    }
                    slot.last_at_ns = rec.at_ns;
                    slot.has_last_at = true;
                }
            }
        }
    }

    res.entries.reserve(slots.size());
    for (const LatestSlot& slot : slots)
    {
        CanLatestEntry entry{};
        entry.latest = slot.latest;
        if (slot.has_prev)
        {
            entry.prev_data.emplace(slot.prev_data.data(), slot.prev_data.data() + slot.prev_data_len);
            entry.prev_dlc = slot.prev_dlc;
        }
        entry.count = slot.count;
        if (slot.has_last_interval)
        {
            entry.last_interval_ns = slot.last_interval_ns;
        }
        if (slot.has_last_at)
        {
            entry.last_at_ns = slot.last_at_ns;
        }
        res.entries.push_back(std::move(entry));
    }
    return res;
}

} // namespace

bool decode_can_record_at(std::span<const std::uint8_t> payload, std::size_t offset, std::uint64_t seq,
                          CanFrameRecord& out, std::size_t& next_offset) noexcept
{
    if (offset + kRecordHeaderBytes > payload.size())
    {
        return false;
    }
    const std::uint8_t* p = payload.data() + offset;
    const std::uint8_t flags_dlc = p[14];
    const std::uint8_t len = p[15];
    if (len > 64u || offset + kRecordHeaderBytes + len > payload.size())
    {
        return false;
    }
    out.seq = seq;
    out.at_ns = get_i64_le(p + 0);
    out.id = get_u32_le(p + 8);
    out.net_idx = get_u16_le(p + 12);
    out.dlc = static_cast<std::uint8_t>(flags_dlc & 0x0Fu);
    out.flags = static_cast<std::uint8_t>(((flags_dlc & 0x10u) != 0 ? kCanFrameFlagExtended : 0u) |
                                          ((flags_dlc & 0x20u) != 0 ? kCanFrameFlagRtr : 0u) |
                                          ((flags_dlc & 0x40u) != 0 ? kCanFrameFlagFd : 0u));
    out.data_len = len;
    if (len > 0)
    {
        std::memcpy(out.data.data(), p + kRecordHeaderBytes, len);
    }
    next_offset = offset + kRecordHeaderBytes + len;
    return true;
}

std::filesystem::path can_log_path_for(const std::filesystem::path& timeline_path)
{
    const std::filesystem::path filename = timeline_path.filename();
    const std::u8string u8 = filename.u8string();
    std::string name(reinterpret_cast<const char*>(u8.data()), u8.size());
    bool ends_json = false;
    if (name.size() >= 5)
    {
        const std::string_view suffix(name.data() + name.size() - 5, 5);
        ends_json = (suffix[0] == '.' && std::tolower(static_cast<unsigned char>(suffix[1])) == 'j' &&
                     std::tolower(static_cast<unsigned char>(suffix[2])) == 's' &&
                     std::tolower(static_cast<unsigned char>(suffix[3])) == 'o' &&
                     std::tolower(static_cast<unsigned char>(suffix[4])) == 'n');
    }
    if (ends_json)
    {
        name.replace(name.size() - 5, 5, ".canlog");
    }
    else
    {
        name += ".canlog";
    }
    const std::u8string out_u8(reinterpret_cast<const char8_t*>(name.data()), name.size());
    return timeline_path.parent_path() / std::filesystem::path(out_u8);
}

std::uint32_t can_log_crc32(std::span<const std::uint8_t> data) noexcept
{
    // Slice-by-8 IEEE 802.3 CRC-32 (~4-6x faster than byte-wise lookup on 60 MiB .canlog scans).
    static const std::array<std::array<std::uint32_t, 256>, 8> kTables = [] {
        std::array<std::array<std::uint32_t, 256>, 8> t{};
        for (std::uint32_t i = 0; i < 256u; ++i)
        {
            std::uint32_t c = i;
            for (int k = 0; k < 8; ++k)
            {
                c = (c & 1u) != 0 ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
            }
            t[0][i] = c;
        }
        for (std::uint32_t i = 0; i < 256u; ++i)
        {
            std::uint32_t c = t[0][i];
            for (std::size_t s = 1; s < 8; ++s)
            {
                c = t[0][c & 0xFFu] ^ (c >> 8);
                t[s][i] = c;
            }
        }
        return t;
    }();
    std::uint32_t crc = 0xFFFFFFFFu;
    const std::uint8_t* p = data.data();
    std::size_t n = data.size();
    while (n >= 8u)
    {
        const std::uint32_t lo = get_u32_le(p) ^ crc;
        const std::uint32_t hi = get_u32_le(p + 4);
        crc = kTables[7][lo & 0xFFu] ^ kTables[6][(lo >> 8) & 0xFFu] ^ kTables[5][(lo >> 16) & 0xFFu] ^
              kTables[4][(lo >> 24) & 0xFFu] ^ kTables[3][hi & 0xFFu] ^ kTables[2][(hi >> 8) & 0xFFu] ^
              kTables[1][(hi >> 16) & 0xFFu] ^ kTables[0][(hi >> 24) & 0xFFu];
        p += 8;
        n -= 8;
    }
    while (n > 0u)
    {
        crc = kTables[0][(crc ^ *p++) & 0xFFu] ^ (crc >> 8);
        --n;
    }
    return crc ^ 0xFFFFFFFFu;
}

std::string can_log_sha256_hex(std::span<const std::uint8_t> data)
{
    detail::Sha256 hasher;
    hasher.update(data);
    return hasher.finalize_hex();
}

// ---- CanRingLog --------------------------------------------------------------------------------

CanRingLog::CanRingLog(std::vector<std::string> networks, CanRingOptions options) :
  networks_(std::move(networks)),
  max_bytes_(std::max<std::uint64_t>(options.max_bytes, kCanLogChunkHeaderBytes + kMinCanChunkTargetBytes)),
  chunk_target_bytes_(std::max<std::uint32_t>(options.chunk_target_bytes, kMinCanChunkTargetBytes)),
  net_stats_(networks_.size())
{
    // If max_bytes is tiny (e.g. unit tests), ensure chunk_target_bytes allows multiple chunks.
    const std::uint64_t max_payload_for_two =
        max_bytes_ > 2 * kCanLogChunkHeaderBytes ? (max_bytes_ / 2 - kCanLogChunkHeaderBytes) : kMinCanChunkTargetBytes;
    if (chunk_target_bytes_ > max_payload_for_two && max_payload_for_two >= kMinCanChunkTargetBytes)
    {
        chunk_target_bytes_ = static_cast<std::uint32_t>(max_payload_for_two);
    }
    reset_active_locked();
}

void CanRingLog::reset_active_locked()
{
    active_chunk_ = std::make_unique<CanChunk>();
    active_chunk_->payload.reserve(static_cast<std::size_t>(chunk_target_bytes_) + 96u);
    active_chunk_->net_counts.assign(networks_.size(), 0);
    active_chunk_->net_min_at_ns.assign(networks_.size(), 0);
}

void CanRingLog::seal_active_locked()
{
    if (!active_chunk_ || active_chunk_->header.frame_count == 0)
    {
        return;
    }
    active_chunk_->header.payload_size = static_cast<std::uint32_t>(active_chunk_->payload.size());
    active_chunk_->header.uncompressed_size = active_chunk_->header.payload_size;
    active_chunk_->header.payload_crc32 = can_log_crc32(active_chunk_->payload);
    std::shared_ptr<const CanChunk> sealed(std::move(active_chunk_));
    retained_sealed_bytes_ += sealed->stored_bytes();
    sealed_chunks_.push_back(std::move(sealed));
    evict_locked();
    if (!closed_)
    {
        reset_active_locked();
    }
}

void CanRingLog::evict_locked() noexcept
{
    const std::uint64_t active_bytes =
        (active_chunk_ && active_chunk_->header.frame_count > 0) ? active_chunk_->stored_bytes() : 0;
    const std::size_t min_sealed = active_bytes > 0 ? 0 : 1;
    while (sealed_chunks_.size() > min_sealed && retained_sealed_bytes_ + active_bytes > max_bytes_)
    {
        const auto& oldest = sealed_chunks_.front();
        retained_sealed_bytes_ -= oldest->stored_bytes();
        retained_frames_ -= oldest->header.frame_count;
        dropped_frames_ += oldest->header.frame_count;
        for (std::size_t i = 0; i < oldest->net_counts.size() && i < net_stats_.size(); ++i)
        {
            const std::uint32_t cnt = oldest->net_counts[i];
            if (cnt > 0)
            {
                net_stats_[i].dropped_frames += cnt;
                const std::int64_t t = oldest->net_min_at_ns[i];
                net_stats_[i].dropped_from_ns =
                    net_stats_[i].dropped_from_ns ? std::min(*net_stats_[i].dropped_from_ns, t) : t;
            }
        }
        sealed_chunks_.pop_front();
    }
}

std::uint64_t CanRingLog::append(SimTime at, std::uint16_t net_idx, std::uint32_t id, bool extended, bool rtr, bool fd,
                                 std::uint8_t dlc, std::span<const std::uint8_t> data) noexcept
{
    const std::lock_guard lock(mutex_);
    if (closed_ || net_idx >= networks_.size())
    {
        return 0;
    }
    if (!active_chunk_)
    {
        reset_active_locked();
    }
    const std::int64_t at_ns = to_ns(at);
    const std::uint64_t seq = next_seq_++;
    append_record_to_chunk(*active_chunk_, seq, at_ns, net_idx, id, extended, rtr, fd, dlc, data);
    ++total_frames_;
    ++retained_frames_;
    ++net_stats_[net_idx].total_frames;

    if (active_chunk_->payload.size() >= chunk_target_bytes_)
    {
        seal_active_locked();
    }
    else if (!sealed_chunks_.empty() && retained_sealed_bytes_ + active_chunk_->stored_bytes() > max_bytes_)
    {
        evict_locked();
    }
    return seq;
}

void CanRingLog::note_untimed_dropped(std::uint16_t net_idx, std::uint64_t count) noexcept
{
    if (count == 0)
    {
        return;
    }
    const std::lock_guard lock(mutex_);
    if (closed_ || net_idx >= net_stats_.size())
    {
        return;
    }
    net_stats_[net_idx].untimed_dropped += count;
    untimed_dropped_ += count;
}

void CanRingLog::close(std::optional<CanCutoff> cutoff)
{
    const std::lock_guard lock(mutex_);
    if (closed_)
    {
        return;
    }
    closed_ = true;
    seal_active_locked();
    active_chunk_.reset();

    if (cutoff)
    {
        // Trim frames rejected by the deterministic scenario cutoff (adjusting totals so
        // total_frames == retained_frames + dropped_frames remains exact).
        std::deque<std::shared_ptr<const CanChunk>> kept;
        std::uint64_t trimmed_total = 0;
        std::vector<std::uint64_t> trimmed_per_net(networks_.size(), 0);
        std::uint64_t new_sealed_bytes = 0;

        for (const auto& chunk : sealed_chunks_)
        {
            if (cutoff->admits(chunk->header.max_at_ns))
            {
                new_sealed_bytes += chunk->stored_bytes();
                kept.push_back(chunk);
                continue;
            }
            append_admitted_runs(*chunk, *cutoff, networks_.size(), kept, new_sealed_bytes, trimmed_total,
                                 trimmed_per_net);
        }
        sealed_chunks_ = std::move(kept);
        retained_sealed_bytes_ = new_sealed_bytes;
        retained_frames_ -= trimmed_total;
        total_frames_ -= trimmed_total;
        for (std::size_t i = 0; i < net_stats_.size(); ++i)
        {
            net_stats_[i].total_frames -= trimmed_per_net[i];
        }
    }
}

std::optional<std::int64_t> CanRingLog::oldest_kept_for_net_locked(std::size_t net_idx,
                                                                   const CanChunk* active_opt) const noexcept
{
    for (const auto& c : sealed_chunks_)
    {
        if (net_idx < c->net_counts.size() && c->net_counts[net_idx] > 0)
        {
            return c->net_min_at_ns[net_idx];
        }
    }
    if (active_opt != nullptr && net_idx < active_opt->net_counts.size() && active_opt->net_counts[net_idx] > 0)
    {
        return active_opt->net_min_at_ns[net_idx];
    }
    return std::nullopt;
}

CanRingSnapshot CanRingLog::take_snapshot_locked(std::optional<CanCutoff> cutoff) const
{
    CanRingSnapshot snap;
    snap.chunks.reserve(sealed_chunks_.size() + 1);
    for (const auto& c : sealed_chunks_)
    {
        snap.chunks.push_back(c);
    }
    const CanChunk* active_ptr = nullptr;
    if (active_chunk_ && active_chunk_->header.frame_count > 0)
    {
        // Copy only the small active chunk (<= 64 KiB) so callers read completely lock-free.
        auto copy = std::make_shared<CanChunk>(*active_chunk_);
        active_ptr = copy.get();
        snap.chunks.push_back(std::move(copy));
    }

    snap.retention.available = true;
    snap.retention.recording = !closed_;
    snap.retention.closed = closed_;
    snap.retention.clean_close = true;
    snap.retention.max_bytes = max_bytes_;
    snap.retention.chunk_target_bytes = chunk_target_bytes_;
    snap.retention.total_frames = total_frames_;
    snap.retention.retained_frames = retained_frames_;
    snap.retention.dropped_frames = dropped_frames_;
    snap.retention.untimed_dropped = untimed_dropped_;

    snap.network_summaries.resize(networks_.size());
    for (std::size_t i = 0; i < networks_.size(); ++i)
    {
        CanNetworkSummary& ns = snap.network_summaries[i];
        ns.name = networks_[i];
        ns.total_frames = net_stats_[i].total_frames;
        ns.dropped_frames = net_stats_[i].dropped_frames;
        ns.untimed_dropped = net_stats_[i].untimed_dropped;
        ns.dropped_from_ns = net_stats_[i].dropped_from_ns;
        if (ns.dropped_frames > 0)
        {
            ns.dropped_before_ns = oldest_kept_for_net_locked(i, active_ptr);
        }
    }

    if (cutoff && !snap.chunks.empty())
    {
        std::vector<std::shared_ptr<const CanChunk>> filtered;
        filtered.reserve(snap.chunks.size());
        std::uint64_t trimmed_total = 0;
        std::vector<std::uint64_t> trimmed_per_net(networks_.size(), 0);
        std::uint64_t filtered_bytes = 0;
        for (const auto& chunk : snap.chunks)
        {
            if (cutoff->admits(chunk->header.max_at_ns))
            {
                filtered_bytes += chunk->stored_bytes();
                filtered.push_back(chunk);
                continue;
            }
            append_admitted_runs(*chunk, *cutoff, networks_.size(), filtered, filtered_bytes, trimmed_total,
                                 trimmed_per_net);
        }
        snap.chunks = std::move(filtered);
        snap.retention.retained_frames -= trimmed_total;
        snap.retention.total_frames -= trimmed_total;
        for (std::size_t i = 0; i < snap.network_summaries.size(); ++i)
        {
            snap.network_summaries[i].total_frames -= trimmed_per_net[i];
            if (snap.network_summaries[i].dropped_frames > 0)
            {
                std::optional<std::int64_t> oldest_kept;
                for (const auto& c : snap.chunks)
                {
                    if (i < c->net_counts.size() && c->net_counts[i] > 0)
                    {
                        oldest_kept = c->net_min_at_ns[i];
                        break;
                    }
                }
                snap.network_summaries[i].dropped_before_ns = oldest_kept;
            }
        }
    }

    snap.retention.chunk_count = static_cast<std::uint32_t>(snap.chunks.size());
    std::uint64_t bytes = 0;
    std::optional<std::int64_t> min_t;
    std::optional<std::int64_t> max_t;
    for (const auto& c : snap.chunks)
    {
        bytes += c->stored_bytes();
        min_t = min_t ? std::min(*min_t, c->header.min_at_ns) : c->header.min_at_ns;
        max_t = max_t ? std::max(*max_t, c->header.max_at_ns) : c->header.max_at_ns;
    }
    snap.retention.retained_bytes = bytes;
    if (!snap.chunks.empty())
    {
        snap.retention.oldest_seq = snap.chunks.front()->header.first_seq;
        snap.retention.latest_seq = snap.chunks.back()->header.last_seq();
        snap.retention.oldest_at_ns = min_t;
        snap.retention.latest_at_ns = max_t;
    }
    return snap;
}

CanSummaryResult CanRingLog::summary() const
{
    CanSummaryResult out;
    const std::lock_guard lock(mutex_);
    const CanChunk* active_ptr = (active_chunk_ && active_chunk_->header.frame_count > 0) ? active_chunk_.get() : nullptr;

    out.retention.available = true;
    out.retention.recording = !closed_;
    out.retention.closed = closed_;
    out.retention.clean_close = true;
    out.retention.max_bytes = max_bytes_;
    out.retention.chunk_target_bytes = chunk_target_bytes_;
    out.retention.retained_bytes = retained_sealed_bytes_ + (active_ptr != nullptr ? active_ptr->stored_bytes() : 0);
    out.retention.chunk_count = static_cast<std::uint32_t>(sealed_chunks_.size() + (active_ptr != nullptr ? 1u : 0u));
    out.retention.total_frames = total_frames_;
    out.retention.retained_frames = retained_frames_;
    out.retention.dropped_frames = dropped_frames_;
    out.retention.untimed_dropped = untimed_dropped_;

    if (!sealed_chunks_.empty())
    {
        out.retention.oldest_seq = sealed_chunks_.front()->header.first_seq;
        out.retention.latest_seq =
            active_ptr != nullptr ? active_ptr->header.last_seq() : sealed_chunks_.back()->header.last_seq();
    }
    else if (active_ptr != nullptr)
    {
        out.retention.oldest_seq = active_ptr->header.first_seq;
        out.retention.latest_seq = active_ptr->header.last_seq();
    }
    std::optional<std::int64_t> min_t;
    std::optional<std::int64_t> max_t;
    for (const auto& c : sealed_chunks_)
    {
        min_t = min_t ? std::min(*min_t, c->header.min_at_ns) : c->header.min_at_ns;
        max_t = max_t ? std::max(*max_t, c->header.max_at_ns) : c->header.max_at_ns;
    }
    if (active_ptr != nullptr)
    {
        min_t = min_t ? std::min(*min_t, active_ptr->header.min_at_ns) : active_ptr->header.min_at_ns;
        max_t = max_t ? std::max(*max_t, active_ptr->header.max_at_ns) : active_ptr->header.max_at_ns;
    }
    out.retention.oldest_at_ns = min_t;
    out.retention.latest_at_ns = max_t;

    out.can_networks.resize(networks_.size());
    for (std::size_t i = 0; i < networks_.size(); ++i)
    {
        CanNetworkSummary& ns = out.can_networks[i];
        ns.name = networks_[i];
        ns.total_frames = net_stats_[i].total_frames;
        ns.dropped_frames = net_stats_[i].dropped_frames;
        ns.untimed_dropped = net_stats_[i].untimed_dropped;
        ns.dropped_from_ns = net_stats_[i].dropped_from_ns;
        if (ns.dropped_frames > 0)
        {
            ns.dropped_before_ns = oldest_kept_for_net_locked(i, active_ptr);
        }
    }
    return out;
}

CanQueryResult CanRingLog::query(const CanQueryRequest& request) const
{
    Snapshot snap;
    {
        const std::lock_guard lock(mutex_);
        snap = take_snapshot_locked(std::nullopt);
    }
    // Live ring queries (gRPC / ControlServer) always enforce single-request caps.
    CanQueryRequest bounded = request;
    bounded.allow_unbounded = false;
    // All Bloom checks, decoding, and filtering run completely outside mutex_.
    return run_query_engine(
        snap.retention, networks_, snap.chunks.size(),
        [&snap](std::size_t ci) -> const CanChunkHeader& { return snap.chunks[ci]->header; },
        [&snap](std::size_t ci, std::vector<std::uint8_t>&) -> std::span<const std::uint8_t> {
            return snap.chunks[ci]->payload;
        },
        bounded);
}

CanBucketsResult CanRingLog::buckets(const CanBucketsRequest& request) const
{
    Snapshot snap;
    {
        const std::lock_guard lock(mutex_);
        snap = take_snapshot_locked(std::nullopt);
    }
    return run_buckets_engine(
        snap.retention, networks_, snap.chunks.size(),
        [&snap](std::size_t ci) -> const CanChunkHeader& { return snap.chunks[ci]->header; },
        [&snap](std::size_t ci, std::vector<std::uint8_t>&) -> std::span<const std::uint8_t> {
            return snap.chunks[ci]->payload;
        },
        request);
}

CanLatestResult CanRingLog::latest(std::size_t max_keys) const
{
    if (max_keys < 1)
    {
        throw std::invalid_argument("max_keys must be >= 1");
    }
    Snapshot snap;
    {
        const std::lock_guard lock(mutex_);
        snap = take_snapshot_locked(std::nullopt);
    }
    return run_latest_engine(
        snap.retention, networks_, snap.chunks.size(),
        [&snap](std::size_t ci) -> const CanChunkHeader& { return snap.chunks[ci]->header; },
        [&snap](std::size_t ci, std::vector<std::uint8_t>&) -> std::span<const std::uint8_t> {
            return snap.chunks[ci]->payload;
        },
        max_keys);
}

CanRingSnapshot CanRingLog::snapshot(std::optional<CanCutoff> cutoff) const
{
    const std::lock_guard lock(mutex_);
    return take_snapshot_locked(cutoff);
}

std::string atomic_replace_file(const std::filesystem::path& staging_path, const std::filesystem::path& target_path)
{
    return atomic_replace_file_impl(staging_path, target_path);
}

CanLogWriteResult CanRingLog::stage_file(const std::filesystem::path& path, std::optional<CanCutoff> cutoff) const
{
    CanLogWriteResult result;
    if (path.empty())
    {
        result.error = "CAN log path is empty";
        return result;
    }
    const std::filesystem::path fname = path.filename();
    if (fname.empty() || fname == "." || fname == "..")
    {
        result.error = "CAN log path names a directory, not a file";
        return result;
    }
    std::error_code ec;
    if (std::filesystem::is_directory(path, ec))
    {
        result.error = "CAN log path is an existing directory, not a file";
        return result;
    }

    Snapshot snap;
    {
        const std::lock_guard lock(mutex_);
        snap = take_snapshot_locked(cutoff);
    }

    if (path.has_parent_path())
    {
        ec.clear();
        std::filesystem::create_directories(path.parent_path(), ec);
        if (ec)
        {
            result.error = "cannot create CAN log parent directory (" + ec.message() + ")";
            return result;
        }
    }

    StagingCanLogWriter writer;
    if (const std::string open_err = writer.open_beside(path); !open_err.empty())
    {
        result.error = open_err;
        return result;
    }
    if (const std::string write_err =
            write_canlog_sink(writer, networks_, snap.retention, snap.network_summaries, snap.chunks);
        !write_err.empty())
    {
        writer.abort_cleanup();
        result.error = write_err;
        return result;
    }
    result.staging_path = writer.staging_path();
    writer.disarm();
    result.bytes = writer.bytes_written();
    result.sha256 = writer.finalize_sha256_hex();
    return result;
}

CanLogWriteResult CanRingLog::write_file_atomic(const std::filesystem::path& path,
                                                std::optional<CanCutoff> cutoff) const
{
    CanLogWriteResult result = stage_file(path, cutoff);
    if (!result.ok())
    {
        return result;
    }
    if (const std::string replace_err = atomic_replace_file(result.staging_path, path); !replace_err.empty())
    {
        std::error_code ignored;
        std::filesystem::remove(result.staging_path, ignored);
        result.staging_path.clear();
        result.bytes = 0;
        result.sha256.clear();
        result.error = replace_err;
        return result;
    }
    result.staging_path.clear();
    return result;
}

std::string CanRingLog::write_file(const std::filesystem::path& path, std::optional<CanCutoff> cutoff) const
{
    return write_file_atomic(path, cutoff).error;
}

// ---- OS file-handle & identity helpers ---------------------------------------------------------

namespace {

struct OpenOsResult
{
    std::intptr_t handle = -1;
    bool not_found = false;
};

OpenOsResult open_os_readonly(const std::filesystem::path& path) noexcept
{
    if (path.empty())
    {
        return {};
    }
#ifdef _WIN32
    const HANDLE h = ::CreateFileW(path.c_str(), GENERIC_READ,
                                   FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                                   FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE || h == nullptr)
    {
        const DWORD err = ::GetLastError();
        return {-1, err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND};
    }
    if (::GetFileType(h) != FILE_TYPE_DISK)
    {
        ::CloseHandle(h);
        return {};
    }
    return {reinterpret_cast<std::intptr_t>(h), false};
#else
    int fd = -1;
    do
    {
        fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);
    } while (fd < 0 && errno == EINTR);
    if (fd < 0)
    {
        return {-1, errno == ENOENT};
    }
    struct stat st{};
    if (::fstat(fd, &st) != 0 || !S_ISREG(st.st_mode))
    {
        ::close(fd);
        return {};
    }
    const int flags = ::fcntl(fd, F_GETFL);
    if (flags >= 0 && (flags & O_NONBLOCK) != 0)
    {
        static_cast<void>(::fcntl(fd, F_SETFL, flags & ~O_NONBLOCK));
    }
    return {static_cast<std::intptr_t>(fd), false};
#endif
}

std::intptr_t dup_os_readonly(std::intptr_t raw) noexcept
{
    if (raw == -1)
    {
        return -1;
    }
#ifdef _WIN32
    const HANDLE src = reinterpret_cast<HANDLE>(raw);
    if (src == INVALID_HANDLE_VALUE || src == nullptr)
    {
        return -1;
    }
    if (::GetFileType(src) != FILE_TYPE_DISK)
    {
        return -1;
    }
    // ReOpenFile creates an independent kernel FILE_OBJECT with its own CurrentByteOffset (even if
    // the file has already been renamed or unlinked under FILE_SHARE_DELETE), so synchronous
    // ReadFile(&ov) on this reader handle never mutates the caller's file pointer.
    const HANDLE reopened =
        ::ReOpenFile(src, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, 0);
    if (reopened == INVALID_HANDLE_VALUE || reopened == nullptr)
    {
        return -1;
    }
    return reinterpret_cast<std::intptr_t>(reopened);
#else
    if (raw < 0 || raw > static_cast<std::intptr_t>(std::numeric_limits<int>::max()))
    {
        return -1;
    }
    int dup_fd = -1;
    do
    {
        dup_fd = ::fcntl(static_cast<int>(raw), F_DUPFD_CLOEXEC, 0);
    } while (dup_fd < 0 && errno == EINTR);
    if (dup_fd < 0)
    {
        return -1;
    }
    struct stat st{};
    if (::fstat(dup_fd, &st) != 0 || !S_ISREG(st.st_mode))
    {
        ::close(dup_fd);
        return -1;
    }
    return static_cast<std::intptr_t>(dup_fd);
#endif
}

void close_os_handle(std::intptr_t raw) noexcept
{
    if (raw == -1)
    {
        return;
    }
#ifdef _WIN32
    const HANDLE h = reinterpret_cast<HANDLE>(raw);
    if (h != INVALID_HANDLE_VALUE && h != nullptr)
    {
        ::CloseHandle(h);
    }
#else
    // POSIX / Linux: close() always releases the descriptor table entry even on EINTR; never retry.
    ::close(static_cast<int>(raw));
#endif
}

class ScopedNativeHandle
{
public:
    explicit ScopedNativeHandle(std::intptr_t h = -1) noexcept : handle_(h) {}
    ~ScopedNativeHandle() { close_os_handle(handle_); }

    ScopedNativeHandle(const ScopedNativeHandle&) = delete;
    ScopedNativeHandle& operator=(const ScopedNativeHandle&) = delete;

    [[nodiscard]] bool valid() const noexcept { return handle_ != -1; }
    [[nodiscard]] std::intptr_t get() const noexcept { return handle_; }
    [[nodiscard]] std::intptr_t release() noexcept { return std::exchange(handle_, -1); }

private:
    std::intptr_t handle_ = -1;
};

#ifdef _WIN32
constexpr std::int64_t filetime_ticks_to_unix_ns(std::uint64_t ticks) noexcept
{
    constexpr std::uint64_t kTicks1601To1970 = 116444736000000000ULL;
    constexpr std::uint64_t kMaxPosDeltaTicks =
        static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max()) / 100ULL;
    if (ticks >= kTicks1601To1970)
    {
        const std::uint64_t delta = ticks - kTicks1601To1970;
        return delta > kMaxPosDeltaTicks ? std::numeric_limits<std::int64_t>::max()
                                         : static_cast<std::int64_t>(delta * 100ULL);
    }
    const std::uint64_t delta = kTicks1601To1970 - ticks;
    return delta > kMaxPosDeltaTicks ? std::numeric_limits<std::int64_t>::min()
                                     : -static_cast<std::int64_t>(delta * 100ULL);
}
#endif

std::optional<CanFileIdentity> handle_file_identity(std::intptr_t raw) noexcept
{
    if (raw == -1)
    {
        return std::nullopt;
    }
#ifdef _WIN32
    const HANDLE h = reinterpret_cast<HANDLE>(raw);
    if (h == INVALID_HANDLE_VALUE || h == nullptr)
    {
        return std::nullopt;
    }
    BY_HANDLE_FILE_INFORMATION info{};
    if (!::GetFileInformationByHandle(h, &info))
    {
        return std::nullopt;
    }
    if ((info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE)) != 0)
    {
        return std::nullopt;
    }
    const std::uint64_t ticks = (static_cast<std::uint64_t>(info.ftLastWriteTime.dwHighDateTime) << 32) |
                                static_cast<std::uint64_t>(info.ftLastWriteTime.dwLowDateTime);
    // Match Python os.stat()'s 64-bit VolumeSerialNumber (FileIdInfo) on Windows 8+, falling back
    // to 32-bit dwVolumeSerialNumber on filesystems where FileIdInfo is unavailable.
    std::uint64_t dev = static_cast<std::uint64_t>(info.dwVolumeSerialNumber);
    FILE_ID_INFO id_info{};
    if (::GetFileInformationByHandleEx(h, FileIdInfo, &id_info, static_cast<DWORD>(sizeof(id_info))) != 0)
    {
        dev = static_cast<std::uint64_t>(id_info.VolumeSerialNumber);
    }
    CanFileIdentity out{};
    out.dev = dev;
    out.ino = (static_cast<std::uint64_t>(info.nFileIndexHigh) << 32) |
              static_cast<std::uint64_t>(info.nFileIndexLow);
    out.size = (static_cast<std::uint64_t>(info.nFileSizeHigh) << 32) |
               static_cast<std::uint64_t>(info.nFileSizeLow);
    out.mtime_ns = filetime_ticks_to_unix_ns(ticks);
    return out;
#else
    struct stat st{};
    if (::fstat(static_cast<int>(raw), &st) != 0)
    {
        return std::nullopt;
    }
    if (!S_ISREG(st.st_mode) || st.st_size < 0)
    {
        return std::nullopt;
    }
#if defined(__APPLE__)
    const std::int64_t mtime_ns = static_cast<std::int64_t>(st.st_mtimespec.tv_sec) * 1'000'000'000LL +
                                  static_cast<std::int64_t>(st.st_mtimespec.tv_nsec);
#else
    const std::int64_t mtime_ns = static_cast<std::int64_t>(st.st_mtim.tv_sec) * 1'000'000'000LL +
                                  static_cast<std::int64_t>(st.st_mtim.tv_nsec);
#endif
    CanFileIdentity out{};
    out.dev = static_cast<std::uint64_t>(st.st_dev);
    out.ino = static_cast<std::uint64_t>(st.st_ino);
    out.size = static_cast<std::uint64_t>(st.st_size);
    out.mtime_ns = mtime_ns;
    return out;
#endif
}

bool pread_exact(std::intptr_t raw, std::uint64_t offset, std::uint8_t* dst, std::size_t size) noexcept
{
    if (raw == -1)
    {
        return false;
    }
    if (size == 0)
    {
        return true;
    }
    if (offset > std::numeric_limits<std::uint64_t>::max() - size)
    {
        return false;
    }
#ifdef _WIN32
    const HANDLE h = reinterpret_cast<HANDLE>(raw);
    if (h == INVALID_HANDLE_VALUE || h == nullptr)
    {
        return false;
    }
    std::size_t total = 0;
    while (total < size)
    {
        const std::uint64_t cur = offset + total;
        OVERLAPPED ov{};
        ov.Offset = static_cast<DWORD>(cur & 0xFFFFFFFFULL);
        ov.OffsetHigh = static_cast<DWORD>(cur >> 32);
        const DWORD want = static_cast<DWORD>(std::min<std::size_t>(size - total, std::size_t{1u} << 30));
        DWORD got = 0;
        if (!::ReadFile(h, dst + total, want, &got, &ov) || got == 0)
        {
            return false;
        }
        total += got;
    }
    return true;
#else
    constexpr std::uint64_t kMaxOff = static_cast<std::uint64_t>(std::numeric_limits<off_t>::max());
    if (offset > kMaxOff || size > kMaxOff - offset)
    {
        return false;
    }
    const int fd = static_cast<int>(raw);
    std::size_t total = 0;
    while (total < size)
    {
        const std::size_t want = std::min<std::size_t>(size - total, std::size_t{1u} << 30);
        const ssize_t got = ::pread(fd, dst + total, want, static_cast<off_t>(offset + total));
        if (got < 0)
        {
            if (errno == EINTR)
            {
                continue;
            }
            return false;
        }
        if (got == 0)
        {
            return false;
        }
        total += static_cast<std::size_t>(got);
    }
    return true;
#endif
}

} // namespace

std::optional<CanFileIdentity> current_path_identity(const std::filesystem::path& path) noexcept
{
    if (path.empty())
    {
        return std::nullopt;
    }
#ifdef _WIN32
    const HANDLE h = ::CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES,
                                   FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                                   FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE || h == nullptr)
    {
        return std::nullopt;
    }
    if (::GetFileType(h) != FILE_TYPE_DISK)
    {
        ::CloseHandle(h);
        return std::nullopt;
    }
    const std::optional<CanFileIdentity> id = handle_file_identity(reinterpret_cast<std::intptr_t>(h));
    ::CloseHandle(h);
    return id;
#else
    struct stat st{};
    if (::stat(path.c_str(), &st) != 0)
    {
        return std::nullopt;
    }
    if (!S_ISREG(st.st_mode) || st.st_size < 0)
    {
        return std::nullopt;
    }
#if defined(__APPLE__)
    const std::int64_t mtime_ns = static_cast<std::int64_t>(st.st_mtimespec.tv_sec) * 1'000'000'000LL +
                                  static_cast<std::int64_t>(st.st_mtimespec.tv_nsec);
#else
    const std::int64_t mtime_ns = static_cast<std::int64_t>(st.st_mtim.tv_sec) * 1'000'000'000LL +
                                  static_cast<std::int64_t>(st.st_mtim.tv_nsec);
#endif
    CanFileIdentity out{};
    out.dev = static_cast<std::uint64_t>(st.st_dev);
    out.ino = static_cast<std::uint64_t>(st.st_ino);
    out.size = static_cast<std::uint64_t>(st.st_size);
    out.mtime_ns = mtime_ns;
    return out;
#endif
}

// ---- CanLogFileReader --------------------------------------------------------------------------

CanLogFileReader::~CanLogFileReader()
{
    close();
}

CanLogFileReader::CanLogFileReader(CanLogFileReader&& other) noexcept :
  native_handle_(std::exchange(other.native_handle_, -1)),
  open_(std::exchange(other.open_, false)),
  path_(std::move(other.path_)),
  abs_path_(std::move(other.abs_path_)),
  open_identity_(std::exchange(other.open_identity_, std::nullopt)),
  networks_(std::move(other.networks_)),
  retention_(std::exchange(other.retention_, CanRetention{.available = false})),
  network_summaries_(std::move(other.network_summaries_)),
  chunk_index_(std::move(other.chunk_index_))
{
    other.path_.clear();
    other.abs_path_.clear();
    other.networks_.clear();
    other.network_summaries_.clear();
    other.chunk_index_.clear();
}

CanLogFileReader& CanLogFileReader::operator=(CanLogFileReader&& other) noexcept
{
    if (this != &other)
    {
        close();
        native_handle_ = std::exchange(other.native_handle_, -1);
        open_ = std::exchange(other.open_, false);
        path_ = std::move(other.path_);
        abs_path_ = std::move(other.abs_path_);
        open_identity_ = std::exchange(other.open_identity_, std::nullopt);
        networks_ = std::move(other.networks_);
        retention_ = std::exchange(other.retention_, CanRetention{.available = false});
        network_summaries_ = std::move(other.network_summaries_);
        chunk_index_ = std::move(other.chunk_index_);
        other.path_.clear();
        other.abs_path_.clear();
        other.networks_.clear();
        other.network_summaries_.clear();
        other.chunk_index_.clear();
    }
    return *this;
}

void CanLogFileReader::close() noexcept
{
    close_os_handle(std::exchange(native_handle_, -1));
    open_ = false;
    path_.clear();
    abs_path_.clear();
    open_identity_.reset();
    networks_.clear();
    retention_ = CanRetention{.available = false};
    network_summaries_.clear();
    chunk_index_.clear();
}

std::optional<CanFileIdentity> CanLogFileReader::live_handle_identity() const noexcept
{
    return open_ ? handle_file_identity(native_handle_) : std::nullopt;
}

std::optional<CanFileIdentity> CanLogFileReader::current_path_identity() const noexcept
{
    return (open_ && !abs_path_.empty()) ? vehicle_sil::can_log::current_path_identity(abs_path_) : std::nullopt;
}

bool CanLogFileReader::has_changed_on_disk() const noexcept
{
    if (!open_ || !open_identity_)
    {
        return true;
    }
    const std::optional<CanFileIdentity> live_id = handle_file_identity(native_handle_);
    if (!live_id || *live_id != *open_identity_)
    {
        return true;
    }
    if (abs_path_.empty())
    {
        return false;
    }
    const std::optional<CanFileIdentity> disk_id = vehicle_sil::can_log::current_path_identity(abs_path_);
    return !disk_id || *disk_id != *open_identity_;
}

std::optional<std::uint64_t> CanLogFileReader::file_size() const noexcept
{
    if (!open_)
    {
        return std::nullopt;
    }
    const std::optional<CanFileIdentity> live_id = handle_file_identity(native_handle_);
    if (!live_id)
    {
        return std::nullopt;
    }
    return live_id->size;
}

std::string CanLogFileReader::file_sha256() const
{
    if (!open_)
    {
        throw std::runtime_error("CAN log reader is closed");
    }
    const std::optional<CanFileIdentity> id_before = handle_file_identity(native_handle_);
    if (!id_before)
    {
        throw std::runtime_error("failed to query pinned CAN log handle identity");
    }
    detail::Sha256 hasher;
    std::array<std::uint8_t, 65536> buf{};
    std::uint64_t offset = 0;
    const std::uint64_t total_size = id_before->size;
    while (offset < total_size)
    {
        const std::size_t want =
            static_cast<std::size_t>(std::min<std::uint64_t>(total_size - offset, buf.size()));
        if (!pread_exact(native_handle_, offset, buf.data(), want))
        {
            throw std::runtime_error("failed reading pinned CAN log handle while computing SHA-256");
        }
        hasher.update(std::span<const std::uint8_t>(buf.data(), want));
        offset += want;
    }
    const std::optional<CanFileIdentity> id_after = handle_file_identity(native_handle_);
    if (!id_after || *id_after != *id_before)
    {
        throw std::runtime_error("pinned CAN log handle changed concurrently while computing SHA-256");
    }
    return hasher.finalize_hex();
}

std::string CanLogFileReader::open(const std::filesystem::path& path)
{
    // Copy `path` before `close()` clears `this->path_` so `reader.open(reader.path())` is safe.
    const std::filesystem::path target_path = path;
    close();

    const OpenOsResult opened = open_os_readonly(target_path);
    ScopedNativeHandle handle(opened.handle);
    if (!handle.valid())
    {
        return opened.not_found ? "CAN log file not found" : "cannot open CAN log file";
    }
    return open_from_native_handle(handle.release(), target_path);
}

std::string CanLogFileReader::open_handle(std::intptr_t os_handle, const std::filesystem::path& path)
{
    const std::filesystem::path target_path = path;
    // Duplicate `os_handle` BEFORE `close()` in case caller passes this reader's own handle.
    ScopedNativeHandle handle(dup_os_readonly(os_handle));
    close();
    if (!handle.valid())
    {
        return "cannot duplicate CAN log file handle";
    }
    return open_from_native_handle(handle.release(), target_path);
}

std::string CanLogFileReader::open_from_native_handle(std::intptr_t owned_handle,
                                                      const std::filesystem::path& target_path)
{
    ScopedNativeHandle handle(owned_handle);
    if (!handle.valid())
    {
        return "cannot open CAN log file";
    }
    const std::optional<CanFileIdentity> id_before = handle_file_identity(handle.get());
    if (!id_before)
    {
        return "cannot open CAN log file";
    }
    const std::uint64_t file_size = id_before->size;
    if (file_size < kCanLogFileHeaderBytes)
    {
        return "CAN log file is smaller than the 64-byte header";
    }

    std::array<std::uint8_t, kCanLogFileHeaderBytes> hdr{};
    if (!pread_exact(handle.get(), 0, hdr.data(), hdr.size()))
    {
        return "failed to read CAN log header";
    }
    if (std::memcmp(hdr.data(), kCanLogFileMagic.data(), 8) != 0)
    {
        return "invalid CAN log magic";
    }
    const std::uint16_t format_version = get_u16_le(hdr.data() + 8);
    if (format_version != kCanLogFormatVersion)
    {
        return "unsupported CAN log format version " + std::to_string(format_version);
    }
    const std::uint16_t header_size = get_u16_le(hdr.data() + 10);
    const std::uint32_t file_flags = get_u32_le(hdr.data() + 12);
    if (header_size < kCanLogFileHeaderBytes || (file_flags & kCanLogFileFlagLittleEndian) == 0)
    {
        return "unsupported CAN log header flags or size";
    }
    const std::uint64_t max_bytes = get_u64_le(hdr.data() + 16);
    const std::uint32_t chunk_target_bytes = get_u32_le(hdr.data() + 24);
    const std::uint32_t network_count = get_u32_le(hdr.data() + 28);
    const std::uint64_t net_table_offset = get_u64_le(hdr.data() + 32);
    const std::uint64_t chunks_offset = get_u64_le(hdr.data() + 40);
    if (net_table_offset < header_size || chunks_offset < net_table_offset || chunks_offset > file_size)
    {
        return "invalid CAN log table offsets";
    }

    // Read Network Table.
    const std::uint64_t net_table_bytes_u64 = chunks_offset - net_table_offset;
    if (network_count > net_table_bytes_u64 / 2u)
    {
        return "invalid CAN log network count";
    }
    const std::size_t net_table_bytes = static_cast<std::size_t>(net_table_bytes_u64);
    std::vector<std::uint8_t> net_buf(net_table_bytes);
    if (net_table_bytes > 0 && !pread_exact(handle.get(), net_table_offset, net_buf.data(), net_table_bytes))
    {
        return "failed to read CAN log network table";
    }
    std::vector<std::string> networks;
    networks.reserve(network_count);
    std::size_t pos = 0;
    for (std::uint32_t i = 0; i < network_count; ++i)
    {
        if (pos + 2 > net_buf.size())
        {
            return "truncated CAN log network table";
        }
        const std::uint16_t name_len = get_u16_le(net_buf.data() + pos);
        pos += 2;
        if (pos + name_len > net_buf.size())
        {
            return "truncated CAN log network name";
        }
        networks.emplace_back(reinterpret_cast<const char*>(net_buf.data() + pos), name_len);
        pos += name_len;
    }

    CanRetention retention{};
    retention.available = true;
    retention.recording = false;
    retention.closed = true;
    retention.max_bytes = max_bytes;
    retention.chunk_target_bytes = chunk_target_bytes;

    std::vector<CanChunkHeader> chunk_index;
    std::vector<CanNetworkSummary> network_summaries;

    // Try fast EOF footer + chunk index path first.
    bool footer_ok = false;
    if (file_size >= chunks_offset + kCanLogFileFooterBytes)
    {
        std::array<std::uint8_t, kCanLogFileFooterBytes> footer{};
        if (pread_exact(handle.get(), file_size - kCanLogFileFooterBytes, footer.data(), footer.size()) &&
            std::memcmp(footer.data() + 56, kCanLogFooterMagic.data(), 8) == 0)
        {
            const std::uint64_t index_offset = get_u64_le(footer.data() + 0);
            const std::uint64_t drop_table_offset = get_u64_le(footer.data() + 8);
            const std::uint32_t chunk_count = get_u32_le(footer.data() + 16);
            const std::uint32_t footer_flags = get_u32_le(footer.data() + 20);
            const std::uint64_t total_frames = get_u64_le(footer.data() + 24);
            const std::uint64_t retained_frames = get_u64_le(footer.data() + 32);
            const std::uint64_t oldest_seq = get_u64_le(footer.data() + 40);
            const std::uint64_t latest_seq = get_u64_le(footer.data() + 48);

            const std::uint64_t footer_offset = file_size - kCanLogFileFooterBytes;
            const std::uint64_t index_bytes = static_cast<std::uint64_t>(chunk_count) * kCanLogChunkHeaderBytes;
            const std::uint64_t drop_bytes = static_cast<std::uint64_t>(network_count) * kCanLogDropEntryBytes;
            if (index_offset >= chunks_offset && index_offset <= footer_offset &&
                drop_table_offset >= index_offset && drop_table_offset <= footer_offset &&
                index_bytes <= drop_table_offset - index_offset &&
                drop_bytes <= footer_offset - drop_table_offset)
            {
                chunk_index.resize(chunk_count);
                if (index_bytes > 0)
                {
                    std::vector<std::uint8_t> idx_buf(static_cast<std::size_t>(index_bytes));
                    if (!pread_exact(handle.get(), index_offset, idx_buf.data(), idx_buf.size()))
                    {
                        return "failed to read CAN log chunk index";
                    }
                    std::uint64_t prev_last_seq = 0;
                    for (std::uint32_t i = 0; i < chunk_count; ++i)
                    {
                        CanChunkHeader& ch = chunk_index[i];
                        if (!decode_chunk_header(idx_buf.data() + static_cast<std::size_t>(i) * kCanLogChunkHeaderBytes,
                                                 ch))
                        {
                            return "corrupt CAN log chunk index entry";
                        }
                        if (ch.codec != kCanLogCodecNone)
                        {
                            return "unsupported CAN log chunk codec";
                        }
                        if (ch.payload_size != ch.uncompressed_size)
                        {
                            return "invalid CAN log chunk uncompressed size";
                        }
                        if (ch.frame_count == 0 || ch.frame_count > ch.payload_size / kRecordHeaderBytes)
                        {
                            return "invalid CAN log chunk frame count";
                        }
                        if (ch.first_seq == 0 || ch.first_seq <= prev_last_seq ||
                            static_cast<std::uint64_t>(ch.frame_count - 1) >
                                std::numeric_limits<std::uint64_t>::max() - ch.first_seq)
                        {
                            return "invalid CAN log chunk sequence range";
                        }
                        if (ch.file_offset < chunks_offset || ch.file_offset > index_offset ||
                            index_offset - ch.file_offset < kCanLogChunkHeaderBytes ||
                            index_offset - ch.file_offset - kCanLogChunkHeaderBytes < ch.payload_size)
                        {
                            return "invalid CAN log chunk file offset or payload size";
                        }
                        if (ch.min_at_ns > ch.max_at_ns)
                        {
                            return "invalid CAN log chunk time range";
                        }
                        prev_last_seq = ch.last_seq();
                    }
                }
                network_summaries.resize(network_count);
                std::uint64_t untimed_sum = 0;
                if (drop_bytes > 0)
                {
                    std::vector<std::uint8_t> drop_buf(static_cast<std::size_t>(drop_bytes));
                    if (!pread_exact(handle.get(), drop_table_offset, drop_buf.data(), drop_buf.size()))
                    {
                        return "failed to read CAN log drop table";
                    }
                    for (std::uint32_t i = 0; i < network_count; ++i)
                    {
                        const std::uint8_t* p = drop_buf.data() + static_cast<std::size_t>(i) * kCanLogDropEntryBytes;
                        CanNetworkSummary& ns = network_summaries[i];
                        ns.name = networks[i];
                        ns.total_frames = get_u64_le(p + 0);
                        ns.dropped_frames = get_u64_le(p + 8);
                        ns.untimed_dropped = get_u64_le(p + 16);
                        const std::int64_t df = get_i64_le(p + 24);
                        const std::int64_t db = get_i64_le(p + 32);
                        if (df >= 0)
                        {
                            ns.dropped_from_ns = df;
                        }
                        if (db >= 0)
                        {
                            ns.dropped_before_ns = db;
                        }
                        untimed_sum += ns.untimed_dropped;
                    }
                }
                retention.clean_close = (footer_flags & kCanLogFooterFlagCleanClose) != 0;
                retention.chunk_count = chunk_count;
                retention.total_frames = total_frames;
                retention.retained_frames = retained_frames;
                retention.dropped_frames = total_frames >= retained_frames ? (total_frames - retained_frames) : 0;
                retention.untimed_dropped = untimed_sum;
                retention.oldest_seq = oldest_seq;
                retention.latest_seq = latest_seq;
                footer_ok = true;
            }
        }
    }

    // Fallback: truncated/unclean-close forward chunk recovery.
    if (!footer_ok)
    {
        retention.clean_close = false;
        network_summaries.resize(network_count);
        for (std::uint32_t i = 0; i < network_count; ++i)
        {
            network_summaries[i].name = networks[i];
        }
        std::uint64_t cursor = chunks_offset;
        std::array<std::uint8_t, kCanLogChunkHeaderBytes> ch_buf{};
        std::vector<std::uint8_t> payload_buf;
        std::uint64_t retained = 0;
        std::uint64_t prev_last_seq = 0;
        while (cursor <= file_size && file_size - cursor >= kCanLogChunkHeaderBytes)
        {
            if (!pread_exact(handle.get(), cursor, ch_buf.data(), ch_buf.size()))
            {
                break;
            }
            CanChunkHeader ch{};
            if (!decode_chunk_header(ch_buf.data(), ch) || ch.codec != kCanLogCodecNone ||
                ch.payload_size != ch.uncompressed_size || ch.frame_count == 0 ||
                ch.frame_count > ch.payload_size / kRecordHeaderBytes || ch.first_seq == 0 ||
                ch.first_seq <= prev_last_seq ||
                static_cast<std::uint64_t>(ch.frame_count - 1) >
                    std::numeric_limits<std::uint64_t>::max() - ch.first_seq ||
                ch.min_at_ns > ch.max_at_ns)
            {
                break;
            }
            if (file_size - cursor - kCanLogChunkHeaderBytes < ch.payload_size)
            {
                break;
            }
            payload_buf.resize(ch.payload_size);
            if (ch.payload_size > 0)
            {
                if (!pread_exact(handle.get(), cursor + kCanLogChunkHeaderBytes, payload_buf.data(), ch.payload_size))
                {
                    break;
                }
                if (can_log_crc32(payload_buf) != ch.payload_crc32)
                {
                    break;
                }
            }
            // Validate record framing and tally per-network frame counts (matching Python recovery).
            std::size_t rec_off = 0;
            bool valid_payload = true;
            std::vector<std::uint64_t> chunk_net_counts(network_count, 0);
            for (std::uint32_t fi = 0; fi < ch.frame_count; ++fi)
            {
                if (rec_off + kRecordHeaderBytes > payload_buf.size())
                {
                    valid_payload = false;
                    break;
                }
                const std::uint8_t* rp = payload_buf.data() + rec_off;
                const std::uint16_t net_idx = get_u16_le(rp + 12);
                const std::uint8_t data_len = rp[15];
                rec_off += kRecordHeaderBytes + data_len;
                if (rec_off > payload_buf.size() || data_len > 64u)
                {
                    valid_payload = false;
                    break;
                }
                if (net_idx < chunk_net_counts.size())
                {
                    ++chunk_net_counts[net_idx];
                }
            }
            if (!valid_payload || rec_off != payload_buf.size())
            {
                break;
            }
            for (std::size_t i = 0; i < chunk_net_counts.size(); ++i)
            {
                network_summaries[i].total_frames += chunk_net_counts[i];
            }
            ch.file_offset = cursor;
            prev_last_seq = ch.last_seq();
            chunk_index.push_back(ch);
            retained += ch.frame_count;
            cursor = align8(cursor + kCanLogChunkHeaderBytes + ch.payload_size);
        }
        retention.chunk_count = static_cast<std::uint32_t>(chunk_index.size());
        retention.retained_frames = retained;
        retention.untimed_dropped = 0;
        if (!chunk_index.empty())
        {
            retention.oldest_seq = chunk_index.front().first_seq;
            retention.latest_seq = chunk_index.back().last_seq();
            retention.dropped_frames = retention.oldest_seq > 1 ? (retention.oldest_seq - 1) : 0;
            retention.total_frames = retained + retention.dropped_frames;
        }
        else
        {
            retention.dropped_frames = 0;
            retention.total_frames = 0;
        }
    }

    std::uint64_t retained_bytes = 0;
    std::optional<std::int64_t> min_t;
    std::optional<std::int64_t> max_t;
    for (const CanChunkHeader& ch : chunk_index)
    {
        retained_bytes += kCanLogChunkHeaderBytes + ch.payload_size;
        min_t = min_t ? std::min(*min_t, ch.min_at_ns) : ch.min_at_ns;
        max_t = max_t ? std::max(*max_t, ch.max_at_ns) : ch.max_at_ns;
    }
    retention.retained_bytes = retained_bytes;
    retention.oldest_at_ns = min_t;
    retention.latest_at_ns = max_t;

    std::filesystem::path anchored;
    if (!target_path.empty())
    {
        std::error_code ec;
        anchored = target_path.is_relative() ? std::filesystem::absolute(target_path, ec) : target_path;
        if (ec || anchored.empty())
        {
            anchored = target_path;
        }
    }

    native_handle_ = handle.release();
    path_ = target_path;
    abs_path_ = std::move(anchored);
    open_identity_ = *id_before;
    networks_ = std::move(networks);
    retention_ = retention;
    network_summaries_ = std::move(network_summaries);
    chunk_index_ = std::move(chunk_index);
    open_ = true;
    return {};
}

CanSummaryResult CanLogFileReader::summary() const
{
    CanSummaryResult out;
    if (!open_)
    {
        out.retention.available = false;
        return out;
    }
    out.retention = retention_;
    out.can_networks = network_summaries_;
    return out;
}

std::span<const std::uint8_t> CanLogFileReader::read_chunk_payload(std::size_t chunk_index,
                                                                   std::vector<std::uint8_t>& scratch) const
{
    if (!open_)
    {
        throw std::runtime_error("CAN log reader is not open");
    }
    if (chunk_index >= chunk_index_.size())
    {
        throw std::out_of_range("CAN log chunk index out of range");
    }
    const CanChunkHeader& hdr = chunk_index_[chunk_index];
    scratch.resize(hdr.payload_size);
    if (hdr.payload_size == 0)
    {
        return {};
    }
    if (hdr.file_offset > std::numeric_limits<std::uint64_t>::max() - kCanLogChunkHeaderBytes ||
        !pread_exact(native_handle_, hdr.file_offset + kCanLogChunkHeaderBytes, scratch.data(), hdr.payload_size))
    {
        throw std::runtime_error("failed to read CAN log chunk payload at offset " + std::to_string(hdr.file_offset));
    }
    if (can_log_crc32(scratch) != hdr.payload_crc32)
    {
        throw std::runtime_error("corrupt CAN log chunk payload (CRC-32 mismatch) at offset " +
                                 std::to_string(hdr.file_offset));
    }
    return scratch;
}

namespace {

std::span<const std::uint8_t> read_chunk_payload_raw(std::intptr_t handle, const CanChunkHeader& hdr,
                                                     std::vector<std::uint8_t>& scratch)
{
    scratch.resize(hdr.payload_size);
    if (hdr.payload_size == 0)
    {
        return {};
    }
    if (hdr.file_offset > std::numeric_limits<std::uint64_t>::max() - kCanLogChunkHeaderBytes ||
        !pread_exact(handle, hdr.file_offset + kCanLogChunkHeaderBytes, scratch.data(), hdr.payload_size))
    {
        throw std::runtime_error("failed to read CAN log chunk payload at offset " + std::to_string(hdr.file_offset));
    }
    if (can_log_crc32(scratch) != hdr.payload_crc32)
    {
        throw std::runtime_error("corrupt CAN log chunk payload (CRC-32 mismatch) at offset " +
                                 std::to_string(hdr.file_offset));
    }
    return scratch;
}

bool has_evicted_in_range(const CanRetention& ret, const std::vector<CanNetworkSummary>& nets,
                          std::optional<std::int64_t> from_ns, std::optional<std::int64_t> to_ns) noexcept
{
    if (ret.dropped_frames == 0)
    {
        return false;
    }
    if (!ret.clean_close || ret.retained_frames == 0 || !from_ns.has_value())
    {
        return true;
    }
    if (ret.oldest_at_ns && *from_ns < *ret.oldest_at_ns)
    {
        return true;
    }
    for (const CanNetworkSummary& ns : nets)
    {
        if (ns.dropped_frames == 0)
        {
            continue;
        }
        const bool starts_before_to = !to_ns || !ns.dropped_from_ns || *ns.dropped_from_ns <= *to_ns;
        const bool ends_after_from = !ns.dropped_before_ns || *ns.dropped_before_ns >= *from_ns;
        if (starts_before_to && ends_after_from)
        {
            return true;
        }
    }
    return false;
}

struct DiffKey
{
    std::int64_t at_ns = 0;
    std::uint32_t id = 0;
    std::uint16_t net_idx = 0;
    std::uint8_t flags = 0;
    std::uint8_t dlc = 0;
    std::uint8_t data_len = 0;
    std::array<std::uint8_t, 64> data{};

    bool operator==(const DiffKey& o) const noexcept
    {
        return at_ns == o.at_ns && id == o.id && net_idx == o.net_idx && flags == o.flags && dlc == o.dlc &&
               data_len == o.data_len &&
               (data_len == 0 || std::memcmp(data.data(), o.data.data(), data_len) == 0);
    }
};

struct DiffKeyHash
{
    std::size_t operator()(const DiffKey& k) const noexcept
    {
        std::uint64_t h = can_log_splitmix64(static_cast<std::uint64_t>(k.at_ns));
        h ^= can_log_splitmix64((static_cast<std::uint64_t>(k.net_idx) << 40) |
                                (static_cast<std::uint64_t>(k.flags) << 36) |
                                (static_cast<std::uint64_t>(k.dlc) << 32) | static_cast<std::uint64_t>(k.id));
        h ^= can_log_splitmix64(k.data_len);
        std::size_t i = 0;
        while (i + 8u <= k.data_len)
        {
            h ^= can_log_splitmix64(get_u64_le(k.data.data() + i) + static_cast<std::uint64_t>(i));
            i += 8u;
        }
        if (i < k.data_len)
        {
            std::uint64_t tail = 0;
            for (std::size_t j = 0; i + j < k.data_len; ++j)
            {
                tail |= static_cast<std::uint64_t>(k.data[i + j]) << (8u * j);
            }
            h ^= can_log_splitmix64(tail + static_cast<std::uint64_t>(i));
        }
        return static_cast<std::size_t>(h);
    }
};

bool diff_key_less(const DiffKey& a, const DiffKey& b, const std::vector<std::string>& unified_nets) noexcept
{
    if (a.at_ns != b.at_ns)
    {
        return a.at_ns < b.at_ns;
    }
    const std::string_view na = a.net_idx < unified_nets.size() ? std::string_view(unified_nets[a.net_idx]) : std::string_view{};
    const std::string_view nb = b.net_idx < unified_nets.size() ? std::string_view(unified_nets[b.net_idx]) : std::string_view{};
    if (na != nb)
    {
        return na < nb;
    }
    if (a.id != b.id)
    {
        return a.id < b.id;
    }
    const std::size_t min_len = std::min<std::size_t>(a.data_len, b.data_len);
    const int cmp = min_len == 0 ? 0 : std::memcmp(a.data.data(), b.data.data(), min_len);
    if (cmp != 0)
    {
        return cmp < 0;
    }
    if (a.data_len != b.data_len)
    {
        return a.data_len < b.data_len;
    }
    if (a.flags != b.flags)
    {
        return a.flags < b.flags;
    }
    return a.dlc < b.dlc;
}

CanDiffFrame make_diff_frame(const DiffKey& k, const std::vector<std::string>& unified_nets)
{
    CanDiffFrame fr{};
    fr.at_ns = k.at_ns;
    fr.network = k.net_idx < unified_nets.size() ? unified_nets[k.net_idx] : std::string{};
    fr.id = k.id;
    fr.flags = k.flags;
    fr.dlc = k.dlc;
    fr.data_len = k.data_len;
    if (k.data_len > 0)
    {
        std::memcpy(fr.data.data(), k.data.data(), k.data_len);
    }
    return fr;
}

} // namespace

CanQueryResult CanLogFileReader::query(const CanQueryRequest& request) const
{
    if (!open_)
    {
        CanQueryResult empty;
        empty.retention.available = false;
        return empty;
    }
    const std::intptr_t handle = native_handle_;
    return run_query_engine(
        retention_, networks_, chunk_index_.size(),
        [this](std::size_t ci) -> const CanChunkHeader& { return chunk_index_[ci]; },
        [this, handle](std::size_t ci, std::vector<std::uint8_t>& scratch) -> std::span<const std::uint8_t> {
            return read_chunk_payload_raw(handle, chunk_index_[ci], scratch);
        },
        request);
}

CanBucketsResult CanLogFileReader::buckets(const CanBucketsRequest& request) const
{
    if (!open_)
    {
        CanBucketsResult empty;
        empty.retention.available = false;
        return empty;
    }
    const std::intptr_t handle = native_handle_;
    return run_buckets_engine(
        retention_, networks_, chunk_index_.size(),
        [this](std::size_t ci) -> const CanChunkHeader& { return chunk_index_[ci]; },
        [this, handle](std::size_t ci, std::vector<std::uint8_t>& scratch) -> std::span<const std::uint8_t> {
            return read_chunk_payload_raw(handle, chunk_index_[ci], scratch);
        },
        request);
}

CanLatestResult CanLogFileReader::latest(std::size_t max_keys) const
{
    if (max_keys < 1)
    {
        throw std::invalid_argument("max_keys must be >= 1");
    }
    if (!open_)
    {
        CanLatestResult empty;
        empty.retention.available = false;
        return empty;
    }
    const std::intptr_t handle = native_handle_;
    return run_latest_engine(
        retention_, networks_, chunk_index_.size(),
        [this](std::size_t ci) -> const CanChunkHeader& { return chunk_index_[ci]; },
        [this, handle](std::size_t ci, std::vector<std::uint8_t>& scratch) -> std::span<const std::uint8_t> {
            return read_chunk_payload_raw(handle, chunk_index_[ci], scratch);
        },
        max_keys);
}

CanStatsResult CanLogFileReader::stats() const
{
    CanStatsResult out;
    if (!open_)
    {
        out.retention.available = false;
        out.complete = false;
        return out;
    }
    out.retention = retention_;
    out.can_networks = network_summaries_;
    out.complete = (retention_.dropped_frames == 0 && retention_.clean_close);

    if (chunk_index_.empty())
    {
        return out;
    }

    struct IdAccum
    {
        std::uint64_t count = 0;
        std::int64_t first_at_ns = 0;
        std::int64_t last_at_ns = 0;
    };

    std::vector<std::uint64_t> per_net(networks_.size(), 0);
    std::unordered_map<std::uint64_t, IdAccum> id_map;
    id_map.reserve(256);

    const std::intptr_t handle = native_handle_;
    std::vector<std::uint8_t> scratch;

    for (std::size_t ci = 0; ci < chunk_index_.size(); ++ci)
    {
        const CanChunkHeader& hdr = chunk_index_[ci];
        const std::span<const std::uint8_t> payload = read_chunk_payload_raw(handle, hdr, scratch);
        ++out.scanned_chunks;

        std::size_t off = 0;
        for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
        {
            if (off + kRecordHeaderBytes > payload.size())
            {
                throw std::runtime_error("corrupt CAN log frame header in chunk at offset " +
                                         std::to_string(hdr.file_offset));
            }
            const std::uint8_t* p = payload.data() + off;
            const std::int64_t at_ns = get_i64_le(p + 0);
            const std::uint32_t cid = get_u32_le(p + 8);
            const std::uint16_t net_idx = get_u16_le(p + 12);
            const std::uint8_t flags_dlc = p[14];
            const std::uint8_t data_len = p[15];
            if (data_len > 64u || off + kRecordHeaderBytes + data_len > payload.size())
            {
                throw std::runtime_error("corrupt CAN log frame payload in chunk at offset " +
                                         std::to_string(hdr.file_offset));
            }
            off += kRecordHeaderBytes + data_len;
            ++out.scanned_frames;

            if (net_idx < per_net.size())
            {
                ++per_net[net_idx];
            }
            const bool extended = (flags_dlc & 0x10u) != 0;
            const std::uint64_t key = (static_cast<std::uint64_t>(net_idx) << 33) |
                                      (extended ? (std::uint64_t{1} << 32) : std::uint64_t{0}) |
                                      static_cast<std::uint64_t>(cid & 0x1FFFFFFFu);
            auto [it, inserted] = id_map.try_emplace(key, IdAccum{1, at_ns, at_ns});
            if (!inserted)
            {
                ++it->second.count;
                if (at_ns < it->second.first_at_ns)
                {
                    it->second.first_at_ns = at_ns;
                }
                if (at_ns > it->second.last_at_ns)
                {
                    it->second.last_at_ns = at_ns;
                }
            }
        }
    }

    for (std::size_t i = 0; i < networks_.size(); ++i)
    {
        if (per_net[i] > 0)
        {
            out.by_network.emplace_back(networks_[i], per_net[i]);
        }
    }

    struct PgnAccum
    {
        std::uint64_t count = 0;
        std::int64_t first_at_ns = 0;
        std::int64_t last_at_ns = 0;
        std::array<std::uint64_t, 4> sa_bitmap{};
    };
    std::unordered_map<std::uint64_t, PgnAccum> pgn_map;

    out.by_id.reserve(id_map.size());
    for (const auto& [key, acc] : id_map)
    {
        const std::uint16_t net_idx = static_cast<std::uint16_t>(key >> 33);
        const bool extended = ((key >> 32) & 1ULL) != 0;
        const std::uint32_t cid = static_cast<std::uint32_t>(key & 0x1FFFFFFFULL);
        const std::string& net_name = net_idx < networks_.size() ? networks_[net_idx] : std::string{};

        out.by_id.push_back(CanIdStats{net_name, cid, extended, acc.count, acc.first_at_ns, acc.last_at_ns});

        // Decode J1939 PGN/SA once per unique extended ID rather than once per frame.
        if (extended)
        {
            const std::uint32_t pgn = can_j1939_pgn(cid);
            const std::uint8_t sa = static_cast<std::uint8_t>(cid & 0xFFu);
            const std::uint64_t pgn_key =
                (static_cast<std::uint64_t>(net_idx) << 32) | static_cast<std::uint64_t>(pgn);
            auto [pit, pinserted] = pgn_map.try_emplace(pgn_key, PgnAccum{acc.count, acc.first_at_ns, acc.last_at_ns, {}});
            if (!pinserted)
            {
                pit->second.count += acc.count;
                if (acc.first_at_ns < pit->second.first_at_ns)
                {
                    pit->second.first_at_ns = acc.first_at_ns;
                }
                if (acc.last_at_ns > pit->second.last_at_ns)
                {
                    pit->second.last_at_ns = acc.last_at_ns;
                }
            }
            set_sa_bitmap(pit->second.sa_bitmap, sa);
        }
    }

    std::sort(out.by_id.begin(), out.by_id.end(), [](const CanIdStats& a, const CanIdStats& b) {
        if (a.count != b.count)
        {
            return a.count > b.count;
        }
        if (a.network != b.network)
        {
            return a.network < b.network;
        }
        if (a.id != b.id)
        {
            return a.id < b.id;
        }
        return a.extended < b.extended;
    });

    out.by_pgn.reserve(pgn_map.size());
    for (const auto& [pgn_key, pacc] : pgn_map)
    {
        const std::uint16_t net_idx = static_cast<std::uint16_t>(pgn_key >> 32);
        const std::uint32_t pgn = static_cast<std::uint32_t>(pgn_key & 0xFFFFFFFFULL);
        CanPgnStats ps{};
        ps.network = net_idx < networks_.size() ? networks_[net_idx] : std::string{};
        ps.pgn = pgn;
        ps.count = pacc.count;
        ps.first_at_ns = pacc.first_at_ns;
        ps.last_at_ns = pacc.last_at_ns;
        for (std::uint32_t sa = 0; sa < 256u; ++sa)
        {
            if (test_sa_bitmap(pacc.sa_bitmap, static_cast<std::uint8_t>(sa)))
            {
                ps.sources.push_back(static_cast<std::uint8_t>(sa));
            }
        }
        out.by_pgn.push_back(std::move(ps));
    }

    std::sort(out.by_pgn.begin(), out.by_pgn.end(), [](const CanPgnStats& a, const CanPgnStats& b) {
        if (a.count != b.count)
        {
            return a.count > b.count;
        }
        if (a.network != b.network)
        {
            return a.network < b.network;
        }
        return a.pgn < b.pgn;
    });

    return out;
}

CanDiffResult diff_can_logs(const CanLogFileReader& before, const CanLogFileReader& after, const CanDiffOptions& options)
{
    if (!before.open_ || !after.open_)
    {
        throw std::runtime_error("cannot diff unopened CAN log reader");
    }
    CanDiffResult res{};
    if (options.from_ns && options.to_ns && *options.from_ns > *options.to_ns)
    {
        return res;
    }

    res.requested_evicted_before =
        has_evicted_in_range(before.retention_, before.network_summaries_, options.from_ns, options.to_ns);
    res.requested_evicted_after =
        has_evicted_in_range(after.retention_, after.network_summaries_, options.from_ns, options.to_ns);

    // Build unified network name table so different network-table orderings compare by name.
    std::vector<std::string> unified_nets = before.networks_;
    std::unordered_map<std::string, std::uint16_t> net_to_unified;
    net_to_unified.reserve(before.networks_.size() + after.networks_.size());
    std::vector<std::uint16_t> map_a(before.networks_.size(), 0);
    for (std::size_t i = 0; i < before.networks_.size(); ++i)
    {
        map_a[i] = static_cast<std::uint16_t>(i);
        net_to_unified.emplace(before.networks_[i], map_a[i]);
    }
    std::vector<std::uint16_t> map_b(after.networks_.size(), 0);
    for (std::size_t i = 0; i < after.networks_.size(); ++i)
    {
        const auto [it, inserted] =
            net_to_unified.try_emplace(after.networks_[i], static_cast<std::uint16_t>(unified_nets.size()));
        if (inserted)
        {
            unified_nets.push_back(after.networks_[i]);
        }
        map_b[i] = it->second;
    }
    const bool same_networks = (before.networks_ == after.networks_);

    const auto select_chunks = [&](const std::vector<CanChunkHeader>& idx) {
        std::vector<std::size_t> selected;
        selected.reserve(idx.size());
        for (std::size_t ci = 0; ci < idx.size(); ++ci)
        {
            const CanChunkHeader& h = idx[ci];
            if (h.frame_count == 0)
            {
                continue;
            }
            if (options.from_ns && h.max_at_ns < *options.from_ns)
            {
                continue;
            }
            if (options.to_ns && h.min_at_ns > *options.to_ns)
            {
                continue;
            }
            selected.push_back(ci);
        }
        return selected;
    };

    const std::vector<std::size_t> chunks_a = select_chunks(before.chunk_index_);
    const std::vector<std::size_t> chunks_b = select_chunks(after.chunk_index_);

    // Suffix minimums guarantee an exact lower bound on all future frame timestamps, even if chunks
    // have non-monotonic min_at_ns across networks.
    const auto build_suffix_min = [](const std::vector<CanChunkHeader>& idx, const std::vector<std::size_t>& sel) {
        std::vector<std::int64_t> smin(sel.size() + 1, std::numeric_limits<std::int64_t>::max());
        for (std::size_t k = sel.size(); k > 0; --k)
        {
            smin[k - 1] = std::min(smin[k], idx[sel[k - 1]].min_at_ns);
        }
        return smin;
    };
    const std::vector<std::int64_t> smin_a = build_suffix_min(before.chunk_index_, chunks_a);
    const std::vector<std::int64_t> smin_b = build_suffix_min(after.chunk_index_, chunks_b);

    const std::intptr_t handle_a = before.native_handle_;
    const std::intptr_t handle_b = after.native_handle_;
    std::vector<std::uint8_t> scratch_a;
    std::vector<std::uint8_t> scratch_b;

    std::unordered_map<DiffKey, std::int64_t, DiffKeyHash> balance;
    std::vector<std::pair<DiffKey, std::int64_t>> batch_before;
    std::vector<std::pair<DiffKey, std::int64_t>> batch_after;

    const auto flush_before_watermark = [&](std::int64_t watermark, bool flush_all) {
        if (balance.empty())
        {
            return;
        }
        batch_before.clear();
        batch_after.clear();
        for (auto it = balance.begin(); it != balance.end();)
        {
            if (flush_all || it->first.at_ns < watermark)
            {
                if (it->second > 0)
                {
                    res.total_before += static_cast<std::uint64_t>(it->second);
                    if (res.only_before.size() < options.max_diffs)
                    {
                        batch_before.emplace_back(it->first, it->second);
                    }
                }
                else if (it->second < 0)
                {
                    const std::uint64_t cnt = static_cast<std::uint64_t>(-it->second);
                    res.total_after += cnt;
                    if (res.only_after.size() < options.max_diffs)
                    {
                        batch_after.emplace_back(it->first, -it->second);
                    }
                }
                it = balance.erase(it);
            }
            else
            {
                ++it;
            }
        }
        if (!batch_before.empty())
        {
            std::sort(batch_before.begin(), batch_before.end(), [&](const auto& x, const auto& y) {
                return diff_key_less(x.first, y.first, unified_nets);
            });
            for (const auto& [k, cnt] : batch_before)
            {
                for (std::int64_t c = 0; c < cnt && res.only_before.size() < options.max_diffs; ++c)
                {
                    res.only_before.push_back(make_diff_frame(k, unified_nets));
                }
                if (res.only_before.size() >= options.max_diffs)
                {
                    break;
                }
            }
        }
        if (!batch_after.empty())
        {
            std::sort(batch_after.begin(), batch_after.end(), [&](const auto& x, const auto& y) {
                return diff_key_less(x.first, y.first, unified_nets);
            });
            for (const auto& [k, cnt] : batch_after)
            {
                for (std::int64_t c = 0; c < cnt && res.only_after.size() < options.max_diffs; ++c)
                {
                    res.only_after.push_back(make_diff_frame(k, unified_nets));
                }
                if (res.only_after.size() >= options.max_diffs)
                {
                    break;
                }
            }
        }
    };

    const auto ingest_payload = [&](const CanChunkHeader& hdr, std::span<const std::uint8_t> payload,
                                    const std::vector<std::uint16_t>& net_map, std::int64_t delta) {
        std::size_t off = 0;
        for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
        {
            if (off + kRecordHeaderBytes > payload.size())
            {
                throw std::runtime_error("corrupt CAN log frame header in chunk at offset " +
                                         std::to_string(hdr.file_offset));
            }
            const std::uint8_t* p = payload.data() + off;
            const std::int64_t at_ns = get_i64_le(p + 0);
            const std::uint32_t cid = get_u32_le(p + 8);
            const std::uint16_t raw_net = get_u16_le(p + 12);
            const std::uint8_t flags_dlc = p[14];
            const std::uint8_t data_len = p[15];
            if (data_len > 64u || off + kRecordHeaderBytes + data_len > payload.size())
            {
                throw std::runtime_error("corrupt CAN log frame payload in chunk at offset " +
                                         std::to_string(hdr.file_offset));
            }
            const std::uint8_t* data_ptr = p + kRecordHeaderBytes;
            off += kRecordHeaderBytes + data_len;

            if (options.from_ns && at_ns < *options.from_ns)
            {
                continue;
            }
            if (options.to_ns && at_ns > *options.to_ns)
            {
                continue;
            }

            DiffKey key{};
            key.at_ns = at_ns;
            key.id = cid;
            key.net_idx = raw_net < net_map.size() ? net_map[raw_net] : static_cast<std::uint16_t>(unified_nets.size());
            key.flags = static_cast<std::uint8_t>(((flags_dlc & 0x10u) != 0 ? kCanFrameFlagExtended : 0u) |
                                                  ((flags_dlc & 0x20u) != 0 ? kCanFrameFlagRtr : 0u) |
                                                  ((flags_dlc & 0x40u) != 0 ? kCanFrameFlagFd : 0u));
            key.dlc = static_cast<std::uint8_t>(flags_dlc & 0x0Fu);
            key.data_len = data_len;
            if (data_len > 0)
            {
                std::memcpy(key.data.data(), data_ptr, data_len);
            }

            auto it = balance.find(key);
            if (it == balance.end())
            {
                balance.emplace(key, delta);
            }
            else
            {
                it->second += delta;
                if (it->second == 0)
                {
                    balance.erase(it);
                }
            }
        }
    };

    const auto fully_inside = [&](const CanChunkHeader& h) noexcept {
        return (!options.from_ns || h.min_at_ns >= *options.from_ns) &&
               (!options.to_ns || h.max_at_ns <= *options.to_ns);
    };

    std::size_t ia = 0;
    std::size_t ib = 0;
    std::int64_t last_watermark = std::numeric_limits<std::int64_t>::min();

    while (ia < chunks_a.size() || ib < chunks_b.size())
    {
        if (ia < chunks_a.size() && ib < chunks_b.size())
        {
            const CanChunkHeader& ha = before.chunk_index_[chunks_a[ia]];
            const CanChunkHeader& hb = after.chunk_index_[chunks_b[ib]];
            if (same_networks && fully_inside(ha) && fully_inside(hb) && ha.frame_count == hb.frame_count &&
                ha.payload_size == hb.payload_size && ha.payload_crc32 == hb.payload_crc32 &&
                ha.min_at_ns == hb.min_at_ns && ha.max_at_ns == hb.max_at_ns)
            {
                const std::span<const std::uint8_t> pa = read_chunk_payload_raw(handle_a, ha, scratch_a);
                const std::span<const std::uint8_t> pb = read_chunk_payload_raw(handle_b, hb, scratch_b);
                if (pa.size() == pb.size() && (pa.empty() || std::memcmp(pa.data(), pb.data(), pa.size()) == 0))
                {
                    ++res.fast_skipped_chunks;
                    ++ia;
                    ++ib;
                    const std::int64_t wm = std::min(smin_a[ia], smin_b[ib]);
                    if (!balance.empty() && wm > last_watermark)
                    {
                        flush_before_watermark(wm, false);
                        last_watermark = wm;
                    }
                    continue;
                }
                // Rare CRC-32 collision: ingest both already-loaded chunks directly.
                ++res.scanned_chunks_before;
                ++res.scanned_chunks_after;
                ingest_payload(ha, pa, map_a, +1);
                ingest_payload(hb, pb, map_b, -1);
                ++ia;
                ++ib;
                const std::int64_t wm = std::min(smin_a[ia], smin_b[ib]);
                if (!balance.empty() && wm > last_watermark)
                {
                    flush_before_watermark(wm, false);
                    last_watermark = wm;
                }
                continue;
            }
        }

        const bool take_a =
            ia < chunks_a.size() &&
            (ib >= chunks_b.size() ||
             before.chunk_index_[chunks_a[ia]].min_at_ns <= after.chunk_index_[chunks_b[ib]].min_at_ns);
        if (take_a)
        {
            const CanChunkHeader& ha = before.chunk_index_[chunks_a[ia]];
            const std::span<const std::uint8_t> pa = read_chunk_payload_raw(handle_a, ha, scratch_a);
            ++res.scanned_chunks_before;
            ingest_payload(ha, pa, map_a, +1);
            ++ia;
        }
        else
        {
            const CanChunkHeader& hb = after.chunk_index_[chunks_b[ib]];
            const std::span<const std::uint8_t> pb = read_chunk_payload_raw(handle_b, hb, scratch_b);
            ++res.scanned_chunks_after;
            ingest_payload(hb, pb, map_b, -1);
            ++ib;
        }

        const std::int64_t wm = std::min(smin_a[ia], smin_b[ib]);
        if (!balance.empty() && wm > last_watermark)
        {
            flush_before_watermark(wm, false);
            last_watermark = wm;
        }
    }

    flush_before_watermark(std::numeric_limits<std::int64_t>::max(), true);
    res.identical =
        (res.total_before == 0 && res.total_after == 0 && !res.requested_evicted_before && !res.requested_evicted_after);
    return res;
}

bool match_can_id_prefix(std::uint32_t id, bool extended, std::string_view prefix) noexcept
{
    return CompiledCanIdPrefix::compile(prefix).matches(id, extended);
}

} // namespace vehicle_sil::can_log
