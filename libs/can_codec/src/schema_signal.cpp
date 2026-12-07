// SPDX-License-Identifier: MIT
//
// Signal-level and selector-level canonical JSON schema parsing and validation.
#include "schema_internal.hpp"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <limits>
#include <string>
#include <string_view>
#include <unordered_set>
#include <utility>
#include <vector>

namespace vehicle_sil::can_codec::detail {
namespace {

using json::JsonObject;
using json::JsonValue;

bool parse_u64_string_raw(std::string_view text, std::uint64_t& out) noexcept
{
    if (text.empty())
    {
        return false;
    }
    int base = 10;
    std::string_view digits = text;
    if (digits.size() >= 2 && digits[0] == '0' && (digits[1] == 'x' || digits[1] == 'X'))
    {
        base = 16;
        digits.remove_prefix(2);
    }
    if (digits.empty())
    {
        return false;
    }
    const char first = digits[0];
    if (!((first >= '0' && first <= '9') ||
          (base == 16 && ((first >= 'a' && first <= 'f') || (first >= 'A' && first <= 'F')))))
    {
        return false;
    }
    std::uint64_t val = 0;
    const auto res = std::from_chars(digits.data(), digits.data() + digits.size(), val, base);
    if (res.ec != std::errc{} || res.ptr != digits.data() + digits.size())
    {
        return false;
    }
    out = val;
    return true;
}

bool parse_i64_string_raw(std::string_view text, std::int64_t& out) noexcept
{
    if (text.empty())
    {
        return false;
    }
    bool negative = false;
    std::string_view body = text;
    if (body[0] == '-')
    {
        negative = true;
        body.remove_prefix(1);
    }
    std::uint64_t mag = 0;
    if (!parse_u64_string_raw(body, mag))
    {
        return false;
    }
    constexpr std::uint64_t kMaxI64 = static_cast<std::uint64_t>((std::numeric_limits<std::int64_t>::max)());
    constexpr std::uint64_t kMinI64Mag = std::uint64_t{1} << 63;
    if (!negative)
    {
        if (mag > kMaxI64)
        {
            return false;
        }
        out = static_cast<std::int64_t>(mag);
        return true;
    }
    if (mag == 0)
    {
        out = 0;
        return true;
    }
    if (mag == kMinI64Mag)
    {
        out = (std::numeric_limits<std::int64_t>::min)();
        return true;
    }
    if (mag > kMaxI64)
    {
        return false;
    }
    out = -static_cast<std::int64_t>(mag);
    return true;
}

bool parse_raw_int_field(const JsonValue& val, std::string_view where, bool is_signed, std::uint8_t length,
                         std::uint64_t& out, std::string& error)
{
    const auto* str = val.as_string();
    if (!str)
    {
        error = std::string(where) + ": 64-bit integer field must be encoded as a decimal or '0x...' string";
        return false;
    }
    if (is_signed)
    {
        std::int64_t parsed = 0;
        if (!parse_i64_string_raw(*str, parsed))
        {
            error = std::string(where) + ": invalid signed 64-bit integer string '" + *str + "'";
            return false;
        }
        if (parsed < lowest_signed_raw(length) || parsed > highest_signed_raw(length))
        {
            error = std::string(where) + ": value " + *str + " does not fit in " + std::to_string(length) +
                    "-bit signed signal";
            return false;
        }
        out = static_cast<std::uint64_t>(parsed);
        return true;
    }
    std::uint64_t parsed = 0;
    if (!parse_u64_string_raw(*str, parsed))
    {
        error = std::string(where) + ": invalid unsigned 64-bit integer string '" + *str + "'";
        return false;
    }
    if (parsed > highest_unsigned_raw(length))
    {
        error = std::string(where) + ": value " + *str + " does not fit in " + std::to_string(length) +
                "-bit unsigned signal";
        return false;
    }
    out = parsed;
    return true;
}

bool raw_lt(std::uint64_t a, std::uint64_t b, bool is_signed) noexcept
{
    return is_signed ? (static_cast<std::int64_t>(a) < static_cast<std::int64_t>(b)) : (a < b);
}

bool raw_le(std::uint64_t a, std::uint64_t b, bool is_signed) noexcept
{
    return is_signed ? (static_cast<std::int64_t>(a) <= static_cast<std::int64_t>(b)) : (a <= b);
}

bool parse_byte_order(const JsonObject& obj, std::string_view where, j1939::codec::ByteOrder& out, std::string& error)
{
    out = j1939::codec::ByteOrder::LittleEndian;
    const auto* v = obj.find("byte_order");
    if (!v)
    {
        return true;
    }
    const auto* s = v->as_string();
    if (!s || (*s != "little" && *s != "big"))
    {
        error = std::string(where) + ".byte_order: expected 'little' or 'big'";
        return false;
    }
    out = (*s == "big") ? j1939::codec::ByteOrder::BigEndian : j1939::codec::ByteOrder::LittleEndian;
    return true;
}

bool parse_special_values_list(const JsonValue& val, std::string_view sig_where, bool is_signed, std::uint8_t length,
                               std::vector<SpecialValueDef>& out, std::string& error)
{
    const auto* arr = val.as_array();
    if (!arr)
    {
        error = std::string(sig_where) + ".special_values: expected array";
        return false;
    }
    std::unordered_set<std::string> sv_names;
    for (std::size_t i = 0; i < arr->size(); ++i)
    {
        const std::string sv_where = std::string(sig_where) + ".special_values[" + std::to_string(i) + "]";
        const auto* sv_obj = (*arr)[i].as_object();
        if (!sv_obj)
        {
            error = sv_where + ": expected object";
            return false;
        }
        if (!check_allowed_keys(*sv_obj, sv_where, {"name", "first", "last", "send"}, error))
        {
            return false;
        }
        const auto* sv_name = sv_obj->find("name");
        const auto* sv_first = sv_obj->find("first");
        const auto* sv_last = sv_obj->find("last");
        if (!sv_name || !sv_name->as_string() || sv_name->as_string()->empty() || !sv_first || !sv_last)
        {
            error = sv_where + ": requires non-empty 'name', 'first', and 'last'";
            return false;
        }
        if (!sv_names.insert(*sv_name->as_string()).second)
        {
            error = sv_where + ": duplicate special value name '" + *sv_name->as_string() + "'";
            return false;
        }
        SpecialValueDef sv{.name = *sv_name->as_string()};
        if (!parse_raw_int_field(*sv_first, sv_where + ".first", is_signed, length, sv.first, error) ||
            !parse_raw_int_field(*sv_last, sv_where + ".last", is_signed, length, sv.last, error))
        {
            return false;
        }
        if (raw_lt(sv.last, sv.first, is_signed))
        {
            error = sv_where + ": 'first' must be <= 'last'";
            return false;
        }
        if (const auto* sv_send = sv_obj->find("send"))
        {
            if (!parse_raw_int_field(*sv_send, sv_where + ".send", is_signed, length, sv.send, error))
            {
                return false;
            }
            if (raw_lt(sv.send, sv.first, is_signed) || raw_lt(sv.last, sv.send, is_signed))
            {
                error = sv_where + ".send: must lie within [first, last]";
                return false;
            }
        }
        else
        {
            sv.send = sv.first;
        }
        out.push_back(std::move(sv));
    }
    std::vector<const SpecialValueDef*> sorted;
    sorted.reserve(out.size());
    for (const auto& sv : out)
    {
        sorted.push_back(&sv);
    }
    std::sort(sorted.begin(), sorted.end(),
              [&](const SpecialValueDef* a, const SpecialValueDef* b) { return raw_lt(a->first, b->first, is_signed); });
    for (std::size_t i = 1; i < sorted.size(); ++i)
    {
        if (raw_le(sorted[i]->first, sorted[i - 1]->last, is_signed))
        {
            error = std::string(sig_where) + ": special values '" + sorted[i - 1]->name + "' and '" + sorted[i]->name +
                    "' overlap";
            return false;
        }
    }
    return true;
}

bool parse_enumerators_list(const JsonValue& val, std::string_view sig_where, bool is_signed, std::uint8_t length,
                            const std::vector<SpecialValueDef>& specials, std::vector<EnumeratorDef>& out,
                            std::string& error)
{
    const auto* arr = val.as_array();
    if (!arr)
    {
        error = std::string(sig_where) + ".enumerators: expected array";
        return false;
    }
    std::unordered_set<std::uint64_t> seen_raw;
    for (std::size_t i = 0; i < arr->size(); ++i)
    {
        const std::string ev_where = std::string(sig_where) + ".enumerators[" + std::to_string(i) + "]";
        const auto* ev_obj = (*arr)[i].as_object();
        if (!ev_obj)
        {
            error = ev_where + ": expected object";
            return false;
        }
        if (!check_allowed_keys(*ev_obj, ev_where, {"name", "value"}, error))
        {
            return false;
        }
        const auto* ev_name = ev_obj->find("name");
        const auto* ev_val = ev_obj->find("value");
        if (!ev_name || !ev_name->as_string() || ev_name->as_string()->empty() || !ev_val)
        {
            error = ev_where + ": requires non-empty 'name' and 'value'";
            return false;
        }
        EnumeratorDef ev{.name = *ev_name->as_string()};
        if (!parse_raw_int_field(*ev_val, ev_where + ".value", is_signed, length, ev.value, error))
        {
            return false;
        }
        if (!seen_raw.insert(ev.value).second)
        {
            error = ev_where + ": duplicate enumerator raw value";
            return false;
        }
        for (const auto& sv : specials)
        {
            if (raw_le(sv.first, ev.value, is_signed) && raw_le(ev.value, sv.last, is_signed))
            {
                error = ev_where + ": enumerator '" + ev.name + "' overlaps special value '" + sv.name + "'";
                return false;
            }
        }
        out.push_back(std::move(ev));
    }
    return true;
}

} // namespace

bool check_allowed_keys(const JsonObject& obj, std::string_view where,
                        std::initializer_list<std::string_view> allowed, std::string& error)
{
    for (const auto& [key, _] : obj)
    {
        if (std::find(allowed.begin(), allowed.end(), key) == allowed.end())
        {
            error = std::string(where) + ": unknown key '" + key + "'";
            return false;
        }
    }
    return true;
}

bool parse_int_range(const JsonValue& val, std::string_view where, std::int64_t lo, std::int64_t hi,
                     std::int64_t& out, std::string& error)
{
    const auto parsed = val.as_int64();
    if (!parsed)
    {
        error = std::string(where) + ": expected integer";
        return false;
    }
    if (*parsed < lo || *parsed > hi)
    {
        error = std::string(where) + ": value " + std::to_string(*parsed) + " outside " + std::to_string(lo) + " .. " +
                std::to_string(hi);
        return false;
    }
    out = *parsed;
    return true;
}

bool parse_selector(const JsonObject& obj, std::string_view where, std::uint32_t msg_length, SelectorDef& out,
                    std::string& error)
{
    if (!check_allowed_keys(obj, where, {"start_bit", "length", "byte_order", "value"}, error))
    {
        return false;
    }
    const auto* start_v = obj.find("start_bit");
    const auto* len_v = obj.find("length");
    const auto* val_v = obj.find("value");
    if (!start_v || !len_v || !val_v)
    {
        error = std::string(where) + ": requires 'start_bit', 'length', and 'value'";
        return false;
    }
    std::int64_t start_bit = 0;
    std::int64_t length = 0;
    if (!parse_int_range(*start_v, std::string(where) + ".start_bit", 0, 1785LL * 8 - 1, start_bit, error) ||
        !parse_int_range(*len_v, std::string(where) + ".length", 1, 64, length, error))
    {
        return false;
    }
    j1939::codec::ByteOrder order{};
    if (!parse_byte_order(obj, where, order, error))
    {
        return false;
    }
    out.layout = j1939::codec::SignalLayout{
        .start_bit = static_cast<std::uint32_t>(start_bit),
        .length = static_cast<std::uint8_t>(length),
        .byte_order = order,
    };
    if (j1939::codec::end_byte(out.layout) > msg_length)
    {
        error = std::string(where) + ": selector does not fit in message length (" + std::to_string(msg_length) +
                " bytes)";
        return false;
    }
    return parse_raw_int_field(*val_v, std::string(where) + ".value", false, out.layout.length, out.value, error);
}

bool parse_signal(const JsonValue& val, std::string_view where, std::uint32_t msg_length, SignalDef& out,
                  std::string& error)
{
    const auto* obj = val.as_object();
    if (!obj)
    {
        error = std::string(where) + ": expected object";
        return false;
    }
    if (!check_allowed_keys(*obj, where,
                            {"name", "start_bit", "length", "byte_order", "signed", "kind", "scale", "offset",
                             "raw_min", "raw_max", "unit", "spn", "comment", "special_values", "enumerators"},
                            error))
    {
        return false;
    }
    const auto* name_v = obj->find("name");
    if (!name_v || !name_v->as_string() || name_v->as_string()->empty())
    {
        error = std::string(where) + ".name: required non-empty string";
        return false;
    }
    out.name = *name_v->as_string();
    const std::string sig_where = std::string(where) + " (" + out.name + ")";

    const auto* start_v = obj->find("start_bit");
    const auto* len_v = obj->find("length");
    if (!start_v || !len_v)
    {
        error = sig_where + ": 'start_bit' and 'length' are required";
        return false;
    }
    std::int64_t start_bit = 0;
    std::int64_t length = 0;
    if (!parse_int_range(*start_v, sig_where + ".start_bit", 0, 1785LL * 8 - 1, start_bit, error) ||
        !parse_int_range(*len_v, sig_where + ".length", 1, 64, length, error))
    {
        return false;
    }
    j1939::codec::ByteOrder order{};
    if (!parse_byte_order(*obj, sig_where, order, error))
    {
        return false;
    }

    bool is_signed = false;
    if (const auto* signed_v = obj->find("signed"))
    {
        if (!signed_v->as_bool())
        {
            error = sig_where + ".signed: expected boolean";
            return false;
        }
        is_signed = *signed_v->as_bool();
    }

    out.kind = SignalKind::Numeric;
    if (const auto* kind_v = obj->find("kind"))
    {
        const auto* s = kind_v->as_string();
        if (!s || (*s != "numeric" && *s != "enum"))
        {
            error = sig_where + ".kind: expected 'numeric' or 'enum'";
            return false;
        }
        out.kind = (*s == "enum") ? SignalKind::Enum : SignalKind::Numeric;
    }

    double scale = 1.0;
    if (const auto* scale_v = obj->find("scale"))
    {
        const auto d = scale_v->as_double();
        if (!d || !std::isfinite(*d) || *d == 0.0)
        {
            error = sig_where + ".scale: expected finite non-zero number";
            return false;
        }
        scale = *d;
    }
    double offset = 0.0;
    if (const auto* offset_v = obj->find("offset"))
    {
        const auto d = offset_v->as_double();
        if (!d || !std::isfinite(*d))
        {
            error = sig_where + ".offset: expected finite number";
            return false;
        }
        offset = *d;
    }
    if (out.kind == SignalKind::Enum && (is_signed || scale != 1.0 || offset != 0.0))
    {
        error = sig_where + ": enum signal must be unsigned with scale=1 and offset=0";
        return false;
    }

    auto read_opt_str = [&](std::string_view key, std::string& dest) -> bool {
        if (const auto* v = obj->find(key); v && !v->is_null())
        {
            if (!v->as_string())
            {
                error = sig_where + "." + std::string(key) + ": expected string";
                return false;
            }
            dest = *v->as_string();
        }
        return true;
    };
    if (!read_opt_str("unit", out.unit) || !read_opt_str("comment", out.comment))
    {
        return false;
    }
    if (const auto* spn_v = obj->find("spn"); spn_v && !spn_v->is_null())
    {
        std::int64_t spn = 0;
        if (!parse_int_range(*spn_v, sig_where + ".spn", 0, 0xFFFFFFFFLL, spn, error))
        {
            return false;
        }
        out.spn = static_cast<std::uint32_t>(spn);
    }

    const auto len_u8 = static_cast<std::uint8_t>(length);
    out.layout = j1939::codec::SignalLayout{
        .start_bit = static_cast<std::uint32_t>(start_bit),
        .length = len_u8,
        .byte_order = order,
        .is_signed = is_signed,
        .scale = scale,
        .offset = offset,
        .raw_min = is_signed ? static_cast<std::uint64_t>(lowest_signed_raw(len_u8)) : std::uint64_t{0},
        .raw_max = is_signed ? static_cast<std::uint64_t>(highest_signed_raw(len_u8)) : highest_unsigned_raw(len_u8),
    };
    if (j1939::codec::end_byte(out.layout) > msg_length)
    {
        error = sig_where + ": does not fit in message length (" + std::to_string(msg_length) + " bytes)";
        return false;
    }

    if (const auto* sv_v = obj->find("special_values"); sv_v && !sv_v->is_null())
    {
        if (!parse_special_values_list(*sv_v, sig_where, is_signed, len_u8, out.special_values, error))
        {
            return false;
        }
    }
    if (const auto* enum_v = obj->find("enumerators"); enum_v && !enum_v->is_null())
    {
        if (!parse_enumerators_list(*enum_v, sig_where, is_signed, len_u8, out.special_values, out.enumerators, error))
        {
            return false;
        }
    }
    if (out.kind == SignalKind::Enum && out.enumerators.empty())
    {
        error = sig_where + ": enum signal must define at least one enumerator";
        return false;
    }

    if (const auto* rmin_v = obj->find("raw_min"); rmin_v && !rmin_v->is_null())
    {
        if (!parse_raw_int_field(*rmin_v, sig_where + ".raw_min", is_signed, len_u8, out.layout.raw_min, error))
        {
            return false;
        }
    }
    else if (out.kind == SignalKind::Enum)
    {
        out.layout.raw_min = std::min_element(out.enumerators.begin(), out.enumerators.end(),
                                              [](const auto& a, const auto& b) { return a.value < b.value; })
                                 ->value;
    }
    if (const auto* rmax_v = obj->find("raw_max"); rmax_v && !rmax_v->is_null())
    {
        if (!parse_raw_int_field(*rmax_v, sig_where + ".raw_max", is_signed, len_u8, out.layout.raw_max, error))
        {
            return false;
        }
    }
    else if (out.kind == SignalKind::Enum)
    {
        out.layout.raw_max = std::max_element(out.enumerators.begin(), out.enumerators.end(),
                                              [](const auto& a, const auto& b) { return a.value < b.value; })
                                 ->value;
    }

    if (raw_lt(out.layout.raw_max, out.layout.raw_min, is_signed))
    {
        error = sig_where + ": raw_min must be <= raw_max";
        return false;
    }
    if (out.kind == SignalKind::Numeric)
    {
        for (const auto& sv : out.special_values)
        {
            if (raw_le(sv.first, out.layout.raw_max, is_signed) && raw_le(out.layout.raw_min, sv.last, is_signed))
            {
                error = sig_where + ": special value '" + sv.name + "' overlaps valid range [raw_min, raw_max]";
                return false;
            }
        }
    }
    return true;
}

namespace {

bool fits_in_signal_width(std::uint64_t val, bool is_signed, std::uint8_t length) noexcept
{
    if (is_signed)
    {
        const auto s = static_cast<std::int64_t>(val);
        return s >= lowest_signed_raw(length) && s <= highest_signed_raw(length);
    }
    return val <= highest_unsigned_raw(length);
}

bool is_valid_byte_order(j1939::codec::ByteOrder order) noexcept
{
    return order == j1939::codec::ByteOrder::LittleEndian || order == j1939::codec::ByteOrder::BigEndian;
}

} // namespace

bool validate_selector(const SelectorDef& sel, std::string_view where, std::uint32_t msg_length, std::string& error)
{
    constexpr std::uint32_t kMaxStartBit = static_cast<std::uint32_t>(j1939::kMaxTransportLength) * 8u - 1u;
    if (sel.layout.start_bit > kMaxStartBit)
    {
        error = std::string(where) + ".start_bit: value " + std::to_string(sel.layout.start_bit) + " outside 0 .. " +
                std::to_string(kMaxStartBit);
        return false;
    }
    if (sel.layout.length < 1u || sel.layout.length > 64u)
    {
        error = std::string(where) + ".length: value " + std::to_string(sel.layout.length) + " outside 1 .. 64";
        return false;
    }
    if (!is_valid_byte_order(sel.layout.byte_order))
    {
        error = std::string(where) + ".byte_order: expected 'little' or 'big'";
        return false;
    }
    if (sel.layout.is_signed)
    {
        error = std::string(where) + ": selector must be unsigned";
        return false;
    }
    if (msg_length == 0u || j1939::codec::end_byte(sel.layout) > msg_length)
    {
        error = std::string(where) + ": selector does not fit in message length (" + std::to_string(msg_length) +
                " bytes)";
        return false;
    }
    if (sel.value > highest_unsigned_raw(sel.layout.length))
    {
        error = std::string(where) + ".value: value " + std::to_string(sel.value) + " does not fit in " +
                std::to_string(sel.layout.length) + "-bit unsigned signal";
        return false;
    }
    return true;
}

bool validate_signal(const SignalDef& sig, std::string_view where, std::uint32_t msg_length, std::string& error)
{
    if (sig.name.empty())
    {
        error = std::string(where) + ".name: required non-empty string";
        return false;
    }
    const std::string sig_where = std::string(where) + " (" + sig.name + ")";

    constexpr std::uint32_t kMaxStartBit = static_cast<std::uint32_t>(j1939::kMaxTransportLength) * 8u - 1u;
    if (sig.layout.start_bit > kMaxStartBit)
    {
        error = sig_where + ".start_bit: value " + std::to_string(sig.layout.start_bit) + " outside 0 .. " +
                std::to_string(kMaxStartBit);
        return false;
    }
    if (sig.layout.length < 1u || sig.layout.length > 64u)
    {
        error = sig_where + ".length: value " + std::to_string(sig.layout.length) + " outside 1 .. 64";
        return false;
    }
    if (!is_valid_byte_order(sig.layout.byte_order))
    {
        error = sig_where + ".byte_order: expected 'little' or 'big'";
        return false;
    }
    if (sig.kind != SignalKind::Numeric && sig.kind != SignalKind::Enum)
    {
        error = sig_where + ".kind: expected 'numeric' or 'enum'";
        return false;
    }
    if (!std::isfinite(sig.layout.scale) || sig.layout.scale == 0.0)
    {
        error = sig_where + ".scale: expected finite non-zero number";
        return false;
    }
    if (!std::isfinite(sig.layout.offset))
    {
        error = sig_where + ".offset: expected finite number";
        return false;
    }
    const bool is_signed = sig.layout.is_signed;
    const std::uint8_t len_u8 = sig.layout.length;
    if (sig.kind == SignalKind::Enum && (is_signed || sig.layout.scale != 1.0 || sig.layout.offset != 0.0))
    {
        error = sig_where + ": enum signal must be unsigned with scale=1 and offset=0";
        return false;
    }
    if (msg_length == 0u || j1939::codec::end_byte(sig.layout) > msg_length)
    {
        error = sig_where + ": does not fit in message length (" + std::to_string(msg_length) + " bytes)";
        return false;
    }

    // Special values validation.
    std::unordered_set<std::string> sv_names;
    for (std::size_t i = 0; i < sig.special_values.size(); ++i)
    {
        const auto& sv = sig.special_values[i];
        const std::string sv_where = sig_where + ".special_values[" + std::to_string(i) + "]";
        if (sv.name.empty())
        {
            error = sv_where + ": requires non-empty 'name'";
            return false;
        }
        if (!sv_names.insert(sv.name).second)
        {
            error = sv_where + ": duplicate special value name '" + sv.name + "'";
            return false;
        }
        if (!fits_in_signal_width(sv.first, is_signed, len_u8))
        {
            error = sv_where + ".first: value " + format_raw_decimal(sv.first, is_signed) + " does not fit in " +
                    std::to_string(len_u8) + "-bit " + (is_signed ? "signed" : "unsigned") + " signal";
            return false;
        }
        if (!fits_in_signal_width(sv.last, is_signed, len_u8))
        {
            error = sv_where + ".last: value " + format_raw_decimal(sv.last, is_signed) + " does not fit in " +
                    std::to_string(len_u8) + "-bit " + (is_signed ? "signed" : "unsigned") + " signal";
            return false;
        }
        if (raw_lt(sv.last, sv.first, is_signed))
        {
            error = sv_where + ": 'first' must be <= 'last'";
            return false;
        }
        if (!fits_in_signal_width(sv.send, is_signed, len_u8) || raw_lt(sv.send, sv.first, is_signed) ||
            raw_lt(sv.last, sv.send, is_signed))
        {
            error = sv_where + ".send: must lie within [first, last]";
            return false;
        }
    }
    if (sig.special_values.size() > 1)
    {
        std::vector<const SpecialValueDef*> sorted;
        sorted.reserve(sig.special_values.size());
        for (const auto& sv : sig.special_values)
        {
            sorted.push_back(&sv);
        }
        std::sort(sorted.begin(), sorted.end(),
                  [&](const SpecialValueDef* a, const SpecialValueDef* b) { return raw_lt(a->first, b->first, is_signed); });
        for (std::size_t i = 1; i < sorted.size(); ++i)
        {
            if (raw_le(sorted[i]->first, sorted[i - 1]->last, is_signed))
            {
                error = sig_where + ": special values '" + sorted[i - 1]->name + "' and '" + sorted[i]->name +
                        "' overlap";
                return false;
            }
        }
    }

    // Enumerators validation.
    std::unordered_set<std::uint64_t> seen_raw;
    for (std::size_t i = 0; i < sig.enumerators.size(); ++i)
    {
        const auto& ev = sig.enumerators[i];
        const std::string ev_where = sig_where + ".enumerators[" + std::to_string(i) + "]";
        if (ev.name.empty())
        {
            error = ev_where + ": requires non-empty 'name'";
            return false;
        }
        if (!fits_in_signal_width(ev.value, is_signed, len_u8))
        {
            error = ev_where + ".value: value " + format_raw_decimal(ev.value, is_signed) + " does not fit in " +
                    std::to_string(len_u8) + "-bit " + (is_signed ? "signed" : "unsigned") + " signal";
            return false;
        }
        if (!seen_raw.insert(ev.value).second)
        {
            error = ev_where + ": duplicate enumerator raw value";
            return false;
        }
        for (const auto& sv : sig.special_values)
        {
            if (raw_le(sv.first, ev.value, is_signed) && raw_le(ev.value, sv.last, is_signed))
            {
                error = ev_where + ": enumerator '" + ev.name + "' overlaps special value '" + sv.name + "'";
                return false;
            }
        }
    }
    if (sig.kind == SignalKind::Enum && sig.enumerators.empty())
    {
        error = sig_where + ": enum signal must define at least one enumerator";
        return false;
    }

    // Raw range validation.
    if (!fits_in_signal_width(sig.layout.raw_min, is_signed, len_u8))
    {
        error = sig_where + ".raw_min: value " + format_raw_decimal(sig.layout.raw_min, is_signed) +
                " does not fit in " + std::to_string(len_u8) + "-bit " + (is_signed ? "signed" : "unsigned") +
                " signal";
        return false;
    }
    if (!fits_in_signal_width(sig.layout.raw_max, is_signed, len_u8))
    {
        error = sig_where + ".raw_max: value " + format_raw_decimal(sig.layout.raw_max, is_signed) +
                " does not fit in " + std::to_string(len_u8) + "-bit " + (is_signed ? "signed" : "unsigned") +
                " signal";
        return false;
    }
    if (raw_lt(sig.layout.raw_max, sig.layout.raw_min, is_signed))
    {
        error = sig_where + ": raw_min must be <= raw_max";
        return false;
    }
    if (sig.kind == SignalKind::Numeric)
    {
        for (const auto& sv : sig.special_values)
        {
            if (raw_le(sv.first, sig.layout.raw_max, is_signed) && raw_le(sig.layout.raw_min, sv.last, is_signed))
            {
                error = sig_where + ": special value '" + sv.name + "' overlaps valid range [raw_min, raw_max]";
                return false;
            }
        }
    }
    return true;
}

} // namespace vehicle_sil::can_codec::detail
