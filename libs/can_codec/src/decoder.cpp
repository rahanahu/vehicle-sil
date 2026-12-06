// SPDX-License-Identifier: MIT
//
// Signal-level bit extraction and state/physical evaluation reusing vehicle_sil::j1939::codec.
#include "internal.hpp"

#include <cmath>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace vehicle_sil::can_codec::detail {
namespace {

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
