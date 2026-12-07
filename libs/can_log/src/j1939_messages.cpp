// SPDX-License-Identifier: MIT
#include "vehicle_sil/can_log/j1939_messages.hpp"

#include "vehicle_sil/j1939/types.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <bitset>
#include <cctype>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <limits>
#include <list>
#include <map>
#include <memory>
#include <mutex>
#include <shared_mutex>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace vehicle_sil::can_log {

namespace {

inline constexpr std::uint8_t kTpCtrlCts = 17;
inline constexpr std::uint8_t kTpCtrlEoma = 19;
inline constexpr std::uint8_t kTpCtrlBam = 32;
inline constexpr std::uint8_t kTpCtrlAbort = 255;

inline constexpr std::size_t kPayloadLruCapacity = 8;

inline constexpr std::uint8_t kFrameRefFlagRetransmit = 1u << 0;
inline constexpr std::uint8_t kFrameRefFlagConflicting = 1u << 1;
inline constexpr std::uint8_t kFrameRefFlagBadPacket = 1u << 2;
inline constexpr std::uint8_t kFrameRefFlagFromResponder = 1u << 3;
inline constexpr std::uint8_t kFrameRefFlagHasTpSeq = 1u << 4;

// Default TransferSniffer timing limits (matching j1939::ProtocolTiming + SnifferOptions defaults).
inline constexpr std::int64_t kConnTimeoutNs = 1'250'000'000LL;
inline constexpr std::int64_t kConnGraceNs = 250'000'000LL;
inline constexpr std::int64_t kConnLimitNs = kConnTimeoutNs + kConnGraceNs;
inline constexpr std::int64_t kBroadcastTimeoutNs = 750'000'000LL;
inline constexpr std::int64_t kMaxTpWindowNs = kConnLimitNs;

[[nodiscard]] bool is_classic_j1939_frame(const CanFrameRecord& rec) noexcept
{
    return is_classic_j1939_frame_fields(rec.extended(), rec.rtr(), rec.fd(), rec.dlc, rec.data_len);
}

[[nodiscard]] constexpr std::uint32_t tp_raw_pgn(const std::uint8_t* data) noexcept
{
    return static_cast<std::uint32_t>(data[5]) | (static_cast<std::uint32_t>(data[6]) << 8) |
           (static_cast<std::uint32_t>(data[7]) << 16);
}

[[nodiscard]] constexpr std::uint32_t tp_announced_size(const std::uint8_t* data) noexcept
{
    return static_cast<std::uint32_t>(data[1]) | (static_cast<std::uint32_t>(data[2]) << 8);
}

[[nodiscard]] constexpr bool message_key_less(std::int64_t at_a, std::uint64_t seq_a, std::int64_t at_b,
                                              std::uint64_t seq_b) noexcept
{
    return at_a != at_b ? (at_a < at_b) : (seq_a < seq_b);
}

[[nodiscard]] bool message_less(const CanJ1939Message& a, const CanJ1939Message& b) noexcept
{
    return message_key_less(a.at_ns, a.first_seq, b.at_ns, b.first_seq);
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

[[nodiscard]] bool test_bloom_256(const std::array<std::uint64_t, 4>& bloom, std::uint64_t key) noexcept
{
    const std::uint64_t h = can_log_splitmix64(key);
    const std::size_t b0 = static_cast<std::size_t>(h & 255u);
    const std::size_t b1 = static_cast<std::size_t>((h >> 8) & 255u);
    const std::size_t b2 = static_cast<std::size_t>((h >> 16) & 255u);
    return ((bloom[b0 >> 6] >> (b0 & 63u)) & 1u) != 0 && ((bloom[b1 >> 6] >> (b1 & 63u)) & 1u) != 0 &&
           ((bloom[b2 >> 6] >> (b2 & 63u)) & 1u) != 0;
}

void set_bitmap_256(std::array<std::uint64_t, 4>& bitmap, std::uint8_t value) noexcept
{
    bitmap[value >> 6] |= (std::uint64_t{1} << (value & 63u));
}

[[nodiscard]] bool test_bitmap_256(const std::array<std::uint64_t, 4>& bitmap, std::uint8_t value) noexcept
{
    return ((bitmap[value >> 6] >> (value & 63u)) & 1u) != 0;
}

[[nodiscard]] bool chunk_header_may_have_tp(const CanChunkHeader& hdr) noexcept
{
    if ((hdr.chunk_flags & kCanChunkFlagHasExt) == 0)
    {
        return false;
    }
    return test_bloom_256(hdr.pgn_bloom, kJ1939PgnTpCm) || test_bloom_256(hdr.pgn_bloom, kJ1939PgnTpDt);
}

// ---- PGN prefix compiler (exact 3-rule matchesJ1939Pgn semantics) ------------------------------

struct PgnRange
{
    std::uint32_t lo = 0;
    std::uint32_t hi = 0;
};

struct CompiledPgnPrefix
{
    bool active = false;
    bool impossible = false;
    std::array<PgnRange, 8> ranges{};
    std::size_t range_count = 0;

    void push_range(PgnRange r) noexcept
    {
        if (range_count < ranges.size())
        {
            ranges[range_count++] = r;
        }
    }

    [[nodiscard]] static CompiledPgnPrefix compile(std::string_view raw) noexcept
    {
        CompiledPgnPrefix out;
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

        constexpr std::uint64_t kMaxPgn = 0x3FFFFULL;
        const std::size_t len = sv.size();
        auto add_clamped = [&](std::uint64_t lo, std::uint64_t hi, std::uint64_t band_lo, std::uint64_t band_hi) noexcept {
            const std::uint64_t a = std::max(lo, band_lo);
            const std::uint64_t b = std::min(hi, band_hi);
            if (a <= b)
            {
                out.push_range(PgnRange{static_cast<std::uint32_t>(a), static_cast<std::uint32_t>(b)});
            }
        };

        // Rule 1: exact numeric match (ignoring leading zeros).
        if (val <= kMaxPgn)
        {
            out.push_range(PgnRange{static_cast<std::uint32_t>(val), static_cast<std::uint32_t>(val)});
        }

        // Rule 2: padded hex prefix (4 digits for 0..0xFFFF, 5 digits for 0x10000..0x3FFFF).
        if (len <= 4)
        {
            const unsigned shift = static_cast<unsigned>(4 * (4 - len));
            const std::uint64_t lo = val << shift;
            const std::uint64_t hi = lo | ((std::uint64_t{1} << shift) - 1u);
            add_clamped(lo, hi, 0, 0xFFFFULL);
        }
        if (len <= 5)
        {
            const unsigned shift = static_cast<unsigned>(4 * (5 - len));
            const std::uint64_t lo = val << shift;
            const std::uint64_t hi = lo | ((std::uint64_t{1} << shift) - 1u);
            add_clamped(lo, hi, 0x10000ULL, kMaxPgn);
        }

        // Rule 3: unpadded minimal hex prefix.
        if (sv[0] == '0')
        {
            if (len == 1)
            {
                out.push_range(PgnRange{0u, 0u});
            }
        }
        else if (len <= 5)
        {
            for (std::size_t total_len = len; total_len <= 5; ++total_len)
            {
                const unsigned shift = static_cast<unsigned>(4 * (total_len - len));
                const std::uint64_t lo = val << shift;
                const std::uint64_t hi = lo | ((std::uint64_t{1} << shift) - 1u);
                add_clamped(lo, hi, 0, kMaxPgn);
            }
        }

        if (out.range_count == 0)
        {
            out.impossible = true;
            return out;
        }
        std::sort(out.ranges.begin(), out.ranges.begin() + static_cast<std::ptrdiff_t>(out.range_count),
                  [](const PgnRange& a, const PgnRange& b) noexcept { return a.lo != b.lo ? a.lo < b.lo : a.hi < b.hi; });
        std::size_t write = 0;
        for (std::size_t i = 0; i < out.range_count; ++i)
        {
            const PgnRange& r = out.ranges[i];
            if (write > 0 && r.lo <= out.ranges[write - 1].hi + 1u)
            {
                out.ranges[write - 1].hi = std::max(out.ranges[write - 1].hi, r.hi);
            }
            else
            {
                out.ranges[write++] = r;
            }
        }
        out.range_count = write;
        return out;
    }

    [[nodiscard]] bool matches(std::uint32_t pgn) const noexcept
    {
        if (!active)
        {
            return true;
        }
        if (impossible || pgn > 0x3FFFFu)
        {
            return false;
        }
        for (std::size_t i = 0; i < range_count; ++i)
        {
            if (pgn >= ranges[i].lo && pgn <= ranges[i].hi)
            {
                return true;
            }
        }
        return false;
    }

    [[nodiscard]] std::optional<std::uint32_t> single_exact_pgn() const noexcept
    {
        if (active && !impossible && range_count == 1 && ranges[0].lo == ranges[0].hi)
        {
            return ranges[0].lo;
        }
        return std::nullopt;
    }
};

// ---- Filter compiler & per-chunk summary -------------------------------------------------------

struct ChunkJ1939Summary
{
    std::array<std::uint64_t, 4> pgn_bloom{};
    std::array<std::uint64_t, 4> sa_bitmap{};
    std::array<std::uint64_t, 4> da_bitmap{};
    std::uint8_t da_kind_mask = 0;
    std::uint8_t transport_mask = 0;
    std::uint16_t status_mask = 0;
    std::uint64_t net_mask = 0;
    bool has_high_net_idx = false;
    bool has_unknown_pgn = false;
    bool has_messages = false;
    std::int64_t min_msg_at_ns = 0;
    std::int64_t max_msg_at_ns = 0;
    std::int64_t max_msg_obs_at_ns = 0;
    std::uint32_t single_frame_count = 0;
    std::uint64_t skipped_non_j1939_frames = 0;

    void record(const CanJ1939Message& msg) noexcept
    {
        if (msg.has_pgn)
        {
            set_bloom_256(pgn_bloom, msg.pgn);
        }
        else
        {
            has_unknown_pgn = true;
        }
        set_bitmap_256(sa_bitmap, msg.sa);
        if (msg.da)
        {
            set_bitmap_256(da_bitmap, *msg.da);
        }
        da_kind_mask |= static_cast<std::uint8_t>(1u << static_cast<unsigned>(msg.da_kind));
        transport_mask |= static_cast<std::uint8_t>(1u << static_cast<unsigned>(msg.transport));
        status_mask |= static_cast<std::uint16_t>(1u << static_cast<unsigned>(msg.status));
        if (msg.net_idx < 64u)
        {
            net_mask |= (std::uint64_t{1} << msg.net_idx);
        }
        else
        {
            has_high_net_idx = true;
        }
        const std::int64_t obs_at_ns = msg.ack_at_ns.value_or(msg.at_ns);
        const std::int64_t lo_at_ns = std::min(msg.at_ns, obs_at_ns);
        const std::int64_t hi_at_ns = std::max(msg.at_ns, obs_at_ns);
        if (!has_messages)
        {
            min_msg_at_ns = lo_at_ns;
            max_msg_at_ns = msg.at_ns;
            max_msg_obs_at_ns = hi_at_ns;
            has_messages = true;
        }
        else
        {
            min_msg_at_ns = std::min(min_msg_at_ns, lo_at_ns);
            max_msg_at_ns = std::max(max_msg_at_ns, msg.at_ns);
            max_msg_obs_at_ns = std::max(max_msg_obs_at_ns, hi_at_ns);
        }
        if (msg.transport == CanJ1939Transport::Single)
        {
            ++single_frame_count;
        }
    }
};

struct CompiledJ1939Filter
{
    bool impossible = false;
    bool has_net_filter = false;
    std::uint64_t net_mask = 0;
    bool has_high_net = false;
    std::vector<bool> net_allowed{};
    std::vector<std::uint32_t> pgns{};
    CompiledPgnPrefix pgn_prefix{};
    std::vector<std::uint8_t> sas{};
    std::vector<std::uint8_t> das{};
    std::optional<CanDaKind> da_kind{};
    std::uint8_t transport_mask = 0xFFu;
    std::uint16_t status_mask = 0xFFFFu;
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};

    [[nodiscard]] static CompiledJ1939Filter compile(const CanJ1939MessageFilter& f,
                                                     const std::vector<std::string>& networks)
    {
        CompiledJ1939Filter cf;
        cf.pgns = f.pgns;
        cf.pgn_prefix = CompiledPgnPrefix::compile(f.pgn_prefix);
        cf.sas = f.sas;
        cf.das = f.das;
        cf.da_kind = f.da_kind;
        cf.from_ns = f.from_ns;
        cf.to_ns = f.to_ns;

        if (cf.pgn_prefix.impossible)
        {
            cf.impossible = true;
            return cf;
        }
        if (cf.from_ns && cf.to_ns && *cf.from_ns > *cf.to_ns)
        {
            cf.impossible = true;
            return cf;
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
                            cf.net_mask |= (std::uint64_t{1} << i);
                        }
                        else
                        {
                            cf.has_high_net = true;
                        }
                    }
                }
            }
            if (!any)
            {
                cf.impossible = true;
                return cf;
            }
        }
        if (!f.transports.empty())
        {
            cf.transport_mask = 0;
            for (const CanJ1939Transport t : f.transports)
            {
                cf.transport_mask |= static_cast<std::uint8_t>(1u << static_cast<unsigned>(t));
            }
        }
        if (!f.statuses.empty())
        {
            cf.status_mask = 0;
            for (const CanJ1939MessageStatus st : f.statuses)
            {
                cf.status_mask |= static_cast<std::uint16_t>(1u << static_cast<unsigned>(st));
            }
        }
        if (cf.da_kind && *cf.da_kind == CanDaKind::None && !cf.das.empty())
        {
            cf.impossible = true;
            return cf;
        }
        if (cf.da_kind && *cf.da_kind == CanDaKind::Global && !cf.das.empty() &&
            std::find(cf.das.begin(), cf.das.end(), 0xFFu) == cf.das.end())
        {
            cf.impossible = true;
            return cf;
        }
        if (cf.da_kind && *cf.da_kind == CanDaKind::Specific && !cf.das.empty() &&
            std::all_of(cf.das.begin(), cf.das.end(), [](std::uint8_t d) { return d == 0xFFu; }))
        {
            cf.impossible = true;
            return cf;
        }
        return cf;
    }

    [[nodiscard]] bool wants_single_frames() const noexcept
    {
        return (transport_mask & (1u << static_cast<unsigned>(CanJ1939Transport::Single))) != 0 &&
               (status_mask & (1u << static_cast<unsigned>(CanJ1939MessageStatus::Complete))) != 0;
    }

    [[nodiscard]] bool raw_header_may_match_single(const CanChunkHeader& hdr) const noexcept
    {
        if (impossible || hdr.frame_count == 0 || !wants_single_frames())
        {
            return false;
        }
        if ((hdr.chunk_flags & kCanChunkFlagHasExt) == 0)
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
            if ((hdr.net_mask & net_mask) == 0 && !(has_high_net && (hdr.chunk_flags & kCanChunkFlagHighNetIdx) != 0))
            {
                return false;
            }
        }
        if (!pgns.empty())
        {
            bool any = false;
            for (const std::uint32_t p : pgns)
            {
                if (test_bloom_256(hdr.pgn_bloom, p))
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
                if (test_bitmap_256(hdr.sa_bitmap, sa))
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

    [[nodiscard]] bool summary_may_match(const ChunkJ1939Summary& s) const noexcept
    {
        if (impossible || !s.has_messages)
        {
            return false;
        }
        if (from_ns && s.max_msg_obs_at_ns < *from_ns)
        {
            return false;
        }
        if (to_ns && s.min_msg_at_ns > *to_ns)
        {
            return false;
        }
        if ((s.transport_mask & transport_mask) == 0)
        {
            return false;
        }
        if ((s.status_mask & status_mask) == 0)
        {
            return false;
        }
        if (da_kind && (s.da_kind_mask & (1u << static_cast<unsigned>(*da_kind))) == 0)
        {
            return false;
        }
        if (has_net_filter)
        {
            if ((s.net_mask & net_mask) == 0 && !(has_high_net && s.has_high_net_idx))
            {
                return false;
            }
        }
        if (!pgns.empty())
        {
            bool any = false;
            for (const std::uint32_t p : pgns)
            {
                if (test_bloom_256(s.pgn_bloom, p))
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
            if (!test_bloom_256(s.pgn_bloom, *exact))
            {
                return false;
            }
        }
        if (!sas.empty())
        {
            bool any = false;
            for (const std::uint8_t sa : sas)
            {
                if (test_bitmap_256(s.sa_bitmap, sa))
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
        if (!das.empty())
        {
            bool any = false;
            for (const std::uint8_t da : das)
            {
                if (test_bitmap_256(s.da_bitmap, da))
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

    [[nodiscard]] bool matches(const CanJ1939Message& m) const noexcept
    {
        if (impossible)
        {
            return false;
        }
        if (from_ns || to_ns)
        {
            const std::int64_t obs_at_ns = m.ack_at_ns.value_or(m.at_ns);
            const bool at_in_window = (!from_ns || m.at_ns >= *from_ns) && (!to_ns || m.at_ns <= *to_ns);
            const bool obs_in_window = (!from_ns || obs_at_ns >= *from_ns) && (!to_ns || obs_at_ns <= *to_ns);
            if (!at_in_window && !obs_in_window)
            {
                return false;
            }
        }
        if (has_net_filter)
        {
            if (m.net_idx >= net_allowed.size() || !net_allowed[m.net_idx])
            {
                return false;
            }
        }
        if ((transport_mask & (1u << static_cast<unsigned>(m.transport))) == 0)
        {
            return false;
        }
        if ((status_mask & (1u << static_cast<unsigned>(m.status))) == 0)
        {
            return false;
        }
        if (!pgns.empty())
        {
            if (!m.has_pgn || std::find(pgns.begin(), pgns.end(), m.pgn) == pgns.end())
            {
                return false;
            }
        }
        if (pgn_prefix.active)
        {
            if (!m.has_pgn || !pgn_prefix.matches(m.pgn))
            {
                return false;
            }
        }
        if (!sas.empty() && std::find(sas.begin(), sas.end(), m.sa) == sas.end())
        {
            return false;
        }
        if (!das.empty())
        {
            if (!m.da || std::find(das.begin(), das.end(), *m.da) == das.end())
            {
                return false;
            }
        }
        if (da_kind && m.da_kind != *da_kind)
        {
            return false;
        }
        return true;
    }
};

// ---- Constituent frame refs & Bus state / checkpoint -------------------------------------------

struct FrameRef
{
    std::uint64_t seq = 0;
    CanJ1939FrameRole role = CanJ1939FrameRole::Data;
    std::uint8_t tp_seq = 0;
    std::uint8_t flags = 0; ///< kFrameRefFlag*
};

struct CachedTpTransfer
{
    CanJ1939Message message{};
    std::vector<FrameRef> frames{};
};

struct ActiveSessionTrace
{
    std::uint64_t session_id = 0;
    std::uint32_t retransmit_count = 0;
    std::vector<FrameRef> frames{};
};

struct OpenOrphanGroup
{
    std::uint8_t logical_sa = 0;
    std::uint8_t logical_da = 0xFF;
    CanJ1939Transport transport = CanJ1939Transport::Bam;
    bool evicted = false;
    bool has_pgn = false;
    std::uint32_t pgn = 0;
    std::uint8_t priority = 6;
    std::uint8_t abort_reason = 0;
    std::uint32_t expected_length = 0;
    std::uint16_t packets_expected = 0;
    std::int64_t started_at_ns = 0;
    std::int64_t last_at_ns = 0;
    std::optional<std::int64_t> ack_at_ns{};
    std::bitset<256> have_seq{};
    std::vector<FrameRef> frames{};
};

struct BusCheckpoint
{
    j1939::TransferSniffer::Checkpoint sniffer{};
    std::vector<ActiveSessionTrace> active_traces{};
    std::vector<OpenOrphanGroup> open_orphans{};
    std::vector<std::uint16_t> seen_session_pairs{};
};

[[nodiscard]] std::uint16_t pair_key(std::uint8_t sa, std::uint8_t da) noexcept
{
    return static_cast<std::uint16_t>((static_cast<std::uint16_t>(sa) << 8) | da);
}

[[nodiscard]] CanJ1939MessageStatus status_from_sniff_result(j1939::SniffResult r) noexcept
{
    switch (r)
    {
    case j1939::SniffResult::Completed: return CanJ1939MessageStatus::Complete;
    case j1939::SniffResult::Incomplete: return CanJ1939MessageStatus::Incomplete;
    case j1939::SniffResult::AbortedBySender: return CanJ1939MessageStatus::AbortedBySender;
    case j1939::SniffResult::AbortedByReceiver: return CanJ1939MessageStatus::AbortedByReceiver;
    case j1939::SniffResult::Replaced: return CanJ1939MessageStatus::Replaced;
    case j1939::SniffResult::Lost: return CanJ1939MessageStatus::Lost;
    case j1939::SniffResult::TimedOut: return CanJ1939MessageStatus::TimedOut;
    case j1939::SniffResult::Refused: return CanJ1939MessageStatus::Refused;
    }
    return CanJ1939MessageStatus::Incomplete;
}

[[nodiscard]] CanJ1939FrameRole role_from_sniff_role(j1939::SniffFrameRole r) noexcept
{
    switch (r)
    {
    case j1939::SniffFrameRole::Rts: return CanJ1939FrameRole::Rts;
    case j1939::SniffFrameRole::Bam: return CanJ1939FrameRole::Bam;
    case j1939::SniffFrameRole::Cts: return CanJ1939FrameRole::Cts;
    case j1939::SniffFrameRole::Data: return CanJ1939FrameRole::Data;
    case j1939::SniffFrameRole::EndOfMsgAck: return CanJ1939FrameRole::EndOfMsgAck;
    case j1939::SniffFrameRole::Abort: return CanJ1939FrameRole::Abort;
    case j1939::SniffFrameRole::OrphanData: return CanJ1939FrameRole::OrphanData;
    case j1939::SniffFrameRole::OrphanControl: return CanJ1939FrameRole::OrphanControl;
    case j1939::SniffFrameRole::MalformedAnnouncement: return CanJ1939FrameRole::MalformedAnnouncement;
    case j1939::SniffFrameRole::NoSession: return CanJ1939FrameRole::NoSession;
    case j1939::SniffFrameRole::IgnoredAnnouncement: return CanJ1939FrameRole::Rts;
    }
    return CanJ1939FrameRole::Data;
}

[[nodiscard]] CanJ1939Message make_single_frame_message(const CanFrameRecord& rec)
{
    const std::uint8_t priority = static_cast<std::uint8_t>((rec.id >> 26) & 0x7u);
    const std::uint32_t pf = (rec.id >> 16) & 0xFFu;
    const std::uint8_t ps = static_cast<std::uint8_t>((rec.id >> 8) & 0xFFu);
    const std::uint8_t sa = static_cast<std::uint8_t>(rec.id & 0xFFu);
    const bool pdu1 = pf < 240u;

    CanJ1939Message m;
    m.first_seq = rec.seq;
    m.last_seq = rec.seq;
    m.at_ns = rec.at_ns;
    m.started_at_ns = rec.at_ns;
    m.net_idx = rec.net_idx;
    m.transport = CanJ1939Transport::Single;
    m.status = CanJ1939MessageStatus::Complete;
    m.priority = priority;
    m.pgn = can_j1939_pgn(rec.id);
    m.has_pgn = true;
    m.pdu1 = pdu1;
    m.sa = sa;
    if (pdu1)
    {
        m.da = ps;
        m.da_kind = (ps == 0xFFu) ? CanDaKind::Global : CanDaKind::Specific;
    }
    else
    {
        m.da = std::nullopt;
        m.da_kind = CanDaKind::None;
    }
    m.length = rec.data_len;
    m.expected_length = rec.data_len;
    m.packets_expected = 1;
    m.packets_received = 1;
    m.frame_count = 1;
    m.data.assign(rec.data.begin(), rec.data.begin() + rec.data_len);
    return m;
}

[[nodiscard]] CachedTpTransfer finalize_orphan_group(const OpenOrphanGroup& g, std::uint16_t net_idx)
{
    CachedTpTransfer out;
    CanJ1939Message& m = out.message;
    m.first_seq = g.frames.empty() ? 0 : g.frames.front().seq;
    m.last_seq = g.frames.empty() ? 0 : g.frames.back().seq;
    m.at_ns = g.last_at_ns;
    m.started_at_ns = g.started_at_ns;
    m.ack_at_ns = g.ack_at_ns;
    m.net_idx = net_idx;
    m.transport = g.transport;
    m.status = g.evicted ? CanJ1939MessageStatus::Evicted : CanJ1939MessageStatus::Orphan;
    m.abort_reason = g.abort_reason;
    m.priority = g.priority;
    m.has_pgn = g.has_pgn;
    m.pgn = g.has_pgn ? g.pgn : 0u;
    m.pdu1 = g.has_pgn ? j1939::Pgn{g.pgn}.is_pdu1() : false;
    m.sa = g.logical_sa;
    m.da = g.logical_da;
    m.da_kind = (g.logical_da == 0xFFu) ? CanDaKind::Global : CanDaKind::Specific;
    m.length = 0; // Never expose partial/unverified bytes on non-complete transfers.
    m.expected_length = g.expected_length;
    m.packets_expected = g.packets_expected;
    m.packets_received = static_cast<std::uint16_t>(g.have_seq.count());
    m.frame_count = static_cast<std::uint32_t>(g.frames.size());
    out.frames = g.frames;
    return out;
}

class BusReconstructor
{
public:
    BusReconstructor(std::uint16_t net_idx, bool net_has_eviction, std::optional<std::int64_t> oldest_at_ns) :
      net_idx_(net_idx),
      net_has_eviction_(net_has_eviction),
      oldest_at_ns_(oldest_at_ns),
      sniffer_(trace_sniffer_options())
    {
        sniffer_.on_frame_event([this](const j1939::SniffFrameEvent& ev) { on_frame_event(ev); });
        sniffer_.on_transfer_end([this](const j1939::SniffedTransfer& t) { on_transfer_end(t); });
    }

    void set_sink(std::vector<CachedTpTransfer>* sink) noexcept { sink_ = sink; }

    void restore(const BusCheckpoint& cp)
    {
        sniffer_.restore(cp.sniffer);
        active_traces_.clear();
        for (const auto& t : cp.active_traces)
        {
            active_traces_[t.session_id] = t;
        }
        open_orphans_.clear();
        for (const auto& g : cp.open_orphans)
        {
            open_orphans_[pair_key(g.logical_sa, g.logical_da)] = g;
        }
        seen_pairs_.clear();
        for (const std::uint16_t k : cp.seen_session_pairs)
        {
            seen_pairs_.insert(k);
        }
    }

    [[nodiscard]] BusCheckpoint checkpoint() const
    {
        BusCheckpoint cp;
        cp.sniffer = sniffer_.checkpoint();
        cp.active_traces.reserve(active_traces_.size());
        for (const auto& [id, t] : active_traces_)
        {
            cp.active_traces.push_back(t);
        }
        std::sort(cp.active_traces.begin(), cp.active_traces.end(),
                  [](const ActiveSessionTrace& a, const ActiveSessionTrace& b) { return a.session_id < b.session_id; });
        cp.open_orphans.reserve(open_orphans_.size());
        for (const auto& [k, g] : open_orphans_)
        {
            cp.open_orphans.push_back(g);
        }
        std::sort(cp.open_orphans.begin(), cp.open_orphans.end(),
                  [](const OpenOrphanGroup& a, const OpenOrphanGroup& b) {
                      return pair_key(a.logical_sa, a.logical_da) < pair_key(b.logical_sa, b.logical_da);
                  });
        cp.seen_session_pairs.assign(seen_pairs_.begin(), seen_pairs_.end());
        std::sort(cp.seen_session_pairs.begin(), cp.seen_session_pairs.end());
        return cp;
    }

    void advance_time(std::int64_t at_ns)
    {
        expire_orphans(at_ns);
        sniffer_.advance(SimTime{SimDuration{at_ns}});
    }

    void feed_tp_frame(const CanFrameRecord& rec)
    {
        expire_orphans(rec.at_ns);
        const j1939::SniffFrame sf =
            make_j1939_sniff_frame(SimTime{SimDuration{rec.at_ns}}, rec.id,
                                   std::span<const std::uint8_t>(rec.data.data(), rec.data_len), rec.seq);

        current_frame_ = &rec;
        sniffer_.feed(sf);
        current_frame_ = nullptr;
    }

    void collect_eof_messages(std::vector<CachedTpTransfer>& out) const
    {
        sniffer_.for_each_active([&](const j1939::ActiveTransfer& a) {
            CachedTpTransfer item;
            CanJ1939Message& m = item.message;
            m.net_idx = net_idx_;
            m.transport = a.broadcast ? CanJ1939Transport::Bam : CanJ1939Transport::RtsCts;
            m.status = CanJ1939MessageStatus::InProgress;
            m.priority = a.priority;
            m.pgn = a.pgn.value();
            m.has_pgn = true;
            m.pdu1 = a.pgn.is_pdu1();
            m.sa = a.source;
            m.da = a.destination;
            m.da_kind = a.broadcast ? CanDaKind::Global : CanDaKind::Specific;
            m.started_at_ns = a.started.time_since_epoch().count();
            m.at_ns = a.last.time_since_epoch().count();
            if (a.acknowledged_at)
            {
                m.ack_at_ns = a.acknowledged_at->time_since_epoch().count();
            }
            m.length = 0;
            m.expected_length = a.length;
            m.packets_expected = a.packets;
            m.packets_received = a.packets_seen;
            m.conflicting_packets = a.conflicting_packets;
            if (const auto it = active_traces_.find(a.session_id); it != active_traces_.end())
            {
                item.frames = it->second.frames;
                m.retransmit_count = it->second.retransmit_count;
                m.frame_count = static_cast<std::uint32_t>(item.frames.size());
                if (!item.frames.empty())
                {
                    m.first_seq = item.frames.front().seq;
                    m.last_seq = item.frames.back().seq;
                }
            }
            out.push_back(std::move(item));
        });

        std::vector<std::uint16_t> keys;
        keys.reserve(open_orphans_.size());
        for (const auto& [k, g] : open_orphans_)
        {
            keys.push_back(k);
        }
        std::sort(keys.begin(), keys.end());
        for (const std::uint16_t k : keys)
        {
            out.push_back(finalize_orphan_group(open_orphans_.at(k), net_idx_));
        }
    }

    [[nodiscard]] std::optional<std::int64_t> min_pending_at_ns() const noexcept
    {
        std::optional<std::int64_t> earliest;
        sniffer_.for_each_active([&](const j1939::ActiveTransfer& a) {
            const std::int64_t lb =
                a.broadcast ? a.last.time_since_epoch().count() : a.started.time_since_epoch().count();
            earliest = earliest ? std::min(*earliest, lb) : lb;
        });
        for (const auto& [k, g] : open_orphans_)
        {
            earliest = earliest ? std::min(*earliest, g.last_at_ns) : g.last_at_ns;
        }
        return earliest;
    }

    [[nodiscard]] bool is_idle() const noexcept { return sniffer_.active() == 0 && open_orphans_.empty(); }

    [[nodiscard]] std::size_t sniffer_active() const noexcept { return sniffer_.active(); }
    [[nodiscard]] std::size_t open_orphan_count() const noexcept { return open_orphans_.size(); }

private:
    void expire_orphans(std::int64_t now_ns)
    {
        if (open_orphans_.empty())
        {
            return;
        }
        std::vector<std::uint16_t> expired_keys;
        for (const auto& [k, g] : open_orphans_)
        {
            const std::int64_t limit = (g.transport == CanJ1939Transport::Bam) ? kBroadcastTimeoutNs : kConnLimitNs;
            if (now_ns - g.last_at_ns > limit)
            {
                expired_keys.push_back(k);
            }
        }
        std::sort(expired_keys.begin(), expired_keys.end());
        for (const std::uint16_t k : expired_keys)
        {
            if (sink_ != nullptr)
            {
                sink_->push_back(finalize_orphan_group(open_orphans_[k], net_idx_));
            }
            open_orphans_.erase(k);
        }
    }

    void flush_orphan_for(std::uint8_t sa, std::uint8_t da)
    {
        const auto it = open_orphans_.find(pair_key(sa, da));
        if (it == open_orphans_.end())
        {
            return;
        }
        if (sink_ != nullptr)
        {
            sink_->push_back(finalize_orphan_group(it->second, net_idx_));
        }
        open_orphans_.erase(it);
    }

    [[nodiscard]] FrameRef make_frame_ref(const j1939::SniffFrameEvent& ev) const noexcept
    {
        FrameRef ref;
        ref.seq = ev.tag;
        ref.role = role_from_sniff_role(ev.role);
        ref.tp_seq = ev.tp_seq;
        if (ev.retransmit)
        {
            ref.flags |= kFrameRefFlagRetransmit;
        }
        if (ev.conflicting)
        {
            ref.flags |= kFrameRefFlagConflicting;
        }
        if (ev.bad_packet)
        {
            ref.flags |= kFrameRefFlagBadPacket;
        }
        if (ev.from_responder)
        {
            ref.flags |= kFrameRefFlagFromResponder;
        }
        if (ev.role == j1939::SniffFrameRole::Data || ev.role == j1939::SniffFrameRole::OrphanData)
        {
            ref.flags |= kFrameRefFlagHasTpSeq;
        }
        return ref;
    }

    void on_frame_event(const j1939::SniffFrameEvent& ev)
    {
        if (ev.role == j1939::SniffFrameRole::IgnoredAnnouncement)
        {
            return;
        }
        if (ev.session_id != 0)
        {
            if ((ev.role == j1939::SniffFrameRole::Rts || ev.role == j1939::SniffFrameRole::Bam) &&
                current_frame_ != nullptr && ev.tag == current_frame_->seq)
            {
                const std::uint8_t sa = static_cast<std::uint8_t>(current_frame_->id & 0xFFu);
                const std::uint8_t da = static_cast<std::uint8_t>((current_frame_->id >> 8) & 0xFFu);
                flush_orphan_for(sa, da);
                seen_pairs_.insert(pair_key(sa, da));
            }
            ActiveSessionTrace& trace = active_traces_[ev.session_id];
            trace.session_id = ev.session_id;
            trace.frames.push_back(make_frame_ref(ev));
            if (ev.retransmit)
            {
                ++trace.retransmit_count;
            }
            return;
        }

        if (current_frame_ == nullptr)
        {
            return;
        }
        const CanFrameRecord& rec = *current_frame_;
        const std::uint8_t priority = static_cast<std::uint8_t>((rec.id >> 26) & 0x7u);
        const std::uint8_t frame_sa = static_cast<std::uint8_t>(rec.id & 0xFFu);
        const std::uint8_t frame_da = static_cast<std::uint8_t>((rec.id >> 8) & 0xFFu);

        if (ev.role == j1939::SniffFrameRole::MalformedAnnouncement || ev.role == j1939::SniffFrameRole::NoSession)
        {
            if (sink_ == nullptr)
            {
                return;
            }
            CachedTpTransfer item;
            CanJ1939Message& m = item.message;
            m.first_seq = rec.seq;
            m.last_seq = rec.seq;
            m.at_ns = rec.at_ns;
            m.started_at_ns = rec.at_ns;
            m.net_idx = net_idx_;
            const bool is_bam = (rec.data_len >= 1 && rec.data[0] == kTpCtrlBam);
            m.transport = is_bam ? CanJ1939Transport::Bam : CanJ1939Transport::RtsCts;
            m.status = CanJ1939MessageStatus::Orphan;
            m.priority = priority;
            m.sa = frame_sa;
            m.da = frame_da;
            m.da_kind = (frame_da == 0xFFu) ? CanDaKind::Global : CanDaKind::Specific;
            m.has_pgn = false;
            m.pgn = 0;
            if (rec.data_len >= 8)
            {
                const std::uint32_t raw_pgn = tp_raw_pgn(rec.data.data());
                if (j1939::Pgn{raw_pgn}.is_valid())
                {
                    m.has_pgn = true;
                    m.pgn = raw_pgn;
                    m.pdu1 = j1939::Pgn{raw_pgn}.is_pdu1();
                }
                m.expected_length = tp_announced_size(rec.data.data());
                m.packets_expected = rec.data[3];
            }
            m.length = 0;
            m.packets_received = 0;
            m.frame_count = 1;
            item.frames.push_back(make_frame_ref(ev));
            sink_->push_back(std::move(item));
            return;
        }

        std::uint8_t logical_sa = frame_sa;
        std::uint8_t logical_da = frame_da;
        CanJ1939Transport transport = (frame_da == 0xFFu) ? CanJ1939Transport::Bam : CanJ1939Transport::RtsCts;
        std::uint8_t ctrl = 0;
        bool is_ctrl_8 = false;
        bool abort_from_responder = false;
        if (ev.role == j1939::SniffFrameRole::OrphanControl && rec.data_len >= 8)
        {
            ctrl = rec.data[0];
            is_ctrl_8 = true;
            if (ctrl == kTpCtrlCts || ctrl == kTpCtrlEoma || (ctrl == kTpCtrlAbort && ev.from_responder))
            {
                logical_sa = frame_da;
                logical_da = frame_sa;
                transport = CanJ1939Transport::RtsCts;
            }
            else if (ctrl == kTpCtrlAbort && frame_da != 0xFFu &&
                     open_orphans_.find(pair_key(frame_da, frame_sa)) != open_orphans_.end())
            {
                // TransferSniffer sets from_responder=false when no active session exists for an Abort;
                // attach receiver-sent orphan Aborts to the open reverse-direction (frame_da -> frame_sa) group.
                logical_sa = frame_da;
                logical_da = frame_sa;
                transport = CanJ1939Transport::RtsCts;
                abort_from_responder = true;
            }
        }

        const std::uint16_t key = pair_key(logical_sa, logical_da);
        auto it = open_orphans_.find(key);
        if (it != open_orphans_.end())
        {
            const std::int64_t limit = (it->second.transport == CanJ1939Transport::Bam) ? kBroadcastTimeoutNs : kConnLimitNs;
            if (rec.at_ns - it->second.last_at_ns > limit)
            {
                if (sink_ != nullptr)
                {
                    sink_->push_back(finalize_orphan_group(it->second, net_idx_));
                }
                open_orphans_.erase(it);
                it = open_orphans_.end();
            }
        }

        if (it == open_orphans_.end())
        {
            OpenOrphanGroup g;
            g.logical_sa = logical_sa;
            g.logical_da = logical_da;
            g.transport = transport;
            g.priority = priority;
            g.started_at_ns = rec.at_ns;
            g.last_at_ns = rec.at_ns;
            const bool within_eviction_horizon =
                !oldest_at_ns_.has_value() || (rec.at_ns <= *oldest_at_ns_ + kMaxTpWindowNs);
            g.evicted = net_has_eviction_ && seen_pairs_.find(key) == seen_pairs_.end() && within_eviction_horizon;
            it = open_orphans_.emplace(key, std::move(g)).first;
        }

        OpenOrphanGroup& group = it->second;
        group.last_at_ns = rec.at_ns;
        FrameRef fref = make_frame_ref(ev);
        if (abort_from_responder)
        {
            fref.flags |= kFrameRefFlagFromResponder;
        }
        group.frames.push_back(fref);
        if (ev.role == j1939::SniffFrameRole::OrphanData && ev.tp_seq > 0)
        {
            group.have_seq.set(ev.tp_seq);
        }
        else if (is_ctrl_8)
        {
            const std::uint32_t raw_pgn = tp_raw_pgn(rec.data.data());
            if (!group.has_pgn && j1939::Pgn{raw_pgn}.is_valid())
            {
                group.has_pgn = true;
                group.pgn = raw_pgn;
            }
            if (ctrl == kTpCtrlEoma)
            {
                group.ack_at_ns = rec.at_ns;
                group.expected_length = tp_announced_size(rec.data.data());
                group.packets_expected = rec.data[3];
                if (sink_ != nullptr)
                {
                    sink_->push_back(finalize_orphan_group(group, net_idx_));
                }
                open_orphans_.erase(it);
            }
            else if (ctrl == kTpCtrlAbort)
            {
                group.abort_reason = rec.data[1];
                if (sink_ != nullptr)
                {
                    sink_->push_back(finalize_orphan_group(group, net_idx_));
                }
                open_orphans_.erase(it);
            }
        }
    }

    void on_transfer_end(const j1939::SniffedTransfer& t)
    {
        ActiveSessionTrace trace;
        if (const auto it = active_traces_.find(t.session_id); it != active_traces_.end())
        {
            trace = std::move(it->second);
            active_traces_.erase(it);
        }
        seen_pairs_.insert(pair_key(t.source, t.destination));
        if (sink_ == nullptr)
        {
            return;
        }
        CachedTpTransfer item;
        CanJ1939Message& m = item.message;
        m.net_idx = net_idx_;
        m.transport = t.broadcast ? CanJ1939Transport::Bam : CanJ1939Transport::RtsCts;
        m.status = status_from_sniff_result(t.result);
        m.abort_reason = static_cast<std::uint8_t>(t.reason);
        m.priority = t.priority;
        m.pgn = t.pgn.value();
        m.has_pgn = true;
        m.pdu1 = t.pgn.is_pdu1();
        m.sa = t.source;
        m.da = t.destination;
        m.da_kind = t.broadcast ? CanDaKind::Global : CanDaKind::Specific;
        m.started_at_ns = t.started.time_since_epoch().count();
        m.at_ns = t.time.time_since_epoch().count();
        if (t.acknowledged_at)
        {
            m.ack_at_ns = t.acknowledged_at->time_since_epoch().count();
        }
        m.expected_length = static_cast<std::uint32_t>(t.length);
        m.packets_expected = t.packets;
        m.packets_received = t.packets_seen;
        m.conflicting_packets = t.conflicting_packets;
        m.retransmit_count = trace.retransmit_count;
        m.frame_count = static_cast<std::uint32_t>(trace.frames.size());
        if (!trace.frames.empty())
        {
            m.first_seq = trace.frames.front().seq;
            m.last_seq = trace.frames.back().seq;
        }
        if (m.status == CanJ1939MessageStatus::Complete)
        {
            m.length = static_cast<std::uint32_t>(t.data.size());
            m.data.assign(t.data.begin(), t.data.end());
        }
        else
        {
            m.length = 0;
            m.data.clear();
        }
        item.frames = std::move(trace.frames);
        sink_->push_back(std::move(item));
    }

    std::uint16_t net_idx_ = 0;
    bool net_has_eviction_ = false;
    std::optional<std::int64_t> oldest_at_ns_{};
    j1939::TransferSniffer sniffer_;
    const CanFrameRecord* current_frame_ = nullptr;
    std::vector<CachedTpTransfer>* sink_ = nullptr;
    std::unordered_map<std::uint64_t, ActiveSessionTrace> active_traces_{};
    std::unordered_map<std::uint16_t, OpenOrphanGroup> open_orphans_{};
    std::unordered_set<std::uint16_t> seen_pairs_{};
};

// ---- Per-chunk cache & 8-chunk payload LRU -----------------------------------------------------

struct ChunkKey
{
    std::uint64_t first_seq = 0;
    std::uint32_t frame_count = 0;
    std::uint32_t payload_crc32 = 0;

    [[nodiscard]] bool operator==(const ChunkKey&) const noexcept = default;
};

struct ChunkKeyHash
{
    [[nodiscard]] std::size_t operator()(const ChunkKey& k) const noexcept
    {
        const std::uint64_t h1 = can_log_splitmix64(k.first_seq);
        const std::uint64_t h2 = can_log_splitmix64((static_cast<std::uint64_t>(k.frame_count) << 32) | k.payload_crc32);
        return static_cast<std::size_t>(h1 ^ (h2 * 0x9E3779B97F4A7C15ULL));
    }
};

struct CachedChunkEntry
{
    ChunkKey key{};
    bool has_full_summary = false;
    bool entry_idle = true;
    std::int64_t min_at_ns = 0;
    std::uint64_t min_referenced_seq = 0;
    std::vector<BusCheckpoint> exit_state{};
    std::vector<CachedTpTransfer> ended_tp{};
    ChunkJ1939Summary summary{};
};

[[nodiscard]] std::uint64_t compute_min_referenced_seq(std::uint64_t chunk_first_seq,
                                                       const std::vector<CachedTpTransfer>& ended_tp,
                                                       const std::vector<BusCheckpoint>& exit_state) noexcept
{
    std::uint64_t m = chunk_first_seq;
    for (const auto& tp : ended_tp)
    {
        if (tp.message.first_seq > 0 && tp.message.first_seq < m)
        {
            m = tp.message.first_seq;
        }
    }
    for (const auto& cp : exit_state)
    {
        for (const auto& tr : cp.active_traces)
        {
            if (!tr.frames.empty() && tr.frames.front().seq < m)
            {
                m = tr.frames.front().seq;
            }
        }
        for (const auto& g : cp.open_orphans)
        {
            if (!g.frames.empty() && g.frames.front().seq < m)
            {
                m = g.frames.front().seq;
            }
        }
    }
    return m;
}

[[nodiscard]] constexpr bool gap_exceeds_tp_window(std::int64_t later_ns, std::int64_t earlier_ns) noexcept
{
    if (later_ns <= earlier_ns)
    {
        return false;
    }
    const std::uint64_t diff = static_cast<std::uint64_t>(later_ns) - static_cast<std::uint64_t>(earlier_ns);
    return diff > static_cast<std::uint64_t>(kMaxTpWindowNs);
}

} // namespace

struct J1939IndexCache::Impl
{
    mutable std::shared_mutex mutex;
    std::atomic<std::uint64_t> cached_oldest_seq{0};
    std::map<std::uint64_t, std::shared_ptr<const CachedChunkEntry>> chunks{};

    struct PayloadLruEntry
    {
        ChunkKey key{};
        std::shared_ptr<const std::vector<std::uint8_t>> payload{};
    };
    mutable std::mutex payload_mutex;
    std::list<PayloadLruEntry> payload_lru{};
    std::unordered_map<ChunkKey, std::list<PayloadLruEntry>::iterator, ChunkKeyHash> payload_map{};

    void prune_evicted(std::uint64_t oldest_seq, std::optional<std::int64_t> oldest_at_ns)
    {
        if (oldest_seq <= cached_oldest_seq.load(std::memory_order_acquire))
        {
            return;
        }
        {
            const std::unique_lock lock(mutex);
            if (oldest_seq > cached_oldest_seq.load(std::memory_order_relaxed))
            {
                // 1. Drop all evicted chunks (< oldest_seq).
                auto it = chunks.begin();
                while (it != chunks.end() && it->first < oldest_seq)
                {
                    it = chunks.erase(it);
                }

                // 2. Invalidate the eviction frontier so live-ring warm queries match cold `.canlog`
                //    replay: drop every retained cached chunk that references an evicted frame, began
                //    with non-idle buses, lies within 2 * kMaxTpWindowNs of the new oldest_at_ns, plus
                //    one boundary chunk immediately past the frontier (where an orphan inside the
                //    horizon could expire on entry).
                constexpr std::int64_t kFrontierSpanNs = 2 * kMaxTpWindowNs;
                const std::int64_t horizon_limit =
                    oldest_at_ns.has_value()
                        ? ((*oldest_at_ns <= std::numeric_limits<std::int64_t>::max() - kFrontierSpanNs)
                               ? (*oldest_at_ns + kFrontierSpanNs)
                               : std::numeric_limits<std::int64_t>::max())
                        : std::numeric_limits<std::int64_t>::max();
                bool need_boundary_guard = true;
                while (it != chunks.end())
                {
                    const CachedChunkEntry& e = *it->second;
                    const bool must_erase = (e.min_referenced_seq < oldest_seq) || !e.entry_idle ||
                                            (oldest_at_ns.has_value() && e.min_at_ns <= horizon_limit);
                    if (must_erase)
                    {
                        it = chunks.erase(it);
                        need_boundary_guard = true;
                    }
                    else if (need_boundary_guard)
                    {
                        it = chunks.erase(it);
                        need_boundary_guard = false;
                    }
                    else
                    {
                        break;
                    }
                }
                cached_oldest_seq.store(oldest_seq, std::memory_order_release);
            }
        }
        {
            const std::lock_guard lock(payload_mutex);
            for (auto it = payload_lru.begin(); it != payload_lru.end();)
            {
                if (it->key.first_seq < oldest_seq)
                {
                    payload_map.erase(it->key);
                    it = payload_lru.erase(it);
                }
                else
                {
                    ++it;
                }
            }
        }
    }

    [[nodiscard]] std::shared_ptr<const CachedChunkEntry> find_chunk(const ChunkKey& key) const
    {
        const std::shared_lock lock(mutex);
        const auto it = chunks.find(key.first_seq);
        if (it == chunks.end() || !(it->second->key == key))
        {
            return nullptr;
        }
        return it->second;
    }

    void put_chunk(std::shared_ptr<const CachedChunkEntry> entry, std::uint64_t expected_oldest_seq)
    {
        const std::unique_lock lock(mutex);
        const std::uint64_t cur_oldest = cached_oldest_seq.load(std::memory_order_relaxed);
        if (cur_oldest != expected_oldest_seq || entry->key.first_seq < cur_oldest ||
            entry->min_referenced_seq < cur_oldest)
        {
            return; // Eviction occurred concurrently while this entry was computed.
        }
        const auto it = chunks.find(entry->key.first_seq);
        if (it != chunks.end() && it->second->key == entry->key && it->second->has_full_summary &&
            !entry->has_full_summary)
        {
            return; // Never downgrade a full cached summary to checkpoint-only.
        }
        chunks[entry->key.first_seq] = std::move(entry);
    }

    [[nodiscard]] std::shared_ptr<const std::vector<std::uint8_t>> get_payload_lru(const ChunkKey& key)
    {
        const std::lock_guard lock(payload_mutex);
        const auto it = payload_map.find(key);
        if (it == payload_map.end())
        {
            return nullptr;
        }
        payload_lru.splice(payload_lru.begin(), payload_lru, it->second);
        return it->second->payload;
    }

    void put_payload_lru(const ChunkKey& key, std::shared_ptr<const std::vector<std::uint8_t>> payload)
    {
        const std::lock_guard lock(payload_mutex);
        const auto it = payload_map.find(key);
        if (it != payload_map.end())
        {
            it->second->payload = std::move(payload);
            payload_lru.splice(payload_lru.begin(), payload_lru, it->second);
            return;
        }
        if (payload_lru.size() >= kPayloadLruCapacity)
        {
            const ChunkKey victim = payload_lru.back().key;
            payload_map.erase(victim);
            payload_lru.pop_back();
        }
        payload_lru.push_front(PayloadLruEntry{key, std::move(payload)});
        payload_map[key] = payload_lru.begin();
    }

    void clear() noexcept
    {
        {
            const std::unique_lock lock(mutex);
            chunks.clear();
            cached_oldest_seq.store(0, std::memory_order_release);
        }
        {
            const std::lock_guard lock(payload_mutex);
            payload_map.clear();
            payload_lru.clear();
        }
    }
};

J1939IndexCache::J1939IndexCache() : impl_(std::make_unique<Impl>()) {}
J1939IndexCache::~J1939IndexCache() = default;
void J1939IndexCache::clear() noexcept
{
    if (impl_)
    {
        impl_->clear();
    }
}

namespace {

[[nodiscard]] ChunkKey chunk_key_of(const CanChunkHeader& hdr) noexcept
{
    return ChunkKey{hdr.first_seq, hdr.frame_count, hdr.payload_crc32};
}

template <typename GetHeaderFn, typename GetPayloadFn>
std::span<const std::uint8_t> load_chunk_payload(std::size_t ci, std::size_t cacheable_chunks, GetHeaderFn&& get_header,
                                                 GetPayloadFn&& get_payload, J1939IndexCache::Impl* cache,
                                                 std::shared_ptr<const std::vector<std::uint8_t>>& holder,
                                                 std::vector<std::uint8_t>& scratch)
{
    const CanChunkHeader& hdr = get_header(ci);
    if (cache != nullptr && ci < cacheable_chunks)
    {
        const ChunkKey key = chunk_key_of(hdr);
        if (auto hit = cache->get_payload_lru(key))
        {
            holder = std::move(hit);
            return *holder;
        }
        const std::span<const std::uint8_t> raw = get_payload(ci, scratch);
        auto owned = std::make_shared<std::vector<std::uint8_t>>(raw.begin(), raw.end());
        cache->put_payload_lru(key, owned);
        holder = std::move(owned);
        return *holder;
    }
    holder.reset();
    return get_payload(ci, scratch);
}

[[nodiscard]] std::vector<std::unique_ptr<BusReconstructor>>
make_bus_reconstructors(std::size_t net_count, const std::vector<CanNetworkSummary>& net_summaries,
                        std::optional<std::int64_t> oldest_at_ns, bool allow_eviction_mark)
{
    std::vector<std::unique_ptr<BusReconstructor>> buses;
    buses.reserve(net_count);
    for (std::size_t i = 0; i < net_count; ++i)
    {
        const bool net_evicted =
            allow_eviction_mark && i < net_summaries.size() && net_summaries[i].dropped_frames > 0;
        buses.push_back(std::make_unique<BusReconstructor>(static_cast<std::uint16_t>(i), net_evicted, oldest_at_ns));
    }
    return buses;
}

void restore_all_buses(std::vector<std::unique_ptr<BusReconstructor>>& buses, const std::vector<BusCheckpoint>& state)
{
    for (std::size_t i = 0; i < buses.size() && i < state.size(); ++i)
    {
        buses[i]->restore(state[i]);
    }
}

[[nodiscard]] std::vector<BusCheckpoint> checkpoint_all_buses(const std::vector<std::unique_ptr<BusReconstructor>>& buses)
{
    std::vector<BusCheckpoint> out;
    out.reserve(buses.size());
    for (const auto& b : buses)
    {
        out.push_back(b->checkpoint());
    }
    return out;
}

[[nodiscard]] std::optional<std::int64_t> min_pending_across_buses(const std::vector<std::unique_ptr<BusReconstructor>>& buses) noexcept
{
    std::optional<std::int64_t> earliest;
    for (const auto& b : buses)
    {
        if (const auto m = b->min_pending_at_ns())
        {
            earliest = earliest ? std::min(*earliest, *m) : *m;
        }
    }
    return earliest;
}

[[nodiscard]] std::optional<std::int64_t> min_pending_from_checkpoint(const std::vector<BusCheckpoint>& cps) noexcept
{
    std::optional<std::int64_t> earliest;
    for (const BusCheckpoint& cp : cps)
    {
        for (const auto& s : cp.sniffer.sessions)
        {
            const std::int64_t lb =
                s.broadcast ? s.last.time_since_epoch().count() : s.started.time_since_epoch().count();
            earliest = earliest ? std::min(*earliest, lb) : lb;
        }
        for (const auto& g : cp.open_orphans)
        {
            earliest = earliest ? std::min(*earliest, g.last_at_ns) : g.last_at_ns;
        }
    }
    return earliest;
}

[[nodiscard]] bool all_buses_idle(const std::vector<std::unique_ptr<BusReconstructor>>& buses) noexcept
{
    for (const auto& b : buses)
    {
        if (!b->is_idle())
        {
            return false;
        }
    }
    return true;
}

[[nodiscard]] bool all_checkpoints_idle(const std::vector<BusCheckpoint>& cps) noexcept
{
    for (const BusCheckpoint& cp : cps)
    {
        if (!cp.sniffer.sessions.empty() || !cp.open_orphans.empty())
        {
            return false;
        }
    }
    return true;
}

template <typename GetHeaderFn>
[[nodiscard]] bool has_nearby_prior_tp_chunk(std::size_t ci, GetHeaderFn&& get_header) noexcept
{
    if (ci == 0)
    {
        return false;
    }
    const std::int64_t prev_max = get_header(ci - 1).max_at_ns;
    for (std::size_t p = ci; p-- > 0;)
    {
        const CanChunkHeader& ph = get_header(p);
        if (gap_exceeds_tp_window(prev_max, ph.max_at_ns))
        {
            return false;
        }
        if (ph.frame_count > 0 && chunk_header_may_have_tp(ph))
        {
            return true;
        }
    }
    return false;
}

/// Exact context lookback to initialize `buses` at the entry of `target_ci`.
/// Stops at: (1) cached checkpoint, (2) proven quiescent gap (> kMaxTpWindowNs with no TP chunks
/// before `target_ci - 1`'s exit clock), or (3) `ci == 0`. Non-TP chunks during lookback advance
/// time in O(1) without disk reads.
template <typename GetHeaderFn, typename GetPayloadFn>
void initialize_buses_at_chunk(std::size_t target_ci, std::size_t cacheable_chunks, std::uint64_t oldest_seq,
                               const std::vector<CanNetworkSummary>& net_summaries,
                               std::optional<std::int64_t> oldest_at_ns, GetHeaderFn&& get_header,
                               GetPayloadFn&& get_payload, J1939IndexCache::Impl* cache,
                               std::vector<std::unique_ptr<BusReconstructor>>& buses,
                               std::vector<std::uint8_t>& scratch)
{
    const std::size_t net_count = buses.size();
    if (target_ci == 0)
    {
        buses = make_bus_reconstructors(net_count, net_summaries, oldest_at_ns, /*allow_eviction_mark=*/true);
        return;
    }

    // Fast path: chunk `target_ci - 1` is already cached.
    if (cache != nullptr && target_ci - 1 < cacheable_chunks)
    {
        if (auto prev = cache->find_chunk(chunk_key_of(get_header(target_ci - 1))))
        {
            buses = make_bus_reconstructors(net_count, net_summaries, oldest_at_ns, /*allow_eviction_mark=*/true);
            restore_all_buses(buses, prev->exit_state);
            return;
        }
    }

    // Anchor quiescent-gap watermark at `(target_ci - 1).max_at_ns` (the clock BEFORE entering
    // `target_ci`) so transfers active at the exit of `target_ci - 1` that time out or resolve as
    // `Incomplete` upon entering `target_ci` are never skipped across a silence gap.
    std::int64_t watermark_ns = get_header(target_ci - 1).max_at_ns;
    std::size_t start_ci = 0;
    std::shared_ptr<const CachedChunkEntry> start_entry{};
    bool hit_quiescent_gap = false;

    for (std::size_t step = 1; step <= target_ci; ++step)
    {
        const std::size_t ci = target_ci - step;
        const CanChunkHeader& hdr = get_header(ci);
        if (cache != nullptr && ci < cacheable_chunks)
        {
            if (auto hit = cache->find_chunk(chunk_key_of(hdr)))
            {
                start_ci = ci + 1;
                start_entry = std::move(hit);
                break;
            }
        }
        if (hdr.frame_count > 0 && gap_exceeds_tp_window(watermark_ns, hdr.max_at_ns))
        {
            start_ci = ci + 1;
            hit_quiescent_gap = true;
            break;
        }
        if (hdr.frame_count > 0 && chunk_header_may_have_tp(hdr))
        {
            watermark_ns = std::min(watermark_ns, hdr.min_at_ns);
        }
    }

    buses = make_bus_reconstructors(net_count, net_summaries, oldest_at_ns,
                                    /*allow_eviction_mark=*/!hit_quiescent_gap);
    if (start_entry)
    {
        restore_all_buses(buses, start_entry->exit_state);
    }

    // Replay forward [start_ci .. target_ci - 1] feeding ONLY TP frames (and skipping non-TP chunks in O(1)).
    for (std::size_t ci = start_ci; ci < target_ci; ++ci)
    {
        const CanChunkHeader& hdr = get_header(ci);
        if (hdr.frame_count == 0)
        {
            continue;
        }
        const bool entry_was_idle = all_buses_idle(buses);
        if (!chunk_header_may_have_tp(hdr))
        {
            if (!entry_was_idle)
            {
                for (auto& b : buses)
                {
                    b->advance_time(hdr.max_at_ns);
                }
            }
            if (cache != nullptr && ci < cacheable_chunks)
            {
                auto cp_entry = std::make_shared<CachedChunkEntry>();
                cp_entry->key = chunk_key_of(hdr);
                cp_entry->has_full_summary = false;
                cp_entry->entry_idle = entry_was_idle;
                cp_entry->min_at_ns = hdr.min_at_ns;
                cp_entry->exit_state = checkpoint_all_buses(buses);
                cp_entry->min_referenced_seq =
                    compute_min_referenced_seq(hdr.first_seq, cp_entry->ended_tp, cp_entry->exit_state);
                cache->put_chunk(std::move(cp_entry), oldest_seq);
            }
            continue;
        }

        std::shared_ptr<const std::vector<std::uint8_t>> holder;
        const std::span<const std::uint8_t> payload =
            load_chunk_payload(ci, cacheable_chunks, get_header, get_payload, cache, holder, scratch);
        std::size_t off = 0;
        for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
        {
            const std::uint64_t seq = hdr.first_seq + r;
            CanFrameRecord rec{};
            std::size_t next_off = 0;
            if (!decode_can_record_at(payload, off, seq, rec, next_off))
            {
                throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                         std::to_string(hdr.file_offset));
            }
            off = next_off;
            if (rec.net_idx >= buses.size())
            {
                continue;
            }
            if (!is_classic_j1939_frame(rec))
            {
                continue;
            }
            const std::uint32_t pgn = can_j1939_pgn(rec.id);
            if (is_classic_j1939_tp_pgn(pgn))
            {
                buses[rec.net_idx]->feed_tp_frame(rec);
            }
        }
        for (auto& b : buses)
        {
            b->advance_time(hdr.max_at_ns);
        }
        if (cache != nullptr && ci < cacheable_chunks)
        {
            auto cp_entry = std::make_shared<CachedChunkEntry>();
            cp_entry->key = chunk_key_of(hdr);
            cp_entry->has_full_summary = false;
            cp_entry->entry_idle = entry_was_idle;
            cp_entry->min_at_ns = hdr.min_at_ns;
            cp_entry->exit_state = checkpoint_all_buses(buses);
            cp_entry->min_referenced_seq =
                compute_min_referenced_seq(hdr.first_seq, cp_entry->ended_tp, cp_entry->exit_state);
            cache->put_chunk(std::move(cp_entry), oldest_seq);
        }
    }
}

/// Processes chunk `ci` from `buses` entry state, producing a complete `CachedChunkEntry` (summary,
/// ended TP transfers, exit checkpoints) and optionally appending matching single-frame messages to
/// `out_messages`.
template <typename GetHeaderFn, typename GetPayloadFn>
std::shared_ptr<const CachedChunkEntry>
process_chunk_full(std::size_t ci, std::size_t cacheable_chunks, std::uint64_t oldest_seq, GetHeaderFn&& get_header,
                   GetPayloadFn&& get_payload, J1939IndexCache::Impl* cache,
                   std::vector<std::unique_ptr<BusReconstructor>>& buses, const CompiledJ1939Filter* emit_filter,
                   std::vector<CanJ1939Message>* out_messages, std::vector<std::uint8_t>& scratch)
{
    const CanChunkHeader& hdr = get_header(ci);
    auto entry = std::make_shared<CachedChunkEntry>();
    entry->key = chunk_key_of(hdr);
    entry->has_full_summary = true;
    entry->entry_idle = all_buses_idle(buses);
    entry->min_at_ns = hdr.min_at_ns;

    std::vector<CachedTpTransfer> ended_tp;
    for (auto& b : buses)
    {
        b->set_sink(&ended_tp);
    }

    std::shared_ptr<const std::vector<std::uint8_t>> holder;
    const std::span<const std::uint8_t> payload =
        load_chunk_payload(ci, cacheable_chunks, get_header, get_payload, cache, holder, scratch);

    std::size_t off = 0;
    for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
    {
        const std::uint64_t seq = hdr.first_seq + r;
        CanFrameRecord rec{};
        std::size_t next_off = 0;
        if (!decode_can_record_at(payload, off, seq, rec, next_off))
        {
            for (auto& b : buses)
            {
                b->set_sink(nullptr);
            }
            throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                     std::to_string(hdr.file_offset));
        }
        off = next_off;
        if (rec.net_idx >= buses.size())
        {
            ++entry->summary.skipped_non_j1939_frames;
            continue;
        }
        if (!is_classic_j1939_frame(rec))
        {
            buses[rec.net_idx]->advance_time(rec.at_ns);
            ++entry->summary.skipped_non_j1939_frames;
            continue;
        }
        const std::uint32_t pgn = can_j1939_pgn(rec.id);
        if (is_classic_j1939_tp_pgn(pgn))
        {
            buses[rec.net_idx]->feed_tp_frame(rec);
        }
        else
        {
            buses[rec.net_idx]->advance_time(rec.at_ns);
            CanJ1939Message msg = make_single_frame_message(rec);
            entry->summary.record(msg);
            if (out_messages != nullptr && (emit_filter == nullptr || emit_filter->matches(msg)))
            {
                out_messages->push_back(std::move(msg));
            }
        }
    }

    // Advance ALL buses to the chunk's global virtual clock (`hdr.max_at_ns`) BEFORE detaching the
    // sink so silent buses share the exact same exit clock across forward, EOF, lookback, and cache.
    if (hdr.frame_count > 0)
    {
        for (auto& b : buses)
        {
            b->advance_time(hdr.max_at_ns);
        }
    }

    for (auto& b : buses)
    {
        b->set_sink(nullptr);
    }

    for (const auto& tp : ended_tp)
    {
        entry->summary.record(tp.message);
        if (out_messages != nullptr && (emit_filter == nullptr || emit_filter->matches(tp.message)))
        {
            out_messages->push_back(tp.message);
        }
    }
    entry->ended_tp = std::move(ended_tp);
    entry->exit_state = checkpoint_all_buses(buses);
    entry->min_referenced_seq = compute_min_referenced_seq(hdr.first_seq, entry->ended_tp, entry->exit_state);

    if (cache != nullptr && ci < cacheable_chunks)
    {
        cache->put_chunk(entry, oldest_seq);
    }
    return entry;
}

/// Emits matching messages from an already-cached full `CachedChunkEntry` (reading chunk payload
/// ONLY when single frames are needed by `cf`).
template <typename GetHeaderFn, typename GetPayloadFn>
void emit_from_cached_chunk(std::size_t ci, std::size_t cacheable_chunks, std::size_t net_count,
                            const CachedChunkEntry& entry, const CompiledJ1939Filter& cf, GetHeaderFn&& get_header,
                            GetPayloadFn&& get_payload, J1939IndexCache::Impl* cache,
                            std::vector<CanJ1939Message>& out_messages, std::vector<std::uint8_t>& scratch)
{
    for (const auto& tp : entry.ended_tp)
    {
        if (cf.matches(tp.message))
        {
            out_messages.push_back(tp.message);
        }
    }
    if (entry.summary.single_frame_count == 0 || !cf.wants_single_frames())
    {
        return;
    }
    const CanChunkHeader& hdr = get_header(ci);
    if (!cf.raw_header_may_match_single(hdr))
    {
        return;
    }
    std::shared_ptr<const std::vector<std::uint8_t>> holder;
    const std::span<const std::uint8_t> payload =
        load_chunk_payload(ci, cacheable_chunks, get_header, get_payload, cache, holder, scratch);
    std::size_t off = 0;
    for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
    {
        const std::uint64_t seq = hdr.first_seq + r;
        CanFrameRecord rec{};
        std::size_t next_off = 0;
        if (!decode_can_record_at(payload, off, seq, rec, next_off))
        {
            throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                     std::to_string(hdr.file_offset));
        }
        off = next_off;
        if (rec.net_idx >= net_count || !is_classic_j1939_frame(rec))
        {
            continue;
        }
        const std::uint32_t pgn = can_j1939_pgn(rec.id);
        if (is_classic_j1939_tp_pgn(pgn))
        {
            continue;
        }
        CanJ1939Message msg = make_single_frame_message(rec);
        if (cf.matches(msg))
        {
            out_messages.push_back(std::move(msg));
        }
    }
}

[[nodiscard]] bool passes_cursor(const CanJ1939Message& m, const CanJ1939MessagesRequest& req) noexcept
{
    if (req.after_at_ns && req.after_seq)
    {
        if (!message_key_less(*req.after_at_ns, *req.after_seq, m.at_ns, m.first_seq))
        {
            return false;
        }
    }
    else if (req.after_at_ns)
    {
        if (m.at_ns <= *req.after_at_ns)
        {
            return false;
        }
    }
    else if (req.after_seq)
    {
        if (m.first_seq <= *req.after_seq)
        {
            return false;
        }
    }

    if (req.before_at_ns && req.before_seq)
    {
        if (!message_key_less(m.at_ns, m.first_seq, *req.before_at_ns, *req.before_seq))
        {
            return false;
        }
    }
    else if (req.before_at_ns)
    {
        if (m.at_ns >= *req.before_at_ns)
        {
            return false;
        }
    }
    else if (req.before_seq)
    {
        if (m.first_seq >= *req.before_seq)
        {
            return false;
        }
    }
    return true;
}

void collect_eof_matching(const std::vector<std::unique_ptr<BusReconstructor>>& buses, const CompiledJ1939Filter& cf,
                          const CanJ1939MessagesRequest& req, std::vector<CanJ1939Message>& out)
{
    std::vector<CachedTpTransfer> eof_items;
    for (const auto& b : buses)
    {
        b->collect_eof_messages(eof_items);
    }
    for (auto& item : eof_items)
    {
        if (cf.matches(item.message) && passes_cursor(item.message, req))
        {
            out.push_back(std::move(item.message));
        }
    }
}

void collect_eof_matching_from_checkpoint(const std::vector<BusCheckpoint>& cps,
                                          const std::vector<CanNetworkSummary>& net_summaries,
                                          std::optional<std::int64_t> oldest_at_ns, const CompiledJ1939Filter& cf,
                                          const CanJ1939MessagesRequest& req, std::vector<CanJ1939Message>& out)
{
    auto buses = make_bus_reconstructors(cps.size(), net_summaries, oldest_at_ns, /*allow_eviction_mark=*/true);
    restore_all_buses(buses, cps);
    collect_eof_matching(buses, cf, req, out);
}

/// Dynamic TP-only continuation starting at `start_ci` (`start_ci < chunk_count`) to resolve all
/// pending TP transfers / open orphan groups that may still settle with `at_ns <= max_at_bound`
/// (including multi-second `CTS(0)`-held RTS/CTS and quiet-gap `TimedOut`/`Incomplete`/`Orphan`
/// transfers). Uses O(1) cache hits and O(1) `advance_time` on non-TP chunks without reading
/// non-TP payloads or mutating `scanned_chunks`.
template <typename GetHeaderFn, typename GetPayloadFn>
void resolve_pending_past_bound(std::size_t start_ci, std::size_t chunk_count, std::size_t cacheable_chunks,
                                const std::vector<CanNetworkSummary>& net_summaries,
                                std::optional<std::int64_t> oldest_at_ns, std::optional<std::int64_t> max_at_bound,
                                GetHeaderFn&& get_header, GetPayloadFn&& get_payload, J1939IndexCache::Impl* cache,
                                std::vector<std::unique_ptr<BusReconstructor>>& buses, bool& buses_synced,
                                std::vector<BusCheckpoint>& current_exit_cp, bool& has_current_exit_cp,
                                const CompiledJ1939Filter& cf, const CanJ1939MessagesRequest& req,
                                std::vector<CanJ1939Message>& out, std::vector<std::uint8_t>& scratch)
{
    auto pending_can_settle_in_bound = [&]() -> bool {
        const std::optional<std::int64_t> lb =
            buses_synced ? min_pending_across_buses(buses)
                         : (has_current_exit_cp ? min_pending_from_checkpoint(current_exit_cp) : std::nullopt);
        if (!lb.has_value())
        {
            return false;
        }
        return !max_at_bound.has_value() || (*lb <= *max_at_bound);
    };

    if (!pending_can_settle_in_bound())
    {
        return;
    }

    std::vector<CachedTpTransfer> ended_tp;
    for (std::size_t ci = start_ci; ci < chunk_count; ++ci)
    {
        const CanChunkHeader& hdr = get_header(ci);
        std::shared_ptr<const CachedChunkEntry> cached;
        if (cache != nullptr && ci < cacheable_chunks)
        {
            cached = cache->find_chunk(chunk_key_of(hdr));
        }

        if (cached && cached->has_full_summary)
        {
            for (const auto& tp : cached->ended_tp)
            {
                if (cf.matches(tp.message) && passes_cursor(tp.message, req))
                {
                    out.push_back(tp.message);
                }
            }
            current_exit_cp = cached->exit_state;
            has_current_exit_cp = true;
            buses_synced = false;
        }
        else
        {
            if (!buses_synced)
            {
                buses = make_bus_reconstructors(current_exit_cp.size(), net_summaries, oldest_at_ns,
                                                /*allow_eviction_mark=*/true);
                restore_all_buses(buses, current_exit_cp);
                buses_synced = true;
            }
            ended_tp.clear();
            for (auto& b : buses)
            {
                b->set_sink(&ended_tp);
            }
            if (hdr.frame_count > 0 && chunk_header_may_have_tp(hdr))
            {
                std::shared_ptr<const std::vector<std::uint8_t>> holder;
                const std::span<const std::uint8_t> payload =
                    load_chunk_payload(ci, cacheable_chunks, get_header, get_payload, cache, holder, scratch);
                std::size_t off = 0;
                for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
                {
                    const std::uint64_t seq = hdr.first_seq + r;
                    CanFrameRecord rec{};
                    std::size_t next_off = 0;
                    if (!decode_can_record_at(payload, off, seq, rec, next_off))
                    {
                        for (auto& b : buses)
                        {
                            b->set_sink(nullptr);
                        }
                        throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                                 std::to_string(hdr.file_offset));
                    }
                    off = next_off;
                    if (rec.net_idx >= buses.size() || !is_classic_j1939_frame(rec))
                    {
                        continue;
                    }
                    const std::uint32_t pgn = can_j1939_pgn(rec.id);
                    if (is_classic_j1939_tp_pgn(pgn))
                    {
                        buses[rec.net_idx]->feed_tp_frame(rec);
                    }
                }
            }
            if (hdr.frame_count > 0)
            {
                for (auto& b : buses)
                {
                    b->advance_time(hdr.max_at_ns);
                }
            }
            for (auto& b : buses)
            {
                b->set_sink(nullptr);
            }
            for (auto& tp : ended_tp)
            {
                if (cf.matches(tp.message) && passes_cursor(tp.message, req))
                {
                    out.push_back(std::move(tp.message));
                }
            }
            current_exit_cp = checkpoint_all_buses(buses);
            has_current_exit_cp = true;
        }

        if (ci == chunk_count - 1)
        {
            if (buses_synced)
            {
                collect_eof_matching(buses, cf, req, out);
            }
            else if (has_current_exit_cp)
            {
                collect_eof_matching_from_checkpoint(current_exit_cp, net_summaries, oldest_at_ns, cf, req, out);
            }
            break;
        }

        if (!pending_can_settle_in_bound())
        {
            break;
        }
    }
}

// ---- Shared reconstruction query engine (live CanRingLog == offline CanLogFileReader) ----------

template <typename GetHeaderFn, typename GetPayloadFn>
CanJ1939MessagesResult run_j1939_messages_engine(const CanRetention& retention,
                                                 const std::vector<std::string>& networks,
                                                 const std::vector<CanNetworkSummary>& net_summaries,
                                                 std::size_t chunk_count, std::size_t cacheable_chunks,
                                                 GetHeaderFn&& get_header, GetPayloadFn&& get_payload,
                                                 const CanJ1939MessagesRequest& req, J1939IndexCache* cache_opt)
{
    CanJ1939MessagesResult res;
    res.retention = retention;
    res.can_networks = networks;

    const bool zero_probe = req.zero_limit_probe;
    std::uint32_t limit = 0;
    if (!zero_probe)
    {
        limit = req.allow_unbounded
                    ? (req.limit == 0 ? kDefaultCanQueryLimit : req.limit)
                    : (req.limit == 0 ? kDefaultCanQueryLimit : std::min(req.limit, kMaxCanQueryLimit));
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

    const CompiledJ1939Filter cf = CompiledJ1939Filter::compile(req.filter, networks);
    if (cf.impossible)
    {
        return res;
    }

    if (retention.dropped_frames > 0)
    {
        if (retention.retained_frames == 0)
        {
            if ((req.after_seq && *req.after_seq < retention.total_frames) || req.before_seq || req.filter.from_ns ||
                req.after_at_ns || req.before_at_ns)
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
            if (req.after_at_ns && retention.oldest_at_ns && *req.after_at_ns < *retention.oldest_at_ns)
            {
                res.requested_evicted = true;
            }
        }
    }

    if (chunk_count == 0 || retention.retained_frames == 0)
    {
        return res;
    }

    J1939IndexCache::Impl* cache = cache_opt != nullptr ? &cache_opt->impl() : nullptr;
    if (cache != nullptr)
    {
        cache->prune_evicted(retention.oldest_seq, retention.oldest_at_ns);
    }

    // Effective time bounds for chunk range narrowing:
    // - `min_settle_bound`: earliest `hdr.max_at_ns` where a matching message can settle (every
    //   message settled in chunk `ci` satisfies `m.at_ns <= m.ack_at_ns.value_or(m.at_ns) <= hdr.max_at_ns`).
    // - `max_at_bound`: latest `m.at_ns` (and `m.started_at_ns`) of any matching message (matching
    //   `to_ns` on either `at_ns` or `ack_at_ns` implies `m.at_ns <= to_ns`, and `before_at_ns`
    //   bounds the `(at_ns, first_seq)` cursor directly).
    // Note: `cf.from_ns > req.before_at_ns` is valid during backward pagination across RTS/CTS
    // transfers whose `at_ns <= before_at_ns < from_ns <= ack_at_ns`.
    std::optional<std::int64_t> min_settle_bound = cf.from_ns;
    if (req.after_at_ns)
    {
        min_settle_bound = min_settle_bound ? std::max(*min_settle_bound, *req.after_at_ns) : *req.after_at_ns;
    }
    std::optional<std::int64_t> max_at_bound = cf.to_ns;
    if (req.before_at_ns)
    {
        max_at_bound = max_at_bound ? std::min(*max_at_bound, *req.before_at_ns) : *req.before_at_ns;
    }
    if (req.after_at_ns && max_at_bound && *req.after_at_ns > *max_at_bound)
    {
        return res;
    }
    if (req.after_at_ns && req.before_at_ns && *req.after_at_ns == *req.before_at_ns && req.after_seq &&
        req.before_seq && *req.after_seq >= *req.before_seq)
    {
        return res;
    }

    // Earliest chunk that can settle a message passing `min_settle_bound` and `(after_at_ns, after_seq)`.
    // Every message settled inside chunk `ci` satisfies `(m.at_ns, m.first_seq) <= (hdr.max_at_ns, hdr.last_seq())`
    // and `m.ack_at_ns.value_or(m.at_ns) <= hdr.max_at_ns`.
    const bool use_after_seq = req.after_at_ns.has_value() && req.after_seq.has_value() &&
                               (!cf.from_ns.has_value() || *req.after_at_ns >= *cf.from_ns);
    std::size_t first_ci = 0;
    if (min_settle_bound)
    {
        std::size_t lo = 0;
        std::size_t hi = chunk_count;
        while (lo < hi)
        {
            const std::size_t mid = lo + (hi - lo) / 2;
            const CanChunkHeader& mhdr = get_header(mid);
            const bool strictly_before =
                (mhdr.max_at_ns < *min_settle_bound) ||
                (use_after_seq && mhdr.max_at_ns == *min_settle_bound && mhdr.last_seq() <= *req.after_seq);
            if (strictly_before)
            {
                lo = mid + 1;
            }
            else
            {
                hi = mid;
            }
        }
        first_ci = lo;
        if (first_ci >= chunk_count)
        {
            return res;
        }
    }

    // Latest core chunk that can contain a frame (or start a TP transfer) passing `max_at_bound`
    // and `(before_at_ns, before_seq)`. Any TP transfer started in `<= core_last_ci` that settles in
    // `> core_last_ci` is resolved dynamically via `resolve_pending_past_bound` (no fixed +1500ms cap).
    const bool use_before_seq = req.before_at_ns.has_value() && req.before_seq.has_value() &&
                                (!cf.to_ns.has_value() || *req.before_at_ns <= *cf.to_ns);
    std::size_t core_last_ci = chunk_count - 1;
    std::vector<std::uint8_t> scratch;
    if (max_at_bound)
    {
        std::size_t lo = first_ci;
        std::size_t hi = chunk_count;
        while (lo < hi)
        {
            const std::size_t mid = lo + (hi - lo) / 2;
            const CanChunkHeader& mhdr = get_header(mid);
            const bool in_bound =
                (mhdr.min_at_ns < *max_at_bound) ||
                (mhdr.min_at_ns == *max_at_bound && (!use_before_seq || mhdr.first_seq < *req.before_seq));
            if (in_bound)
            {
                lo = mid + 1;
            }
            else
            {
                hi = mid;
            }
        }
        if (lo <= first_ci)
        {
            // No chunk >= first_ci starts within `max_at_bound`, EXCEPT a TP transfer started in
            // `< first_ci` could still time out / resolve inside `[min_at_bound, max_at_bound]` when
            // entering `first_ci` across a silence gap!
            if (first_ci > 0 && has_nearby_prior_tp_chunk(first_ci, get_header))
            {
                std::vector<std::unique_ptr<BusReconstructor>> buses(networks.size());
                initialize_buses_at_chunk(first_ci, cacheable_chunks, retention.oldest_seq, net_summaries,
                                          retention.oldest_at_ns, get_header, get_payload, cache, buses, scratch);
                bool buses_synced = true;
                std::vector<BusCheckpoint> exit_cp = checkpoint_all_buses(buses);
                bool has_exit_cp = true;
                std::vector<CanJ1939Message> gap_items;
                resolve_pending_past_bound(first_ci, chunk_count, cacheable_chunks, net_summaries,
                                           retention.oldest_at_ns, max_at_bound, get_header, get_payload, cache, buses,
                                           buses_synced, exit_cp, has_exit_cp, cf, req, gap_items, scratch);
                std::sort(gap_items.begin(), gap_items.end(), message_less);
                if (zero_probe)
                {
                    res.has_more = !gap_items.empty();
                    return res;
                }
                if (gap_items.size() > limit)
                {
                    if (req.direction == CanScanDirection::Forward)
                    {
                        gap_items.resize(limit);
                    }
                    else
                    {
                        gap_items.erase(gap_items.begin(), gap_items.end() - static_cast<std::ptrdiff_t>(limit));
                    }
                    res.has_more = true;
                }
                res.items = std::move(gap_items);
                if (res.has_more && !res.items.empty())
                {
                    const auto& edge = (req.direction == CanScanDirection::Forward) ? res.items.back() : res.items.front();
                    res.cursor_at_ns = edge.at_ns;
                    res.cursor_seq = edge.first_seq;
                }
            }
            return res;
        }
        core_last_ci = lo - 1;
    }

    res.total_chunks_in_range = static_cast<std::uint32_t>(core_last_ci - first_ci + 1);

    if (req.direction == CanScanDirection::Forward)
    {
        std::vector<std::unique_ptr<BusReconstructor>> buses;
        bool buses_synced = false;
        std::vector<BusCheckpoint> current_exit_cp;
        bool has_current_exit_cp = false;

        std::vector<CanJ1939Message> candidates;
        std::vector<CanJ1939Message> chunk_msgs;
        std::size_t last_processed_ci = first_ci;
        bool processed_any = false;
        bool stopped_early_limit = false;
        bool stopped_scan_limit = false;

        auto current_pending_lb = [&]() -> std::optional<std::int64_t> {
            return buses_synced ? min_pending_across_buses(buses)
                                : (has_current_exit_cp ? min_pending_from_checkpoint(current_exit_cp) : std::nullopt);
        };

        for (std::size_t ci = first_ci; ci <= core_last_ci; ++ci)
        {
            const CanChunkHeader& hdr = get_header(ci);
            std::shared_ptr<const CachedChunkEntry> cached;
            if (cache != nullptr && ci < cacheable_chunks)
            {
                cached = cache->find_chunk(chunk_key_of(hdr));
            }

            // Fast O(1) skip when full chunk summary is already cached and cannot match filter/cursor.
            const bool cached_skip =
                cached && cached->has_full_summary &&
                (!cf.summary_may_match(cached->summary) ||
                 (req.after_at_ns && cached->summary.max_msg_at_ns < *req.after_at_ns) ||
                 (max_at_bound && cached->summary.min_msg_at_ns > *max_at_bound));
            if (cached_skip)
            {
                ++res.skipped_chunks;
                current_exit_cp = cached->exit_state;
                has_current_exit_cp = true;
                buses_synced = false;
                last_processed_ci = ci;
                processed_any = true;

                if (ci == chunk_count - 1)
                {
                    collect_eof_matching_from_checkpoint(current_exit_cp, net_summaries, retention.oldest_at_ns, cf, req,
                                                         candidates);
                }
                continue;
            }

            // Fast O(1) cold skip when the chunk has no TP frames, buses are guaranteed idle entering
            // `ci`, and the raw chunk header Bloom/SA/net/time filters cannot match any single frame.
            if (!(cached && cached->has_full_summary) && !chunk_header_may_have_tp(hdr) &&
                !cf.raw_header_may_match_single(hdr))
            {
                const bool entry_idle = buses_synced
                                            ? all_buses_idle(buses)
                                            : (has_current_exit_cp ? all_checkpoints_idle(current_exit_cp)
                                                                   : !has_nearby_prior_tp_chunk(ci, get_header));
                if (entry_idle)
                {
                    ++res.skipped_chunks;
                    last_processed_ci = ci;
                    processed_any = true;
                    continue;
                }
            }

            if (scan_limit && res.scanned_chunks >= *scan_limit)
            {
                // Only stop for `scan_limit` once we can strictly advance the cursor without dropping
                // any active pending TP transfer: either at least 1 candidate sits strictly before
                // `pending_lb`, or no TP transfer is pending at `last_processed_ci` (so empty-page
                // cursor `(lhdr.max_at_ns, lhdr.last_seq())` strictly advances past `after`).
                const std::optional<std::int64_t> pending_lb = current_pending_lb();
                bool has_safe_candidate = false;
                for (const auto& m : candidates)
                {
                    if (!pending_lb.has_value() || m.at_ns < *pending_lb)
                    {
                        has_safe_candidate = true;
                        break;
                    }
                }
                if (has_safe_candidate || (!pending_lb.has_value() && processed_any))
                {
                    stopped_scan_limit = true;
                    res.scan_limited = true;
                    res.has_more = true;
                    break;
                }
            }
            ++res.scanned_chunks;

            chunk_msgs.clear();
            if (cached && cached->has_full_summary)
            {
                res.skipped_non_j1939_frames += cached->summary.skipped_non_j1939_frames;
                emit_from_cached_chunk(ci, cacheable_chunks, networks.size(), *cached, cf, get_header, get_payload, cache,
                                       chunk_msgs, scratch);
                current_exit_cp = cached->exit_state;
                has_current_exit_cp = true;
                buses_synced = false;
            }
            else
            {
                if (!buses_synced)
                {
                    if (has_current_exit_cp)
                    {
                        buses = make_bus_reconstructors(networks.size(), net_summaries, retention.oldest_at_ns,
                                                        /*allow_eviction_mark=*/true);
                        restore_all_buses(buses, current_exit_cp);
                    }
                    else
                    {
                        buses.resize(networks.size());
                        initialize_buses_at_chunk(ci, cacheable_chunks, retention.oldest_seq, net_summaries,
                                                  retention.oldest_at_ns, get_header, get_payload, cache, buses, scratch);
                    }
                    buses_synced = true;
                }
                const auto entry = process_chunk_full(ci, cacheable_chunks, retention.oldest_seq, get_header, get_payload,
                                                      cache, buses, &cf, &chunk_msgs, scratch);
                res.skipped_non_j1939_frames += entry->summary.skipped_non_j1939_frames;
                current_exit_cp = entry->exit_state;
                has_current_exit_cp = true;
            }

            for (auto& m : chunk_msgs)
            {
                if (passes_cursor(m, req))
                {
                    candidates.push_back(std::move(m));
                }
            }
            last_processed_ci = ci;
            processed_any = true;

            if (ci == chunk_count - 1)
            {
                if (buses_synced)
                {
                    collect_eof_matching(buses, cf, req, candidates);
                }
                else if (has_current_exit_cp)
                {
                    collect_eof_matching_from_checkpoint(current_exit_cp, net_summaries, retention.oldest_at_ns, cf, req,
                                                         candidates);
                }
                break;
            }

            // Early-stop safety check: stop as soon as we have > limit candidates AND no future
            // chunk or active session can produce a message earlier than the `limit`-th candidate.
            if (candidates.size() > limit)
            {
                if (zero_probe)
                {
                    stopped_early_limit = true;
                    res.has_more = true;
                    break;
                }
                std::sort(candidates.begin(), candidates.end(), message_less);
                const std::int64_t nth_at_ns = candidates[limit - 1].at_ns;
                const std::int64_t next_min_at_ns = get_header(ci + 1).min_at_ns;
                const std::optional<std::int64_t> pending_lb = current_pending_lb();
                const bool pending_safe = !pending_lb.has_value() || (*pending_lb > nth_at_ns);
                if (next_min_at_ns > nth_at_ns && pending_safe)
                {
                    stopped_early_limit = true;
                    res.has_more = true;
                    break;
                }
            }
        }

        if (stopped_scan_limit)
        {
            // Hold back any candidate with `at_ns >= *pending_lb` so an active TP transfer that
            // settles earlier in a later chunk is never skipped by advancing the cursor past it.
            const std::optional<std::int64_t> pending_lb = current_pending_lb();
            if (pending_lb.has_value())
            {
                candidates.erase(
                    std::remove_if(candidates.begin(), candidates.end(),
                                   [&](const CanJ1939Message& m) { return m.at_ns >= *pending_lb; }),
                    candidates.end());
            }
        }
        else if (!stopped_early_limit && core_last_ci + 1 < chunk_count)
        {
            // Dynamically resolve any pending TP transfers / open orphans started in <= core_last_ci
            // that settle in later chunks with `at_ns <= max_at_bound` (even > 1500ms later via CTS(0)).
            resolve_pending_past_bound(core_last_ci + 1, chunk_count, cacheable_chunks, net_summaries,
                                       retention.oldest_at_ns, max_at_bound, get_header, get_payload, cache, buses,
                                       buses_synced, current_exit_cp, has_current_exit_cp, cf, req, candidates, scratch);
        }

        std::sort(candidates.begin(), candidates.end(), message_less);
        if (candidates.size() > limit)
        {
            candidates.resize(limit);
            res.has_more = true;
        }
        res.items = std::move(candidates);
        if (res.has_more && !zero_probe)
        {
            if (!res.items.empty())
            {
                res.cursor_at_ns = res.items.back().at_ns;
                res.cursor_seq = res.items.back().first_seq;
            }
            else if (stopped_scan_limit && processed_any)
            {
                const CanChunkHeader& lhdr = get_header(last_processed_ci);
                res.cursor_at_ns = lhdr.max_at_ns;
                res.cursor_seq = lhdr.last_seq();
            }
        }
        return res;
    }

    // ---- Backward scan (newest -> oldest, returning ascending `(at_ns, first_seq)`) -------------
    std::vector<CanJ1939Message> collected;
    std::vector<CanJ1939Message> chunk_msgs;
    std::size_t win_end = core_last_ci;
    std::size_t step_chunks = 1;
    bool more_before_window = false;
    bool stopped_scan_limit = false;
    std::size_t earliest_scanned_ci = core_last_ci;
    bool scanned_any_window = false;

    while (true)
    {
        if (scan_limit && res.scanned_chunks >= *scan_limit)
        {
            stopped_scan_limit = true;
            res.scan_limited = true;
            res.has_more = true;
            break;
        }

        const std::size_t budget_left =
            scan_limit ? static_cast<std::size_t>(*scan_limit - res.scanned_chunks) : step_chunks;
        const std::size_t eff_step = std::max<std::size_t>(1, std::min(step_chunks, budget_left));
        const std::size_t win_start = (win_end >= first_ci + eff_step - 1) ? (win_end - (eff_step - 1)) : first_ci;

        std::vector<std::unique_ptr<BusReconstructor>> buses;
        bool buses_synced = false;
        std::vector<BusCheckpoint> current_exit_cp;
        bool has_current_exit_cp = false;

        // Sweep forward atomically inside the small backward window [win_start .. win_end].
        for (std::size_t ci = win_start; ci <= win_end; ++ci)
        {
            const CanChunkHeader& hdr = get_header(ci);
            std::shared_ptr<const CachedChunkEntry> cached;
            if (cache != nullptr && ci < cacheable_chunks)
            {
                cached = cache->find_chunk(chunk_key_of(hdr));
            }

            const bool cached_skip =
                cached && cached->has_full_summary &&
                (!cf.summary_may_match(cached->summary) ||
                 (req.after_at_ns && cached->summary.max_msg_at_ns < *req.after_at_ns) ||
                 (max_at_bound && cached->summary.min_msg_at_ns > *max_at_bound));
            if (cached_skip)
            {
                ++res.skipped_chunks;
                current_exit_cp = cached->exit_state;
                has_current_exit_cp = true;
                buses_synced = false;
                if (ci == chunk_count - 1)
                {
                    collect_eof_matching_from_checkpoint(current_exit_cp, net_summaries, retention.oldest_at_ns, cf, req,
                                                         collected);
                }
                continue;
            }

            if (!(cached && cached->has_full_summary) && !chunk_header_may_have_tp(hdr) &&
                !cf.raw_header_may_match_single(hdr))
            {
                const bool entry_idle = buses_synced
                                            ? all_buses_idle(buses)
                                            : (has_current_exit_cp ? all_checkpoints_idle(current_exit_cp)
                                                                   : !has_nearby_prior_tp_chunk(ci, get_header));
                if (entry_idle)
                {
                    ++res.skipped_chunks;
                    continue;
                }
            }

            ++res.scanned_chunks;

            chunk_msgs.clear();
            if (cached && cached->has_full_summary)
            {
                res.skipped_non_j1939_frames += cached->summary.skipped_non_j1939_frames;
                emit_from_cached_chunk(ci, cacheable_chunks, networks.size(), *cached, cf, get_header, get_payload, cache,
                                       chunk_msgs, scratch);
                current_exit_cp = cached->exit_state;
                has_current_exit_cp = true;
                buses_synced = false;
            }
            else
            {
                if (!buses_synced)
                {
                    if (has_current_exit_cp)
                    {
                        buses = make_bus_reconstructors(networks.size(), net_summaries, retention.oldest_at_ns,
                                                        /*allow_eviction_mark=*/true);
                        restore_all_buses(buses, current_exit_cp);
                    }
                    else
                    {
                        buses.resize(networks.size());
                        initialize_buses_at_chunk(ci, cacheable_chunks, retention.oldest_seq, net_summaries,
                                                  retention.oldest_at_ns, get_header, get_payload, cache, buses, scratch);
                    }
                    buses_synced = true;
                }
                const auto entry = process_chunk_full(ci, cacheable_chunks, retention.oldest_seq, get_header, get_payload,
                                                      cache, buses, &cf, &chunk_msgs, scratch);
                res.skipped_non_j1939_frames += entry->summary.skipped_non_j1939_frames;
                current_exit_cp = entry->exit_state;
                has_current_exit_cp = true;
            }

            for (auto& m : chunk_msgs)
            {
                if (passes_cursor(m, req))
                {
                    collected.push_back(std::move(m));
                }
            }

            if (ci == chunk_count - 1)
            {
                if (buses_synced)
                {
                    collect_eof_matching(buses, cf, req, collected);
                }
                else if (has_current_exit_cp)
                {
                    collect_eof_matching_from_checkpoint(current_exit_cp, net_summaries, retention.oldest_at_ns, cf, req,
                                                         collected);
                }
            }
        }

        // On the initial window ending at `core_last_ci < chunk_count - 1`, dynamically resolve any
        // TP transfers started in `<= core_last_ci` whose EOMA/timeout/orphan settles in `> core_last_ci`.
        if (win_end == core_last_ci && core_last_ci + 1 < chunk_count)
        {
            if (buses_synced || has_current_exit_cp)
            {
                resolve_pending_past_bound(core_last_ci + 1, chunk_count, cacheable_chunks, net_summaries,
                                           retention.oldest_at_ns, max_at_bound, get_header, get_payload, cache, buses,
                                           buses_synced, current_exit_cp, has_current_exit_cp, cf, req, collected,
                                           scratch);
            }
        }

        earliest_scanned_ci = win_start;
        scanned_any_window = true;

        // Check if we already have > limit matching messages AND earlier chunks cannot overtake
        // the `limit`-th newest message.
        if (collected.size() > limit)
        {
            if (zero_probe)
            {
                more_before_window = true;
                break;
            }
            std::sort(collected.begin(), collected.end(), message_less);
            const std::size_t keep_start = collected.size() - limit;
            const auto& oldest_kept = collected[keep_start];
            if (win_start == first_ci ||
                message_key_less(get_header(win_start - 1).max_at_ns, get_header(win_start - 1).last_seq(),
                                 oldest_kept.at_ns, oldest_kept.first_seq))
            {
                more_before_window = true;
                break;
            }
        }

        if (win_start == first_ci)
        {
            break;
        }
        win_end = win_start - 1;
        step_chunks = std::min<std::size_t>(step_chunks * 2, 8);
    }

    // If backward scanning stopped due to `scan_limit` before reaching `first_ci`, hold back any
    // collected message with `(at_ns, first_seq) <= (prev_hdr.max_at_ns, prev_hdr.last_seq())` so
    // the returned cursor NEVER leaps backward past unscanned messages in `earliest_scanned_ci - 1`.
    if (stopped_scan_limit && scanned_any_window && earliest_scanned_ci > first_ci)
    {
        const CanChunkHeader& prev_hdr = get_header(earliest_scanned_ci - 1);
        const std::int64_t prev_max_at = prev_hdr.max_at_ns;
        const std::uint64_t prev_last_seq = prev_hdr.last_seq();
        collected.erase(std::remove_if(collected.begin(), collected.end(),
                                       [&](const CanJ1939Message& m) {
                                           return !message_key_less(prev_max_at, prev_last_seq, m.at_ns, m.first_seq);
                                       }),
                        collected.end());
    }

    std::sort(collected.begin(), collected.end(), message_less);
    if (collected.size() > limit)
    {
        collected.erase(collected.begin(), collected.end() - static_cast<std::ptrdiff_t>(limit));
        res.has_more = true;
    }
    else if (more_before_window)
    {
        res.has_more = true;
    }
    res.items = std::move(collected);
    if (res.has_more && !zero_probe)
    {
        if (!res.items.empty())
        {
            res.cursor_at_ns = res.items.front().at_ns;
            res.cursor_seq = res.items.front().first_seq;
        }
        else if (stopped_scan_limit && scanned_any_window && earliest_scanned_ci > first_ci)
        {
            const CanChunkHeader& prev_hdr = get_header(earliest_scanned_ci - 1);
            res.cursor_at_ns = prev_hdr.max_at_ns;
            res.cursor_seq = prev_hdr.last_seq() + 1;
        }
    }
    return res;
}

// ---- Shared detail lookup engine ---------------------------------------------------------------

template <typename GetHeaderFn, typename GetPayloadFn>
bool read_frame_by_seq(std::uint64_t target_seq, std::size_t chunk_count, std::size_t cacheable_chunks,
                       GetHeaderFn&& get_header, GetPayloadFn&& get_payload, J1939IndexCache::Impl* cache,
                       CanFrameRecord& out, std::vector<std::uint8_t>& scratch)
{
    std::size_t lo = 0;
    std::size_t hi = chunk_count;
    while (lo < hi)
    {
        const std::size_t mid = lo + (hi - lo) / 2;
        if (get_header(mid).last_seq() < target_seq)
        {
            lo = mid + 1;
        }
        else
        {
            hi = mid;
        }
    }
    if (lo >= chunk_count)
    {
        return false;
    }
    const CanChunkHeader& hdr = get_header(lo);
    if (target_seq < hdr.first_seq || target_seq > hdr.last_seq())
    {
        return false;
    }
    std::shared_ptr<const std::vector<std::uint8_t>> holder;
    const std::span<const std::uint8_t> payload =
        load_chunk_payload(lo, cacheable_chunks, get_header, get_payload, cache, holder, scratch);
    std::size_t off = 0;
    for (std::uint32_t r = 0; r < hdr.frame_count; ++r)
    {
        const std::uint64_t seq = hdr.first_seq + r;
        CanFrameRecord rec{};
        std::size_t next_off = 0;
        if (!decode_can_record_at(payload, off, seq, rec, next_off))
        {
            throw std::runtime_error("corrupt CAN log frame record in chunk at offset " +
                                     std::to_string(hdr.file_offset));
        }
        off = next_off;
        if (seq == target_seq)
        {
            out = rec;
            return true;
        }
    }
    return false;
}

template <typename GetHeaderFn, typename GetPayloadFn>
CanJ1939MessageDetailResult run_j1939_message_detail_engine(const CanRetention& retention,
                                                            const std::vector<std::string>& networks,
                                                            const std::vector<CanNetworkSummary>& net_summaries,
                                                            std::size_t chunk_count, std::size_t cacheable_chunks,
                                                            GetHeaderFn&& get_header, GetPayloadFn&& get_payload,
                                                            std::uint64_t first_seq, J1939IndexCache* cache_opt)
{
    CanJ1939MessageDetailResult res;
    res.retention = retention;
    res.can_networks = networks;
    if (first_seq == 0)
    {
        return res;
    }
    if (chunk_count == 0 || retention.retained_frames == 0)
    {
        if (retention.dropped_frames > 0 && first_seq <= retention.total_frames)
        {
            res.evicted = true;
        }
        return res;
    }
    if (first_seq < retention.oldest_seq)
    {
        res.evicted = retention.dropped_frames > 0;
        return res;
    }
    if (first_seq > retention.latest_seq)
    {
        return res;
    }

    J1939IndexCache::Impl* cache = cache_opt != nullptr ? &cache_opt->impl() : nullptr;
    if (cache != nullptr)
    {
        cache->prune_evicted(retention.oldest_seq, retention.oldest_at_ns);
    }

    // Binary search for chunk ci0 containing first_seq.
    std::size_t lo = 0;
    std::size_t hi = chunk_count;
    while (lo < hi)
    {
        const std::size_t mid = lo + (hi - lo) / 2;
        if (get_header(mid).last_seq() < first_seq)
        {
            lo = mid + 1;
        }
        else
        {
            hi = mid;
        }
    }
    if (lo >= chunk_count || get_header(lo).first_seq > first_seq)
    {
        return res;
    }
    const std::size_t ci0 = lo;

    std::vector<std::uint8_t> scratch;
    CanFrameRecord rec0{};
    if (!read_frame_by_seq(first_seq, chunk_count, cacheable_chunks, get_header, get_payload, cache, rec0, scratch))
    {
        return res;
    }
    if (!is_classic_j1939_frame(rec0) || rec0.net_idx >= networks.size())
    {
        return res;
    }

    const std::uint32_t pgn0 = can_j1939_pgn(rec0.id);
    if (!is_classic_j1939_tp_pgn(pgn0))
    {
        res.found = true;
        res.message = make_single_frame_message(rec0);
        CanJ1939ConstituentFrame cf;
        cf.frame = rec0;
        cf.role = CanJ1939FrameRole::Single;
        res.frames.push_back(cf);
        return res;
    }

    // TP message detail: initialize buses at ci0 via exact lookback and scan forward until the
    // message anchored at `first_seq` finishes (or EOF).
    std::vector<std::unique_ptr<BusReconstructor>> buses(networks.size());
    bool buses_synced = false;
    std::vector<BusCheckpoint> current_exit_cp;
    bool has_current_exit_cp = false;

    std::optional<CachedTpTransfer> matched;
    for (std::size_t ci = ci0; ci < chunk_count; ++ci)
    {
        const CanChunkHeader& hdr = get_header(ci);
        std::shared_ptr<const CachedChunkEntry> cached;
        if (cache != nullptr && ci < cacheable_chunks)
        {
            cached = cache->find_chunk(chunk_key_of(hdr));
        }

        if (cached && cached->has_full_summary)
        {
            for (const auto& tp : cached->ended_tp)
            {
                if (tp.message.first_seq == first_seq)
                {
                    matched = tp;
                    break;
                }
            }
            if (matched)
            {
                break;
            }
            current_exit_cp = cached->exit_state;
            has_current_exit_cp = true;
            buses_synced = false;
        }
        else
        {
            if (!buses_synced)
            {
                if (has_current_exit_cp)
                {
                    buses = make_bus_reconstructors(networks.size(), net_summaries, retention.oldest_at_ns,
                                                    /*allow_eviction_mark=*/true);
                    restore_all_buses(buses, current_exit_cp);
                }
                else
                {
                    initialize_buses_at_chunk(ci, cacheable_chunks, retention.oldest_seq, net_summaries,
                                              retention.oldest_at_ns, get_header, get_payload, cache, buses, scratch);
                }
                buses_synced = true;
            }
            const auto entry = process_chunk_full(ci, cacheable_chunks, retention.oldest_seq, get_header, get_payload,
                                                  cache, buses, nullptr, nullptr, scratch);
            for (const auto& tp : entry->ended_tp)
            {
                if (tp.message.first_seq == first_seq)
                {
                    matched = tp;
                    break;
                }
            }
            if (matched)
            {
                break;
            }
            current_exit_cp = entry->exit_state;
            has_current_exit_cp = true;
        }

        // If target bus has zero active sessions and zero open orphans after processing ci >= ci0,
        // `first_seq` cannot appear as an active/pending TP transfer in later chunks.
        if (has_current_exit_cp && rec0.net_idx < current_exit_cp.size())
        {
            const BusCheckpoint& bcp = current_exit_cp[rec0.net_idx];
            if (bcp.sniffer.sessions.empty() && bcp.open_orphans.empty())
            {
                break;
            }
        }
    }

    if (!matched && has_current_exit_cp)
    {
        std::vector<CachedTpTransfer> eof_items;
        if (buses_synced)
        {
            buses[rec0.net_idx]->collect_eof_messages(eof_items);
        }
        else if (rec0.net_idx < current_exit_cp.size())
        {
            auto single_bus = make_bus_reconstructors(networks.size(), net_summaries, retention.oldest_at_ns,
                                                      /*allow_eviction_mark=*/true);
            restore_all_buses(single_bus, current_exit_cp);
            single_bus[rec0.net_idx]->collect_eof_messages(eof_items);
        }
        for (auto& item : eof_items)
        {
            if (item.message.first_seq == first_seq)
            {
                matched = std::move(item);
                break;
            }
        }
    }

    if (!matched)
    {
        return res;
    }

    res.found = true;
    res.message = matched->message;
    res.frames.reserve(matched->frames.size());
    for (const FrameRef& ref : matched->frames)
    {
        if (ref.seq < retention.oldest_seq)
        {
            res.partial_frames_evicted = true;
            continue;
        }
        CanFrameRecord raw{};
        if (!read_frame_by_seq(ref.seq, chunk_count, cacheable_chunks, get_header, get_payload, cache, raw, scratch))
        {
            res.partial_frames_evicted = true;
            continue;
        }
        CanJ1939ConstituentFrame cf;
        cf.frame = raw;
        cf.role = ref.role;
        if ((ref.flags & kFrameRefFlagHasTpSeq) != 0)
        {
            cf.tp_seq = ref.tp_seq;
        }
        cf.retransmit = (ref.flags & kFrameRefFlagRetransmit) != 0;
        cf.conflicting = (ref.flags & kFrameRefFlagConflicting) != 0;
        cf.bad_packet = (ref.flags & kFrameRefFlagBadPacket) != 0;
        cf.from_responder = (ref.flags & kFrameRefFlagFromResponder) != 0;
        res.frames.push_back(cf);
    }
    return res;
}

} // namespace

bool match_j1939_pgn_prefix(std::uint32_t pgn, std::string_view prefix) noexcept
{
    return CompiledPgnPrefix::compile(prefix).matches(pgn);
}

J1939SessionTracker::J1939SessionTracker(j1939::SnifferOptions options, TransferEndCallback on_end) :
  sniffer_(options),
  session_seqs_(sniffer_.options().sessions),
  on_end_(std::move(on_end))
{
    sniffer_.on_frame_event([this](const j1939::SniffFrameEvent& ev) noexcept { handle_frame_event(ev); });
    sniffer_.on_transfer_end([this](const j1939::SniffedTransfer& transfer) { handle_transfer_end(transfer); });
}

J1939SessionTracker::~J1939SessionTracker() = default;

void J1939SessionTracker::feed(const j1939::SniffFrame& frame)
{
    if (!on_end_)
    {
        try
        {
            sniffer_.feed(frame);
        }
        catch (...)
        {
        }
        return;
    }
    sniffer_.feed(frame);
}

void J1939SessionTracker::feed_frame(SimTime time, std::uint32_t extended_can_id, std::span<const std::uint8_t> data,
                                     std::uint64_t seq)
{
    feed(make_j1939_sniff_frame(time, extended_can_id, data, seq));
}

void J1939SessionTracker::advance(SimTime now)
{
    if (!on_end_)
    {
        try
        {
            sniffer_.advance(now);
        }
        catch (...)
        {
        }
        return;
    }
    sniffer_.advance(now);
}

J1939SessionSnapshot J1939SessionTracker::snapshot() const
{
    J1939SessionSnapshot out;
    out.sniffer = sniffer_.checkpoint();
    std::size_t occupied = 0;
    for (const J1939SessionSeqSlot& slot : session_seqs_)
    {
        if (slot.session_id != 0)
        {
            ++occupied;
        }
    }
    out.session_seqs.reserve(occupied);
    for (const J1939SessionSeqSlot& slot : session_seqs_)
    {
        if (slot.session_id != 0)
        {
            out.session_seqs.push_back(slot);
        }
    }
    std::sort(out.session_seqs.begin(), out.session_seqs.end(),
              [](const J1939SessionSeqSlot& a, const J1939SessionSeqSlot& b) noexcept {
                  return a.session_id < b.session_id;
              });
    return out;
}

void J1939SessionTracker::restore(const J1939SessionSnapshot& snap)
{
    sniffer_.restore(snap.sniffer);
    std::fill(session_seqs_.begin(), session_seqs_.end(), J1939SessionSeqSlot{});
    for (const J1939SessionSeqSlot& incoming : snap.session_seqs)
    {
        if (incoming.session_id == 0)
        {
            continue;
        }
        const bool is_active_session =
            std::any_of(snap.sniffer.sessions.begin(), snap.sniffer.sessions.end(),
                        [&](const j1939::TransferSniffer::Checkpoint::SessionSnapshot& s) noexcept {
                            return s.id == incoming.session_id;
                        });
        if (!is_active_session)
        {
            continue;
        }
        J1939SessionSeqSlot* empty = nullptr;
        bool merged = false;
        for (J1939SessionSeqSlot& slot : session_seqs_)
        {
            if (slot.session_id == incoming.session_id)
            {
                if (slot.first_seq == 0 || (incoming.first_seq != 0 && incoming.first_seq < slot.first_seq))
                {
                    slot.first_seq = incoming.first_seq;
                }
                slot.last_seq = std::max(slot.last_seq, std::max(incoming.first_seq, incoming.last_seq));
                merged = true;
                break;
            }
            if (empty == nullptr && slot.session_id == 0)
            {
                empty = &slot;
            }
        }
        if (!merged && empty != nullptr)
        {
            empty->session_id = incoming.session_id;
            empty->first_seq = incoming.first_seq;
            empty->last_seq = std::max(incoming.first_seq, incoming.last_seq);
        }
    }
}

void J1939SessionTracker::handle_frame_event(const j1939::SniffFrameEvent& ev) noexcept
{
    if (ev.role == j1939::SniffFrameRole::IgnoredAnnouncement || ev.session_id == 0)
    {
        return;
    }
    J1939SessionSeqSlot* empty = nullptr;
    for (J1939SessionSeqSlot& slot : session_seqs_)
    {
        if (slot.session_id == ev.session_id)
        {
            if (slot.first_seq == 0 || (ev.tag != 0 && ev.tag < slot.first_seq))
            {
                slot.first_seq = ev.tag;
            }
            slot.last_seq = std::max(slot.last_seq, ev.tag);
            return;
        }
        if (empty == nullptr && slot.session_id == 0)
        {
            empty = &slot;
        }
    }
    if (empty != nullptr)
    {
        empty->session_id = ev.session_id;
        empty->first_seq = ev.tag;
        empty->last_seq = ev.tag;
    }
}

void J1939SessionTracker::handle_transfer_end(const j1939::SniffedTransfer& transfer)
{
    std::uint64_t first_seq = 0;
    std::uint64_t last_seq = 0;
    for (J1939SessionSeqSlot& slot : session_seqs_)
    {
        if (slot.session_id == transfer.session_id)
        {
            first_seq = slot.first_seq;
            last_seq = slot.last_seq;
            slot = J1939SessionSeqSlot{};
            break;
        }
    }
    if (on_end_)
    {
        on_end_(transfer, first_seq, last_seq);
    }
}

CanJ1939MessagesResult query_j1939_messages(const CanLogFileReader& reader, const CanJ1939MessagesRequest& request,
                                            J1939IndexCache* cache)
{
    if (!reader.is_open())
    {
        CanJ1939MessagesResult empty;
        empty.retention.available = false;
        return empty;
    }
    const std::size_t n_chunks = reader.chunks().size();
    return run_j1939_messages_engine(
        reader.retention(), reader.networks(), reader.network_summaries(), n_chunks, n_chunks,
        [&reader](std::size_t ci) -> const CanChunkHeader& { return reader.chunks()[ci]; },
        [&reader](std::size_t ci, std::vector<std::uint8_t>& scratch) -> std::span<const std::uint8_t> {
            return reader.read_chunk_payload(ci, scratch);
        },
        request, cache);
}

CanJ1939MessageDetailResult get_j1939_message_detail(const CanLogFileReader& reader, std::uint64_t first_seq,
                                                     J1939IndexCache* cache)
{
    if (!reader.is_open())
    {
        CanJ1939MessageDetailResult empty;
        empty.retention.available = false;
        return empty;
    }
    const std::size_t n_chunks = reader.chunks().size();
    return run_j1939_message_detail_engine(
        reader.retention(), reader.networks(), reader.network_summaries(), n_chunks, n_chunks,
        [&reader](std::size_t ci) -> const CanChunkHeader& { return reader.chunks()[ci]; },
        [&reader](std::size_t ci, std::vector<std::uint8_t>& scratch) -> std::span<const std::uint8_t> {
            return reader.read_chunk_payload(ci, scratch);
        },
        first_seq, cache);
}

CanJ1939MessagesResult query_j1939_messages(const CanRingLog& ring, const CanJ1939MessagesRequest& request,
                                            J1939IndexCache* cache)
{
    const CanRingSnapshot snap = ring.snapshot();
    const std::size_t n_chunks = snap.chunks.size();
    const std::size_t cacheable =
        snap.retention.closed ? n_chunks : (n_chunks > 0 ? n_chunks - 1 : std::size_t{0});
    return run_j1939_messages_engine(
        snap.retention, ring.networks(), snap.network_summaries, n_chunks, cacheable,
        [&snap](std::size_t ci) -> const CanChunkHeader& { return snap.chunks[ci]->header; },
        [&snap](std::size_t ci, std::vector<std::uint8_t>&) -> std::span<const std::uint8_t> {
            return snap.chunks[ci]->payload;
        },
        request, cache);
}

CanJ1939MessageDetailResult get_j1939_message_detail(const CanRingLog& ring, std::uint64_t first_seq,
                                                     J1939IndexCache* cache)
{
    const CanRingSnapshot snap = ring.snapshot();
    const std::size_t n_chunks = snap.chunks.size();
    const std::size_t cacheable =
        snap.retention.closed ? n_chunks : (n_chunks > 0 ? n_chunks - 1 : std::size_t{0});
    return run_j1939_message_detail_engine(
        snap.retention, ring.networks(), snap.network_summaries, n_chunks, cacheable,
        [&snap](std::size_t ci) -> const CanChunkHeader& { return snap.chunks[ci]->header; },
        [&snap](std::size_t ci, std::vector<std::uint8_t>&) -> std::span<const std::uint8_t> {
            return snap.chunks[ci]->payload;
        },
        first_seq, cache);
}

} // namespace vehicle_sil::can_log
