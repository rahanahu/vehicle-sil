// SPDX-License-Identifier: MIT
//
// Internal helpers shared across libs/can_codec/src/{schema,registry,decoder,json_format}.cpp.
#pragma once

#include "vehicle_sil/can_codec/can_codec.hpp"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace vehicle_sil::can_codec::detail {

/// One absolute bit constraint induced by a message selector: bit `bit_pos` must equal `bit_val`.
struct BitConstraint
{
    std::uint32_t bit_pos = 0;
    bool bit_val = false;
};

/// Sorted absolute bit constraints (at most 64) for an optional selector.
struct SelectorConstraints
{
    std::array<BitConstraint, 64> bits{};
    std::uint8_t count = 0;
};

/// Returns all absolute bit positions occupied by `layout` in MSB-to-LSB order (matching
/// `j1939::codec::extract()` and `j1939_codegen.py::positions()`).
[[nodiscard]] inline std::vector<std::uint32_t> bit_positions_msb_first(
    const j1939::codec::SignalLayout& layout)
{
    std::vector<std::uint32_t> out;
    out.reserve(layout.length);
    if (layout.byte_order == j1939::codec::ByteOrder::LittleEndian)
    {
        for (int i = static_cast<int>(layout.length) - 1; i >= 0; --i)
        {
            out.push_back(layout.start_bit + static_cast<std::uint32_t>(i));
        }
        return out;
    }
    std::uint32_t pos = layout.start_bit;
    for (unsigned i = 0; i < layout.length; ++i)
    {
        out.push_back(pos);
        pos = (pos % 8u != 0u) ? (pos - 1u) : (pos + 15u);
    }
    return out;
}

/// Builds the sorted bit-constraint array for an optional selector (empty if none).
[[nodiscard]] inline SelectorConstraints build_selector_constraints(const std::optional<SelectorDef>& selector)
{
    SelectorConstraints sc{};
    if (!selector)
    {
        return sc;
    }
    const auto positions = bit_positions_msb_first(selector->layout);
    sc.count = static_cast<std::uint8_t>(positions.size());
    for (std::size_t i = 0; i < positions.size(); ++i)
    {
        const unsigned shift = static_cast<unsigned>(positions.size() - 1 - i);
        const bool bit_val = ((selector->value >> shift) & 1u) != 0u;
        sc.bits[i] = BitConstraint{positions[i], bit_val};
    }
    std::sort(sc.bits.begin(), sc.bits.begin() + sc.count,
              [](const BitConstraint& a, const BitConstraint& b) { return a.bit_pos < b.bit_pos; });
    return sc;
}

/// Returns true iff there exists at least one payload satisfying BOTH selector constraints.
/// O(L_a + L_b) <= 128 comparisons; sound and complete across identical, disjoint, partially
/// overlapping, and mixed Intel/Motorola selector layouts.
[[nodiscard]] inline bool selectors_can_cooccur(const SelectorConstraints& a, const SelectorConstraints& b) noexcept
{
    std::size_t ia = 0;
    std::size_t ib = 0;
    while (ia < a.count && ib < b.count)
    {
        if (a.bits[ia].bit_pos < b.bits[ib].bit_pos)
        {
            ++ia;
        }
        else if (b.bits[ib].bit_pos < a.bits[ia].bit_pos)
        {
            ++ib;
        }
        else
        {
            if (a.bits[ia].bit_val != b.bits[ib].bit_val)
            {
                return false; // Contradictory required bit value on the same physical bit.
            }
            ++ia;
            ++ib;
        }
    }
    return true;
}

/// Formats `value` as uppercase hex with `0x` prefix and at least `min_digits` hex digits.
[[nodiscard]] inline std::string format_hex(std::uint64_t value, std::size_t min_digits = 1)
{
    static constexpr char kHex[] = "0123456789ABCDEF";
    std::string digits;
    std::uint64_t v = value;
    do
    {
        digits.push_back(kHex[v & 0xFu]);
        v >>= 4;
    } while (v != 0);
    while (digits.size() < min_digits)
    {
        digits.push_back('0');
    }
    std::reverse(digits.begin(), digits.end());
    return "0x" + digits;
}

/// Formats a 64-bit raw value (signed or unsigned) as an exact decimal string.
[[nodiscard]] inline std::string format_raw_decimal(std::uint64_t raw_bits_sext, bool is_signed)
{
    return is_signed ? std::to_string(static_cast<std::int64_t>(raw_bits_sext)) : std::to_string(raw_bits_sext);
}

/// Evaluates all signals of `def` against `payload` (requires `payload.size() >= def.length`).
[[nodiscard]] std::vector<DecodedSignal> decode_signals_for_definition(const MessageDef& def,
                                                                       std::span<const std::uint8_t> payload);

/// Evaluates up to `max_signals` summary entries while accumulating `error_count` across ALL signals.
void decode_row_signals_for_definition(const MessageDef& def, std::span<const std::uint8_t> payload,
                                       std::size_t max_signals, RowDecodeSummary& out);

/// Builds `MatchedDefinitionInfo` from a `MessageDef`.
[[nodiscard]] MatchedDefinitionInfo make_definition_info(const MessageDef& def);

/// Q8 pair-wise overlap test: true iff there exists a row matching BOTH `existing` and `incoming`.
[[nodiscard]] bool messages_conflict(const MessageDef& existing, const SelectorConstraints& existing_sel,
                                     const MessageDef& incoming, const SelectorConstraints& incoming_sel,
                                     std::string& reason_out);

/// Formats a human-readable registration conflict error naming both files and both definitions.
[[nodiscard]] std::string format_conflicts_error(std::string_view network, const std::vector<ConflictInfo>& conflicts);

/// Lowest raw bit-pattern (sign-extended if signed) representable in `length` bits.
[[nodiscard]] constexpr std::int64_t lowest_signed_raw(std::uint8_t length) noexcept
{
    return j1939::codec::sign_extend(std::uint64_t{1} << (length - 1u), length);
}

/// Highest signed raw value representable in `length` bits.
[[nodiscard]] constexpr std::int64_t highest_signed_raw(std::uint8_t length) noexcept
{
    return static_cast<std::int64_t>(j1939::codec::low_bits(length - 1u));
}

/// Highest unsigned raw value representable in `length` bits.
[[nodiscard]] constexpr std::uint64_t highest_unsigned_raw(std::uint8_t length) noexcept
{
    return j1939::codec::low_bits(length);
}

} // namespace vehicle_sil::can_codec::detail
