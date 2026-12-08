// SPDX-License-Identifier: MIT
//
// Signal-level bit extraction and state/physical evaluation reusing vehicle_sil::j1939::codec.
#include "internal.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace vehicle_sil::can_codec::detail {
namespace {

constexpr std::int64_t kMaxSafeJsInt = 9007199254740991LL;

struct UInt128
{
    std::uint64_t hi = 0;
    std::uint64_t lo = 0;
};

UInt128 mul_u64(std::uint64_t a, std::uint64_t b) noexcept
{
    const std::uint64_t a_lo = a & 0xFFFFFFFFULL;
    const std::uint64_t a_hi = a >> 32;
    const std::uint64_t b_lo = b & 0xFFFFFFFFULL;
    const std::uint64_t b_hi = b >> 32;

    const std::uint64_t p00 = a_lo * b_lo;
    const std::uint64_t p01 = a_lo * b_hi;
    const std::uint64_t p10 = a_hi * b_lo;
    const std::uint64_t p11 = a_hi * b_hi;

    const std::uint64_t mid = (p00 >> 32) + (p01 & 0xFFFFFFFFULL) + (p10 & 0xFFFFFFFFULL);
    return UInt128{
        .hi = p11 + (p01 >> 32) + (p10 >> 32) + (mid >> 32),
        .lo = (p00 & 0xFFFFFFFFULL) | (mid << 32),
    };
}

bool u128_lt(UInt128 a, UInt128 b) noexcept
{
    return a.hi != b.hi ? (a.hi < b.hi) : (a.lo < b.lo);
}

UInt128 add_u128(UInt128 a, std::uint64_t b) noexcept
{
    const std::uint64_t lo = a.lo + b;
    const std::uint64_t carry = (lo < a.lo) ? 1ULL : 0ULL;
    return UInt128{.hi = a.hi + carry, .lo = lo};
}

UInt128 sub_u128(UInt128 a, UInt128 b) noexcept
{
    const std::uint64_t borrow = (a.lo < b.lo) ? 1ULL : 0ULL;
    return UInt128{.hi = a.hi - b.hi - borrow, .lo = a.lo - b.lo};
}

std::string format_signed_u128(bool neg, UInt128 mag)
{
    if (mag.hi == 0 && mag.lo == 0)
    {
        return "0";
    }
    std::string out;
    while (mag.hi > 0 || mag.lo > 0)
    {
        // Divide (hi:lo) by 10 using 32-bit limbs so pure C++20 suffices with zero extensions.
        std::uint64_t rem = 0;
        const std::uint32_t limbs[4] = {
            static_cast<std::uint32_t>(mag.hi >> 32),
            static_cast<std::uint32_t>(mag.hi & 0xFFFFFFFFULL),
            static_cast<std::uint32_t>(mag.lo >> 32),
            static_cast<std::uint32_t>(mag.lo & 0xFFFFFFFFULL),
        };
        std::uint32_t q[4]{};
        for (int i = 0; i < 4; ++i)
        {
            const std::uint64_t cur = (rem << 32) | limbs[i];
            q[i] = static_cast<std::uint32_t>(cur / 10ULL);
            rem = cur % 10ULL;
        }
        out.push_back(static_cast<char>('0' + rem));
        mag.hi = (static_cast<std::uint64_t>(q[0]) << 32) | q[1];
        mag.lo = (static_cast<std::uint64_t>(q[2]) << 32) | q[3];
    }
    if (neg)
    {
        out.push_back('-');
    }
    std::reverse(out.begin(), out.end());
    return out;
}

std::uint64_t neg_i64_abs(std::int64_t v) noexcept
{
    return (v < 0) ? (0ULL - static_cast<std::uint64_t>(v)) : static_cast<std::uint64_t>(v);
}

std::optional<std::string> exact_large_integer_text(const SignalDef& sig, std::int64_t sraw,
                                                    std::uint64_t uraw)
{
    if (sig.kind == SignalKind::Enum)
    {
        return std::nullopt;
    }
    const double sc = sig.layout.scale;
    const double off = sig.layout.offset;
    if (!std::isfinite(sc) || !std::isfinite(off) || std::trunc(sc) != sc || std::trunc(off) != off)
    {
        return std::nullopt;
    }
    if (sc == 1.0 && off == 0.0)
    {
        if (sig.layout.is_signed)
        {
            if (sraw > kMaxSafeJsInt || sraw < -kMaxSafeJsInt)
            {
                return std::to_string(sraw);
            }
        }
        else if (uraw > static_cast<std::uint64_t>(kMaxSafeJsInt))
        {
            return std::to_string(uraw);
        }
        return std::nullopt;
    }
    constexpr double kMaxExactScaleOrOffset = static_cast<double>(std::uint64_t{1} << 53);
    if (std::abs(sc) <= kMaxExactScaleOrOffset && std::abs(off) <= kMaxExactScaleOrOffset)
    {
        const bool raw_neg = sig.layout.is_signed && sraw < 0;
        const std::uint64_t raw_mag = sig.layout.is_signed ? neg_i64_abs(sraw) : uraw;
        const std::int64_t sc_i = static_cast<std::int64_t>(sc);
        const std::int64_t off_i = static_cast<std::int64_t>(off);
        const bool sc_neg = sc_i < 0;
        const std::uint64_t sc_mag = neg_i64_abs(sc_i);

        UInt128 prod = mul_u64(raw_mag, sc_mag);
        bool prod_neg = (prod.hi != 0 || prod.lo != 0) && (raw_neg != sc_neg);

        const bool off_neg = off_i < 0;
        const UInt128 off_u128{.hi = 0, .lo = neg_i64_abs(off_i)};
        UInt128 res_mag{};
        bool res_neg = false;
        if (off_u128.lo == 0)
        {
            res_mag = prod;
            res_neg = prod_neg;
        }
        else if (prod.hi == 0 && prod.lo == 0)
        {
            res_mag = off_u128;
            res_neg = off_neg;
        }
        else if (prod_neg == off_neg)
        {
            res_mag = add_u128(prod, off_u128.lo);
            res_neg = prod_neg;
        }
        else if (u128_lt(prod, off_u128))
        {
            res_mag = sub_u128(off_u128, prod);
            res_neg = off_neg;
        }
        else
        {
            res_mag = sub_u128(prod, off_u128);
            res_neg = (res_mag.hi != 0 || res_mag.lo != 0) && prod_neg;
        }

        if (res_mag.hi > 0 || res_mag.lo > static_cast<std::uint64_t>(kMaxSafeJsInt))
        {
            return format_signed_u128(res_neg, res_mag);
        }
    }
    return std::nullopt;
}

constexpr bool is_abnormal_signal_state(j1939::codec::SignalState st) noexcept
{
    return st == j1939::codec::SignalState::Error || st == j1939::codec::SignalState::OutOfRange ||
           st == j1939::codec::SignalState::Undefined;
}

bool in_special_range(const SpecialValueDef& sv, bool is_signed, std::int64_t sraw, std::uint64_t uraw) noexcept
{
    if (is_signed)
    {
        return static_cast<std::int64_t>(sv.first) <= sraw && sraw <= static_cast<std::int64_t>(sv.last);
    }
    return sv.first <= uraw && uraw <= sv.last;
}

const EnumeratorDef* find_enumerator(const std::vector<EnumeratorDef>& enums, std::uint64_t raw_sext) noexcept
{
    for (const auto& ev : enums)
    {
        if (ev.value == raw_sext)
        {
            return &ev;
        }
    }
    return nullptr;
}

DecodedSignal decode_one_signal(const SignalDef& sig, std::span<const std::uint8_t> payload)
{
    DecodedSignal out{};
    out.name = sig.name;
    out.is_signed = sig.layout.is_signed;
    out.is_enum = (sig.kind == SignalKind::Enum);
    out.unit = sig.unit;
    out.spn = sig.spn;
    out.start_bit = sig.layout.start_bit;
    out.length = sig.layout.length;
    out.byte_order = sig.layout.byte_order;
    out.scale = sig.layout.scale;
    out.offset = sig.layout.offset;
    out.raw_min = sig.layout.raw_min;
    out.raw_max = sig.layout.raw_max;
    out.comment = sig.comment;

    const std::uint64_t bits = j1939::codec::extract(payload, sig.layout);
    out.raw_bits = bits;

    std::int64_t sraw = 0;
    std::uint64_t uraw = bits;
    std::uint64_t raw_sext = bits;
    if (sig.layout.is_signed)
    {
        sraw = j1939::codec::sign_extend(bits, sig.layout.length);
        raw_sext = static_cast<std::uint64_t>(sraw);
        out.raw_signed = sraw;
        out.raw_unsigned = 0;
    }
    else
    {
        out.raw_signed = 0;
        out.raw_unsigned = uraw;
    }

    // 1. Special values always take precedence over valid range / enumerators (codec.hpp parity).
    for (const auto& sv : sig.special_values)
    {
        if (in_special_range(sv, sig.layout.is_signed, sraw, uraw))
        {
            out.special_name = sv.name;
            if (sv.name == j1939::codec::kNotAvailable)
            {
                out.state = j1939::codec::SignalState::NotAvailable;
            }
            else if (sv.name == j1939::codec::kError)
            {
                out.state = j1939::codec::SignalState::Error;
            }
            else
            {
                out.state = j1939::codec::SignalState::Special;
            }
            return out;
        }
    }

    // 2. Enum signals: enumerator membership -> Valid / Undefined (no physical value).
    if (sig.kind == SignalKind::Enum)
    {
        if (const auto* ev = find_enumerator(sig.enumerators, raw_sext))
        {
            out.state = j1939::codec::SignalState::Valid;
            out.enum_name = ev->name;
        }
        else
        {
            out.state = j1939::codec::SignalState::Undefined;
        }
        return out;
    }

    // 3. Numeric signals: check [raw_min, raw_max], compute physical value via codec.hpp non-FMA helper.
    const bool in_range = sig.layout.is_signed
                              ? (static_cast<std::int64_t>(sig.layout.raw_min) <= sraw &&
                                 sraw <= static_cast<std::int64_t>(sig.layout.raw_max))
                              : (sig.layout.raw_min <= uraw && uraw <= sig.layout.raw_max);

    if (!in_range)
    {
        out.state = j1939::codec::SignalState::OutOfRange;
        if (const auto* ev = find_enumerator(sig.enumerators, raw_sext))
        {
            out.enum_name = ev->name;
        }
        return out;
    }

    out.state = j1939::codec::SignalState::Valid;
    const double phys = sig.layout.is_signed
                            ? j1939::codec::to_physical_signed(sraw, sig.layout.scale, sig.layout.offset)
                            : j1939::codec::to_physical_unsigned(uraw, sig.layout.scale, sig.layout.offset);
    if (std::isfinite(phys))
    {
        out.physical = phys;
    }
    if (const auto* ev = find_enumerator(sig.enumerators, raw_sext))
    {
        out.enum_name = ev->name;
    }
    return out;
}

} // namespace

std::vector<DecodedSignal> decode_signals_for_definition(const MessageDef& def,
                                                         std::span<const std::uint8_t> payload)
{
    std::vector<DecodedSignal> result;
    result.reserve(def.signals.size());
    for (const auto& sig : def.signals)
    {
        result.push_back(decode_one_signal(sig, payload));
    }
    return result;
}

void decode_row_signals_for_definition(const MessageDef& def, std::span<const std::uint8_t> payload,
                                       std::size_t max_signals, RowDecodeSummary& out)
{
    out.total_signals = static_cast<std::uint32_t>(def.signals.size());
    out.error_count = 0;
    out.signals.clear();
    out.signals.reserve(std::min(max_signals, def.signals.size()));

    for (std::size_t i = 0; i < def.signals.size(); ++i)
    {
        const SignalDef& sig = def.signals[i];
        const std::uint64_t bits = j1939::codec::extract(payload, sig.layout);
        std::int64_t sraw = 0;
        std::uint64_t uraw = bits;
        std::uint64_t raw_sext = bits;
        if (sig.layout.is_signed)
        {
            sraw = j1939::codec::sign_extend(bits, sig.layout.length);
            raw_sext = static_cast<std::uint64_t>(sraw);
        }

        // Fast state + optional label + physical/exact evaluation reusing codec rules.
        j1939::codec::SignalState state = j1939::codec::SignalState::Valid;
        std::optional<std::string> special_name{};
        bool matched_special = false;
        for (const auto& sv : sig.special_values)
        {
            if (in_special_range(sv, sig.layout.is_signed, sraw, uraw))
            {
                matched_special = true;
                if (sv.name == j1939::codec::kNotAvailable)
                {
                    state = j1939::codec::SignalState::NotAvailable;
                }
                else if (sv.name == j1939::codec::kError)
                {
                    state = j1939::codec::SignalState::Error;
                }
                else
                {
                    state = j1939::codec::SignalState::Special;
                }
                if (i < max_signals)
                {
                    special_name = sv.name;
                }
                break;
            }
        }

        if (!matched_special)
        {
            if (sig.kind == SignalKind::Enum)
            {
                const auto* ev = find_enumerator(sig.enumerators, raw_sext);
                if (ev != nullptr)
                {
                    state = j1939::codec::SignalState::Valid;
                    if (i < max_signals)
                    {
                        special_name = ev->name;
                    }
                }
                else
                {
                    state = j1939::codec::SignalState::Undefined;
                }
            }
            else
            {
                const bool in_range = sig.layout.is_signed
                                          ? (static_cast<std::int64_t>(sig.layout.raw_min) <= sraw &&
                                             sraw <= static_cast<std::int64_t>(sig.layout.raw_max))
                                          : (sig.layout.raw_min <= uraw && uraw <= sig.layout.raw_max);
                if (!in_range)
                {
                    state = j1939::codec::SignalState::OutOfRange;
                }
                if (i < max_signals)
                {
                    if (const auto* ev = find_enumerator(sig.enumerators, raw_sext))
                    {
                        special_name = ev->name;
                    }
                }
            }
        }

        if (is_abnormal_signal_state(state))
        {
            ++out.error_count;
        }
        if (i >= max_signals)
        {
            continue;
        }

        RowDecodedSignalSummary sig_sum{};
        sig_sum.name = sig.name;
        sig_sum.state = state;
        sig_sum.unit = sig.unit;
        sig_sum.label = std::move(special_name);
        if (!matched_special && sig.kind != SignalKind::Enum && state == j1939::codec::SignalState::Valid)
        {
            const double phys = sig.layout.is_signed
                                    ? j1939::codec::to_physical_signed(sraw, sig.layout.scale, sig.layout.offset)
                                    : j1939::codec::to_physical_unsigned(uraw, sig.layout.scale, sig.layout.offset);
            if (std::isfinite(phys))
            {
                sig_sum.physical = phys;
            }
            sig_sum.exact = exact_large_integer_text(sig, sraw, uraw);
        }
        out.signals.push_back(std::move(sig_sum));
    }
}

MatchedDefinitionInfo make_definition_info(const MessageDef& def)
{
    MatchedDefinitionInfo info{};
    info.name = def.name;
    info.comment = def.comment;
    info.match_kind = def.kind;
    info.length = def.length;
    if (def.kind == MatchKind::Raw)
    {
        info.can_id = def.can_id;
        info.extended = def.extended;
    }
    else
    {
        info.pgn = def.pgn;
        info.sa = def.sa;
        info.da = def.da;
    }
    return info;
}

} // namespace vehicle_sil::can_codec::detail
