// SPDX-License-Identifier: MIT
//
// Shared 3-rule J1939 18-bit PGN hex prefix compiler (exact numeric, 4/5-digit padded display
// prefix, or unpadded minimal hex prefix) used by both `CanFilter::pgn_prefix` and
// `J1939MessageFilter::pgn_prefix`.
#pragma once

#include <algorithm>
#include <array>
#include <cctype>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string_view>

namespace vehicle_sil::can_log::detail {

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
        // Insertion sort (range_count <= 8): avoids std::sort's unused heap-sort path triggering
        // GCC 16 -Werror=array-bounds on a fixed-size 8-element std::array under -O3.
        for (std::size_t i = 1; i < out.range_count; ++i)
        {
            const PgnRange key = out.ranges[i];
            std::size_t j = i;
            while (j > 0 && (key.lo < out.ranges[j - 1].lo ||
                             (key.lo == out.ranges[j - 1].lo && key.hi < out.ranges[j - 1].hi)))
            {
                out.ranges[j] = out.ranges[j - 1];
                --j;
            }
            out.ranges[j] = key;
        }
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

} // namespace vehicle_sil::can_log::detail
