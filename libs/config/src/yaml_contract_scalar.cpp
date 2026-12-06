// SPDX-License-Identifier: MIT
//
// YAML 1.2 Core scalar resolution, forbidden numeric spelling detection, exact 64-bit integer
// parsing, finite real parsing, and YamlNode typed field accessors.
#include "yaml_contract_internal.hpp"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace vehicle_sil::config::detail {

namespace {

bool is_ascii_digit(char c) noexcept { return c >= '0' && c <= '9'; }
bool is_bin_digit(char c) noexcept { return c == '0' || c == '1'; }
bool is_oct_digit(char c) noexcept { return c >= '0' && c <= '7'; }
bool is_hex_digit(char c) noexcept
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

std::string hex_to_canonical_decimal(std::string_view hex_digits)
{
    std::size_t first = 0;
    while (first < hex_digits.size() && hex_digits[first] == '0')
    {
        ++first;
    }
    if (first == hex_digits.size())
    {
        return "0";
    }
    hex_digits.remove_prefix(first);

    std::vector<std::uint8_t> dec{0};
    for (char c : hex_digits)
    {
        std::uint32_t carry = static_cast<std::uint32_t>(hex_digit_value(c));
        for (std::uint8_t& d : dec)
        {
            const std::uint32_t v = static_cast<std::uint32_t>(d) * 16U + carry;
            d = static_cast<std::uint8_t>(v % 10U);
            carry = v / 10U;
        }
        while (carry > 0U)
        {
            dec.push_back(static_cast<std::uint8_t>(carry % 10U));
            carry /= 10U;
        }
    }
    std::string out;
    out.reserve(dec.size());
    for (auto it = dec.rbegin(); it != dec.rend(); ++it)
    {
        out.push_back(static_cast<char>('0' + *it));
    }
    return out;
}

/// Radix digits must start and end with a valid digit (underscores allowed only between digits),
/// keeping `0x1_` / `0b1_` / `0o1_` symmetric with decimal `1_` as strings.
template <typename Pred>
bool is_radix_digit_token(std::string_view digits, Pred is_digit) noexcept
{
    if (digits.empty() || !is_digit(digits.front()) || !is_digit(digits.back()))
    {
        return false;
    }
    for (char c : digits)
    {
        if (!is_digit(c) && c != '_')
        {
            return false;
        }
    }
    return true;
}

bool match_decimal_group(std::string_view s, std::size_t& pos, bool& has_underscore, bool& has_leading_zero,
                         bool& has_nonzero) noexcept
{
    if (pos >= s.size() || !is_ascii_digit(s[pos]))
    {
        return false;
    }
    const std::size_t start = pos;
    while (pos < s.size() && (is_ascii_digit(s[pos]) || s[pos] == '_'))
    {
        if (s[pos] == '_')
        {
            has_underscore = true;
        }
        else if (s[pos] != '0')
        {
            has_nonzero = true;
        }
        ++pos;
    }
    if (s[pos - 1] == '_')
    {
        return false;
    }
    if (pos - start > 1 && s[start] == '0')
    {
        has_leading_zero = true;
    }
    return true;
}

struct DecimalShape
{
    bool is_decimal = false;
    bool is_float = false;
    bool int_part_has_leading_zero = false;
    bool has_underscore = false;
    bool mantissa_has_nonzero = false;
};

DecimalShape classify_decimal_body(std::string_view body) noexcept
{
    DecimalShape out{};
    if (body.empty())
    {
        return out;
    }
    std::size_t pos = 0;
    bool any_underscore = false;
    bool dummy_lz = false;
    bool dummy_nz = false;

    if (body[0] == '.')
    {
        out.is_float = true;
        ++pos;
        if (!match_decimal_group(body, pos, any_underscore, dummy_lz, out.mantissa_has_nonzero))
        {
            return {};
        }
    }
    else if (is_ascii_digit(body[0]))
    {
        if (!match_decimal_group(body, pos, any_underscore, out.int_part_has_leading_zero, out.mantissa_has_nonzero))
        {
            return {};
        }
        if (pos < body.size() && body[pos] == '.')
        {
            out.is_float = true;
            ++pos;
            if (pos < body.size() && is_ascii_digit(body[pos]))
            {
                if (!match_decimal_group(body, pos, any_underscore, dummy_lz, out.mantissa_has_nonzero))
                {
                    return {};
                }
            }
        }
    }
    else
    {
        return {};
    }

    if (pos < body.size())
    {
        if (body[pos] != 'e' && body[pos] != 'E')
        {
            return {};
        }
        out.is_float = true;
        ++pos;
        if (pos < body.size() && (body[pos] == '+' || body[pos] == '-'))
        {
            ++pos;
        }
        if (!match_decimal_group(body, pos, any_underscore, dummy_lz, dummy_nz))
        {
            return {};
        }
    }

    if (pos != body.size())
    {
        return {};
    }
    out.is_decimal = true;
    out.has_underscore = any_underscore;
    return out;
}

/// Computes the saturating effective base-10 exponent of a non-zero decimal float body
/// (such that |val| = d.xxx * 10^eff_exp with 1 <= d <= 9) to distinguish overflow from underflow.
std::int64_t effective_decimal_exponent(std::string_view body) noexcept
{
    constexpr std::int64_t kSat = 1'000'000;
    const std::size_t exp_pos = body.find_first_of("eE");
    const std::string_view mantissa = exp_pos == std::string_view::npos ? body : body.substr(0, exp_pos);
    const std::size_t dot_pos = mantissa.find('.');
    const std::size_t eff_dot = dot_pos == std::string_view::npos ? mantissa.size() : dot_pos;

    std::size_t first_nz = mantissa.size();
    for (std::size_t i = 0; i < mantissa.size(); ++i)
    {
        if (mantissa[i] >= '1' && mantissa[i] <= '9')
        {
            first_nz = i;
            break;
        }
    }
    const std::int64_t mantissa_shift =
        first_nz < eff_dot ? static_cast<std::int64_t>(eff_dot - 1 - first_nz)
                           : -static_cast<std::int64_t>(first_nz - eff_dot);

    std::int64_t explicit_exp = 0;
    if (exp_pos != std::string_view::npos)
    {
        std::size_t p = exp_pos + 1;
        bool exp_neg = false;
        if (p < body.size() && (body[p] == '+' || body[p] == '-'))
        {
            exp_neg = (body[p] == '-');
            ++p;
        }
        std::int64_t mag = 0;
        for (; p < body.size() && is_ascii_digit(body[p]); ++p)
        {
            mag = std::min(kSat, mag * 10 + static_cast<std::int64_t>(body[p] - '0'));
        }
        explicit_exp = exp_neg ? -mag : mag;
    }
    return mantissa_shift + explicit_exp;
}

bool try_parse_yaml_int(std::string_view text, bool allow_hex, YamlIntValue& out)
{
    if (text.empty())
    {
        return false;
    }

    if (allow_hex && text.size() >= 3 && text[0] == '0' && text[1] == 'x')
    {
        const std::string_view digits = text.substr(2);
        if (!std::all_of(digits.begin(), digits.end(), is_hex_digit))
        {
            return false;
        }
        out = {};
        out.is_hex = true;
        std::uint64_t uval = 0;
        const auto [ptr, ec] = std::from_chars(digits.data(), digits.data() + digits.size(), uval, 16);
        if (ec == std::errc{} && ptr == digits.data() + digits.size())
        {
            out.u64 = uval;
            if (uval <= static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max()))
            {
                out.i64 = static_cast<std::int64_t>(uval);
            }
            out.canonical_decimal = std::to_string(uval);
        }
        else
        {
            out.canonical_decimal = hex_to_canonical_decimal(digits);
        }
        return true;
    }

    bool neg = false;
    std::size_t pos = 0;
    if (text[0] == '-' || text[0] == '+')
    {
        neg = (text[0] == '-');
        pos = 1;
    }
    const std::string_view digits = text.substr(pos);
    if (digits.empty() || (digits.size() > 1 && digits[0] == '0') ||
        !std::all_of(digits.begin(), digits.end(), is_ascii_digit))
    {
        return false;
    }

    out = {};
    if (digits == "0")
    {
        out.i64 = 0;
        out.u64 = 0;
        out.canonical_decimal = "0";
        return true;
    }

    std::uint64_t mag = 0;
    const auto [ptr, ec] = std::from_chars(digits.data(), digits.data() + digits.size(), mag, 10);
    if (neg)
    {
        out.negative = true;
        out.canonical_decimal = "-" + std::string(digits);
        constexpr std::uint64_t kInt64MinMag =
            static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max()) + 1ULL;
        if (ec == std::errc{} && ptr == digits.data() + digits.size() && mag <= kInt64MinMag)
        {
            out.i64 = (mag == kInt64MinMag) ? std::numeric_limits<std::int64_t>::min()
                                            : -static_cast<std::int64_t>(mag);
        }
    }
    else
    {
        out.canonical_decimal = std::string(digits);
        if (ec == std::errc{} && ptr == digits.data() + digits.size())
        {
            out.u64 = mag;
            if (mag <= static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max()))
            {
                out.i64 = static_cast<std::int64_t>(mag);
            }
        }
    }
    return true;
}

enum class RealParseStatus
{
    NotReal,
    Ok,
    Overflow,
    UnderflowToZero,
};

RealParseStatus try_parse_yaml_real(std::string_view text, bool strict_rfc8259, double& out_value)
{
    if (text.empty())
    {
        return RealParseStatus::NotReal;
    }
    const bool neg = text[0] == '-';
    const std::string_view body = (text[0] == '+' || text[0] == '-') ? text.substr(1) : text;
    if (strict_rfc8259)
    {
        // RFC 8259 requires digits on both sides of '.'.
        if (body.empty() || body[0] == '.')
        {
            return RealParseStatus::NotReal;
        }
        if (const std::size_t dot = body.find('.');
            dot != std::string_view::npos && (dot + 1 >= body.size() || !is_ascii_digit(body[dot + 1])))
        {
            return RealParseStatus::NotReal;
        }
    }
    const DecimalShape shape = classify_decimal_body(body);
    if (!shape.is_decimal || !shape.is_float || shape.has_underscore || shape.int_part_has_leading_zero)
    {
        return RealParseStatus::NotReal;
    }

    if (!shape.mantissa_has_nonzero)
    {
        out_value = neg ? -0.0 : 0.0;
        return RealParseStatus::Ok;
    }

    const std::string_view parse_slice = text[0] == '+' ? body : text;
    double value = 0.0;
    const auto [ptr, ec] = std::from_chars(parse_slice.data(), parse_slice.data() + parse_slice.size(), value);
    if (ptr != parse_slice.data() + parse_slice.size())
    {
        return RealParseStatus::NotReal;
    }
    if (ec == std::errc::result_out_of_range)
    {
        // Per C++17 [charconv.from.chars], `value` is unmodified on result_out_of_range; determine
        // overflow vs underflow from the decimal exponent.
        return effective_decimal_exponent(body) > 0 ? RealParseStatus::Overflow : RealParseStatus::UnderflowToZero;
    }
    if (!std::isfinite(value))
    {
        return RealParseStatus::Overflow;
    }
    if (value == 0.0)
    {
        return RealParseStatus::UnderflowToZero;
    }
    out_value = value;
    return RealParseStatus::Ok;
}

} // namespace

PlainResolutionStatus resolve_yaml_plain_scalar(std::string_view text, const YamlLocation& loc,
                                                const std::string& path, YamlNode& node,
                                                std::vector<YamlContractError>& errors)
{
    if (text.empty())
    {
        node.kind = YamlNodeKind::Null;
        return PlainResolutionStatus::Ok;
    }
    if (const auto forbidden = check_forbidden_number_spelling(text); forbidden.has_value())
    {
        errors.push_back(YamlContractError{"yaml-number-spelling", *forbidden, path, std::string(text), loc});
        return PlainResolutionStatus::Error;
    }
    if (text == "null" || text == "Null" || text == "NULL" || text == "~")
    {
        node.kind = YamlNodeKind::Null;
        return PlainResolutionStatus::Ok;
    }
    if (text == "true" || text == "True" || text == "TRUE")
    {
        node.kind = YamlNodeKind::Bool;
        node.bool_value = true;
        return PlainResolutionStatus::Ok;
    }
    if (text == "false" || text == "False" || text == "FALSE")
    {
        node.kind = YamlNodeKind::Bool;
        node.bool_value = false;
        return PlainResolutionStatus::Ok;
    }

    YamlIntValue iv;
    if (try_parse_yaml_int(text, /*allow_hex=*/true, iv))
    {
        node.kind = YamlNodeKind::Int;
        node.int_value = std::move(iv);
        return PlainResolutionStatus::Ok;
    }

    double rv = 0.0;
    const RealParseStatus rstatus = try_parse_yaml_real(text, /*strict_rfc8259=*/false, rv);
    if (rstatus == RealParseStatus::Ok)
    {
        node.kind = YamlNodeKind::Real;
        node.real_value = rv;
        return PlainResolutionStatus::Ok;
    }
    if (rstatus == RealParseStatus::Overflow)
    {
        errors.push_back(YamlContractError{
            "yaml-number-range", "real number '" + std::string(text) + "' overflows 64-bit floating-point range",
            path, std::string(text), loc});
        return PlainResolutionStatus::Error;
    }
    if (rstatus == RealParseStatus::UnderflowToZero)
    {
        errors.push_back(YamlContractError{
            "yaml-number-range", "non-zero real number '" + std::string(text) + "' underflows to zero",
            path, std::string(text), loc});
        return PlainResolutionStatus::Error;
    }

    node.kind = YamlNodeKind::String;
    node.string_value = std::string(text);
    return PlainResolutionStatus::Ok;
}

PlainResolutionStatus resolve_json_plain_scalar(std::string_view text, const YamlLocation& loc,
                                                const std::string& path, YamlNode& node,
                                                std::vector<YamlContractError>& errors)
{
    if (text == "null")
    {
        node.kind = YamlNodeKind::Null;
        return PlainResolutionStatus::Ok;
    }
    if (text == "true")
    {
        node.kind = YamlNodeKind::Bool;
        node.bool_value = true;
        return PlainResolutionStatus::Ok;
    }
    if (text == "false")
    {
        node.kind = YamlNodeKind::Bool;
        node.bool_value = false;
        return PlainResolutionStatus::Ok;
    }
    if (!text.empty() && text[0] != '+')
    {
        YamlIntValue iv;
        if (try_parse_yaml_int(text, /*allow_hex=*/false, iv))
        {
            node.kind = YamlNodeKind::Int;
            node.int_value = std::move(iv);
            return PlainResolutionStatus::Ok;
        }
        double rv = 0.0;
        const RealParseStatus rstatus = try_parse_yaml_real(text, /*strict_rfc8259=*/true, rv);
        if (rstatus == RealParseStatus::Ok)
        {
            node.kind = YamlNodeKind::Real;
            node.real_value = rv;
            return PlainResolutionStatus::Ok;
        }
        if (rstatus == RealParseStatus::Overflow)
        {
            errors.push_back(YamlContractError{
                "yaml-number-range", "JSON number '" + std::string(text) + "' overflows 64-bit floating-point range",
                path, std::string(text), loc});
            return PlainResolutionStatus::Error;
        }
        if (rstatus == RealParseStatus::UnderflowToZero)
        {
            errors.push_back(YamlContractError{
                "yaml-number-range", "non-zero JSON number '" + std::string(text) + "' underflows to zero",
                path, std::string(text), loc});
            return PlainResolutionStatus::Error;
        }
    }

    errors.push_back(YamlContractError{
        "yaml-syntax", "invalid JSON scalar '" + std::string(text) + "'", path, std::string(text), loc});
    return PlainResolutionStatus::Error;
}

std::optional<std::string> check_forbidden_number_spelling(std::string_view plain_text)
{
    if (plain_text.empty())
    {
        return std::nullopt;
    }
    if (plain_text == ".nan" || plain_text == ".NaN" || plain_text == ".NAN")
    {
        return "non-finite value '" + std::string(plain_text) + "' is not allowed; quote it if intended as text";
    }
    const bool has_sign = plain_text[0] == '+' || plain_text[0] == '-';
    const std::string_view body = has_sign ? plain_text.substr(1) : plain_text;
    if (body.empty())
    {
        return std::nullopt;
    }
    if (body == ".inf" || body == ".Inf" || body == ".INF")
    {
        return "non-finite value '" + std::string(plain_text) + "' is not allowed; quote it if intended as text";
    }

    if (body.size() >= 3 && body[0] == '0')
    {
        const char p = body[1];
        const std::string_view digits = body.substr(2);
        if ((p == 'b' || p == 'B') && is_radix_digit_token(digits, is_bin_digit))
        {
            return "binary integer '" + std::string(plain_text) +
                   "' is unsupported; write a decimal or lowercase 0x hexadecimal integer";
        }
        if ((p == 'o' || p == 'O') && is_radix_digit_token(digits, is_oct_digit))
        {
            return "octal integer '" + std::string(plain_text) +
                   "' is unsupported; write a decimal or lowercase 0x hexadecimal integer";
        }
        if ((p == 'x' || p == 'X') && is_radix_digit_token(digits, is_hex_digit))
        {
            if (has_sign)
            {
                return "signed hexadecimal integer '" + std::string(plain_text) +
                       "' is unsupported; write negative integers in decimal and hex without a sign";
            }
            if (p == 'X')
            {
                return "uppercase hexadecimal prefix in '" + std::string(plain_text) +
                       "' is unsupported; use lowercase 0x";
            }
            if (digits.find('_') != std::string_view::npos)
            {
                return "underscore digit separator in '" + std::string(plain_text) +
                       "' is unsupported; remove '_'";
            }
            return std::nullopt;
        }
    }

    const DecimalShape shape = classify_decimal_body(body);
    if (shape.is_decimal)
    {
        if (shape.has_underscore)
        {
            return "underscore digit separator in '" + std::string(plain_text) + "' is unsupported; remove '_'";
        }
        if (shape.int_part_has_leading_zero)
        {
            return "leading zero in '" + std::string(plain_text) +
                   "' is ambiguous; remove the leading zero or quote it as a string";
        }
    }
    return std::nullopt;
}

std::optional<bool> YamlNode::as_bool() const noexcept
{
    return kind == YamlNodeKind::Bool ? std::optional<bool>{bool_value} : std::nullopt;
}

std::optional<std::int64_t> YamlNode::as_int64() const noexcept
{
    return kind == YamlNodeKind::Int ? int_value.i64 : std::nullopt;
}

std::optional<std::uint64_t> YamlNode::as_uint64() const noexcept
{
    return kind == YamlNodeKind::Int ? int_value.u64 : std::nullopt;
}

std::optional<double> YamlNode::as_real() const noexcept
{
    if (kind == YamlNodeKind::Real)
    {
        return real_value;
    }
    if (kind == YamlNodeKind::Int)
    {
        if (int_value.i64.has_value())
        {
            return static_cast<double>(*int_value.i64);
        }
        if (int_value.u64.has_value())
        {
            return static_cast<double>(*int_value.u64);
        }
    }
    return std::nullopt;
}

std::optional<std::string_view> YamlNode::as_string() const noexcept
{
    return kind == YamlNodeKind::String ? std::optional<std::string_view>{string_value} : std::nullopt;
}

const YamlMapEntry* YamlNode::find_entry(std::string_view key) const noexcept
{
    if (kind != YamlNodeKind::Mapping)
    {
        return nullptr;
    }
    for (const YamlMapEntry& entry : mapping_entries)
    {
        if (entry.key == key)
        {
            return &entry;
        }
    }
    return nullptr;
}

const YamlNode* YamlNode::find(std::string_view key) const noexcept
{
    const YamlMapEntry* entry = find_entry(key);
    return entry != nullptr ? entry->value.get() : nullptr;
}

} // namespace vehicle_sil::config::detail
