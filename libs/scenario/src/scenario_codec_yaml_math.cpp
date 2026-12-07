// SPDX-License-Identifier: MIT
//
// Numeric, rational, bit-layout, and indicator-profile helpers for Codec YAML parsing.
#include "scenario_codec_yaml_math.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <cmath>
#include <limits>
#include <utility>

namespace vehicle_sil::scenario::codec_yaml_detail {
namespace {

UInt128 gcd_u128(UInt128 a, UInt128 b) noexcept
{
    while (!b.is_zero())
    {
        const UInt128 r = a % b;
        a = b;
        b = r;
    }
    return a;
}

bool mul_i128_checked(Int128 a, Int128 b, Int128& out) noexcept
{
    if (a.is_zero() || b.is_zero())
    {
        out = 0;
        return true;
    }
    constexpr UInt128 kLimit = UInt128{1u} << 126u;
    const UInt128 ua = a.abs_u128();
    const UInt128 ub = b.abs_u128();
    if (ua > kLimit / ub)
    {
        return false;
    }
    out = a * b;
    return true;
}

bool add_i128_checked(Int128 a, Int128 b, Int128& out) noexcept
{
    constexpr Int128 kLimit = Int128::pow2(126u);
    if ((b > Int128{0} && a > kLimit - b) || (b < Int128{0} && a < -kLimit - b))
    {
        return false;
    }
    out = a + b;
    return true;
}

/// Converts a finite integer-valued double to Int128 clamped to [clamp_lo - 1, clamp_hi + 1].
/// Handles values at or beyond +/- 2^64 without signed/unsigned cast UB.
Int128 integer_double_clamped(double v, Int128 clamp_lo, Int128 clamp_hi) noexcept
{
    const Int128 lo_out = clamp_lo - Int128{1};
    const Int128 hi_out = clamp_hi + Int128{1};
    if (!std::isfinite(v) || v < -1e20)
    {
        return lo_out;
    }
    if (v > 1e20)
    {
        return hi_out;
    }
    constexpr double kTwo64 = 18446744073709551616.0; // exact 2^64 in IEEE-754 binary64
    const bool neg = v < 0.0;
    const double mag = neg ? -v : v;
    double hi_d = std::floor(mag / kTwo64);
    double rem = mag - hi_d * kTwo64;
    if (rem >= kTwo64)
    {
        hi_d += 1.0;
        rem -= kTwo64;
    }
    if (rem < 0.0)
    {
        rem = 0.0;
    }
    const UInt128 u{static_cast<std::uint64_t>(hi_d), static_cast<std::uint64_t>(rem)};
    const Int128 iv = neg ? -Int128::from_u128(u) : Int128::from_u128(u);
    return std::clamp(iv, lo_out, hi_out);
}

ProfileRule make_j1939_bytes_rule(std::uint8_t length)
{
    const unsigned rest = static_cast<unsigned>(length - 8u);
    const UInt128 low = (UInt128{1u} << rest) - UInt128{1u};
    const Int128 top = Int128::pow2(length) - Int128{1};
    const auto band = [rest, low](std::uint64_t hi_byte) {
        return Int128::from_u128((UInt128{hi_byte} << rest) | low);
    };
    const auto start = [rest](std::uint64_t hi_byte) { return Int128::from_u128(UInt128{hi_byte} << rest); };

    ProfileRule rule;
    rule.lengths = std::set<std::uint8_t>{length};
    rule.is_signed = false;
    rule.values = {
        {"parameter_specific", RawSpecialSpec{start(0xFBu), band(0xFBu), std::nullopt}},
        {"reserved", RawSpecialSpec{start(0xFCu), band(0xFDu), std::nullopt}},
        {"error", RawSpecialSpec{start(0xFEu), band(0xFEu), std::nullopt}},
        {"not_available", RawSpecialSpec{start(0xFFu), top, top}},
    };
    return rule;
}

} // namespace

void fail(const std::string& where, const std::string& msg)
{
    throw CodecYamlError(where + ": " + msg);
}

std::string int128_to_string(Int128 v)
{
    if (v.is_zero())
    {
        return "0";
    }
    const bool neg = v.is_neg();
    UInt128 mag = v.abs_u128();
    std::string out;
    while (!mag.is_zero())
    {
        const auto [q, r] = UInt128::divmod(mag, UInt128{10u});
        out.push_back(static_cast<char>('0' + static_cast<int>(r.lo)));
        mag = q;
    }
    if (neg)
    {
        out.push_back('-');
    }
    std::reverse(out.begin(), out.end());
    return out;
}

std::string hex_raw(Int128 value, std::uint8_t length)
{
    const UInt128 mask =
        length >= 64u ? UInt128{0xFFFFFFFFFFFFFFFFULL} : ((UInt128{1u} << static_cast<unsigned>(length)) - UInt128{1u});
    const std::uint64_t bits = (value.bits & mask).lo;
    static constexpr char kHex[] = "0123456789ABCDEF";
    std::string hex;
    std::uint64_t tmp = bits;
    do
    {
        hex.push_back(kHex[tmp & 0xFu]);
        tmp >>= 4u;
    } while (tmp != 0);
    std::reverse(hex.begin(), hex.end());
    if (value.is_neg())
    {
        return int128_to_string(value) + " (0x" + hex + ")";
    }
    return "0x" + hex;
}

Rational Rational::from_int(Int128 n) noexcept
{
    Rational r;
    r.exact = true;
    r.num = n;
    r.den = 1;
    r.approx = n.to_double();
    return r;
}

Rational Rational::from_double(double d) noexcept
{
    Rational r;
    r.exact = false;
    r.approx = d;
    return r;
}

void Rational::normalize() noexcept
{
    if (!exact)
    {
        return;
    }
    if (den < Int128{0})
    {
        num = -num;
        den = -den;
    }
    if (num.is_zero())
    {
        den = 1;
        approx = 0.0;
        return;
    }
    const UInt128 g = gcd_u128(num.abs_u128(), den.abs_u128());
    if (g > UInt128{1u})
    {
        const Int128 ig = Int128::from_u128(g);
        num /= ig;
        den /= ig;
    }
    approx = num.to_double() / den.to_double();
}

Rational rational_sub(const Rational& a, const Rational& b) noexcept
{
    if (!a.exact || !b.exact)
    {
        return Rational::from_double(a.approx - b.approx);
    }
    Int128 lhs = 0;
    Int128 rhs = 0;
    Int128 num = 0;
    Int128 den = 0;
    if (!mul_i128_checked(a.num, b.den, lhs) || !mul_i128_checked(b.num, a.den, rhs) ||
        !add_i128_checked(lhs, -rhs, num) || !mul_i128_checked(a.den, b.den, den))
    {
        return Rational::from_double(a.approx - b.approx);
    }
    Rational r;
    r.exact = true;
    r.num = num;
    r.den = den;
    r.normalize();
    return r;
}

Rational rational_div(const Rational& a, const Rational& b) noexcept
{
    if (!a.exact || !b.exact)
    {
        return Rational::from_double(a.approx / b.approx);
    }
    Int128 num = 0;
    Int128 den = 0;
    if (!mul_i128_checked(a.num, b.den, num) || !mul_i128_checked(a.den, b.num, den) || den.is_zero())
    {
        return Rational::from_double(a.approx / b.approx);
    }
    Rational r;
    r.exact = true;
    r.num = num;
    r.den = den;
    r.normalize();
    return r;
}

Int128 rational_floor_clamped(const Rational& r, Int128 clamp_lo, Int128 clamp_hi) noexcept
{
    if (r.exact)
    {
        Int128 q = r.num / r.den;
        const Int128 rem = r.num % r.den;
        if (rem < Int128{0})
        {
            --q;
        }
        return std::clamp(q, clamp_lo - Int128{1}, clamp_hi + Int128{1});
    }
    return integer_double_clamped(std::floor(r.approx), clamp_lo, clamp_hi);
}

Int128 rational_ceil_clamped(const Rational& r, Int128 clamp_lo, Int128 clamp_hi) noexcept
{
    if (r.exact)
    {
        Int128 q = r.num / r.den;
        const Int128 rem = r.num % r.den;
        if (rem > Int128{0})
        {
            ++q;
        }
        return std::clamp(q, clamp_lo - Int128{1}, clamp_hi + Int128{1});
    }
    return integer_double_clamped(std::ceil(r.approx), clamp_lo, clamp_hi);
}

bool parse_strict_bool(std::string_view text, bool quoted, bool& out) noexcept
{
    if (quoted)
    {
        return false;
    }
    if (text == "true" || text == "True" || text == "TRUE")
    {
        out = true;
        return true;
    }
    if (text == "false" || text == "False" || text == "FALSE")
    {
        out = false;
        return true;
    }
    return false;
}

bool parse_strict_decimal_int128(std::string_view text, bool allow_sign, Int128& out) noexcept
{
    if (text.empty())
    {
        return false;
    }
    bool neg = false;
    std::size_t pos = 0;
    if (allow_sign && (text[pos] == '+' || text[pos] == '-'))
    {
        neg = (text[pos] == '-');
        ++pos;
    }
    if (pos >= text.size())
    {
        return false;
    }
    if (text[pos] == '0')
    {
        if (pos + 1 != text.size())
        {
            return false;
        }
        out = 0;
        return true;
    }
    if (text[pos] < '1' || text[pos] > '9')
    {
        return false;
    }
    UInt128 mag{0u};
    constexpr UInt128 kMaxMag = UInt128{1u} << 120u;
    const UInt128 ubase{10u};
    for (std::size_t i = pos; i < text.size(); ++i)
    {
        const char c = text[i];
        if (c < '0' || c > '9')
        {
            return false;
        }
        const UInt128 udigit{static_cast<std::uint64_t>(c - '0')};
        if (mag > (kMaxMag - udigit) / ubase)
        {
            return false;
        }
        mag = mag * ubase + udigit;
    }
    out = neg ? -Int128::from_u128(mag) : Int128::from_u128(mag);
    return true;
}

bool parse_strict_int128(std::string_view text, Int128& out) noexcept
{
    if (text.empty())
    {
        return false;
    }
    if (text.size() >= 3 && text[0] == '0' && text[1] == 'x')
    {
        UInt128 mag{0u};
        constexpr UInt128 kMaxMag = UInt128{1u} << 65u;
        const UInt128 ubase{16u};
        for (std::size_t i = 2; i < text.size(); ++i)
        {
            const char c = text[i];
            unsigned digit = 0;
            if (c >= '0' && c <= '9') digit = static_cast<unsigned>(c - '0');
            else if (c >= 'a' && c <= 'f') digit = static_cast<unsigned>(10 + (c - 'a'));
            else if (c >= 'A' && c <= 'F') digit = static_cast<unsigned>(10 + (c - 'A'));
            else return false;
            const UInt128 udigit{digit};
            if (mag > (kMaxMag - udigit) / ubase)
            {
                return false;
            }
            mag = mag * ubase + udigit;
        }
        out = Int128::from_u128(mag);
        return true;
    }
    return parse_strict_decimal_int128(text, true, out);
}

bool parse_decimal_rational(std::string_view raw, bool allow_fraction, Rational& out) noexcept
{
    constexpr std::size_t kMaxRationalChars = 256;
    constexpr int kMaxRationalExponent = 1000;
    if (raw.empty() || raw.size() > kMaxRationalChars)
    {
        return false;
    }

    if (allow_fraction)
    {
        if (const auto slash = raw.find('/'); slash != std::string_view::npos)
        {
            if (raw.find('/', slash + 1) != std::string_view::npos) return false;
            Int128 num = 0;
            Int128 den = 0;
            const std::string_view left = raw.substr(0, slash);
            const std::string_view right = raw.substr(slash + 1);
            // Match Python _EXACT_FRAC_STR_RE: ^([+-]?(?:0|[1-9][0-9]*))/([1-9][0-9]*)$
            if (!parse_strict_decimal_int128(left, true, num) ||
                !parse_strict_decimal_int128(right, false, den) || den <= Int128{0})
            {
                return false;
            }
            Rational r;
            r.exact = true;
            r.num = num;
            r.den = den;
            r.normalize();
            if (!std::isfinite(r.approx) || (!num.is_zero() && r.approx == 0.0)) return false;
            out = r;
            return true;
        }
    }

    // Match Python _EXACT_DEC_STR_RE:
    // ^[+-]?(?:(?:0|[1-9][0-9]*)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE]([+-]?[0-9]+))?$
    std::size_t i = 0;
    bool neg = false;
    if (raw[i] == '+' || raw[i] == '-')
    {
        neg = (raw[i] == '-');
        ++i;
    }
    if (i >= raw.size()) return false;

    Int128 mantissa = 0;
    int frac_digits = 0;
    bool exact_ok = true;
    bool has_int_digits = false;
    bool has_frac_digits = false;
    constexpr Int128 kMantLimit = Int128::pow2(120u);

    const auto push_digit = [&](char c) {
        if (exact_ok)
        {
            const Int128 d{c - '0'};
            if (mantissa > (kMantLimit - d) / Int128{10})
            {
                exact_ok = false;
            }
            else
            {
                mantissa = mantissa * Int128{10} + d;
            }
        }
    };

    if (raw[i] == '0')
    {
        has_int_digits = true;
        ++i;
        if (i < raw.size() && raw[i] >= '0' && raw[i] <= '9')
        {
            return false; // Reject leading-zero decimals such as "010" or "00.5"
        }
    }
    else if (raw[i] >= '1' && raw[i] <= '9')
    {
        has_int_digits = true;
        while (i < raw.size() && raw[i] >= '0' && raw[i] <= '9')
        {
            push_digit(raw[i]);
            ++i;
        }
    }

    if (i < raw.size() && raw[i] == '.')
    {
        ++i;
        const std::size_t frac_start = i;
        while (i < raw.size() && raw[i] >= '0' && raw[i] <= '9')
        {
            has_frac_digits = true;
            ++i;
        }
        if (!has_int_digits && !has_frac_digits) return false;
        std::size_t frac_end = i;
        while (frac_end > frac_start && raw[frac_end - 1] == '0')
        {
            --frac_end;
        }
        for (std::size_t k = frac_start; k < frac_end && exact_ok; ++k)
        {
            push_digit(raw[k]);
            if (exact_ok) ++frac_digits;
        }
    }
    else if (!has_int_digits)
    {
        return false;
    }

    int parsed_exp = 0;
    if (i < raw.size())
    {
        if (raw[i] != 'e' && raw[i] != 'E') return false;
        ++i;
        if (i >= raw.size()) return false;
        bool exp_neg = false;
        if (raw[i] == '+' || raw[i] == '-')
        {
            exp_neg = (raw[i] == '-');
            ++i;
        }
        if (i >= raw.size() || raw[i] < '0' || raw[i] > '9') return false;
        int exp_mag = 0;
        while (i < raw.size())
        {
            if (raw[i] < '0' || raw[i] > '9') return false;
            if (exp_mag <= kMaxRationalExponent)
            {
                exp_mag = exp_mag * 10 + (raw[i] - '0');
            }
            ++i;
        }
        if (exp_mag > kMaxRationalExponent) return false;
        parsed_exp = exp_neg ? -exp_mag : exp_mag;
    }

    std::string_view float_view = raw;
    if (float_view.front() == '+')
    {
        float_view.remove_prefix(1);
    }
    double dval = 0.0;
    const auto [ptr, ec] = std::from_chars(float_view.data(), float_view.data() + float_view.size(), dval);
    if (ec != std::errc{} || ptr != float_view.data() + float_view.size() || !std::isfinite(dval)) return false;

    const bool any_nonzero = std::any_of(raw.begin(), raw.end(), [exp_pos = raw.find_first_of("eE"), base = raw.data()](const char& c) {
        const std::size_t idx = static_cast<std::size_t>(&c - base);
        return (exp_pos == std::string_view::npos || idx < exp_pos) && c >= '1' && c <= '9';
    });
    if (any_nonzero && dval == 0.0) return false;
    if (!any_nonzero)
    {
        out = Rational::from_int(0);
        return true;
    }

    const int exp10 = parsed_exp - frac_digits;
    if (exact_ok && exp10 >= -36 && exp10 <= 36)
    {
        Int128 num = neg ? -mantissa : mantissa;
        Int128 den = 1;
        bool ok = true;
        for (int k = 0; k < exp10 && ok; ++k) ok = mul_i128_checked(num, Int128{10}, num);
        for (int k = 0; k < -exp10 && ok; ++k) ok = mul_i128_checked(den, Int128{10}, den);
        if (ok)
        {
            Rational r;
            r.exact = true;
            r.num = num;
            r.den = den;
            r.normalize();
            r.approx = dval;
            out = r;
            return true;
        }
    }
    out = Rational::from_double(dval);
    return true;
}

bool is_special_name(std::string_view name) noexcept
{
    if (name.empty()) return false;
    const char c0 = name[0];
    if (!((c0 >= 'a' && c0 <= 'z') || c0 == '_')) return false;
    for (std::size_t i = 1; i < name.size(); ++i)
    {
        const char c = name[i];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) return false;
    }
    return true;
}

std::vector<std::uint32_t> bit_positions(std::uint32_t start, std::uint8_t length, bool big_endian)
{
    std::vector<std::uint32_t> result;
    result.reserve(length);
    if (!big_endian)
    {
        for (std::uint32_t i = 0; i < length; ++i) result.push_back(start + i);
        return result;
    }
    std::uint32_t pos = start;
    for (std::uint32_t i = 0; i < length; ++i)
    {
        result.push_back(pos);
        pos = (pos % 8u) != 0u ? (pos - 1u) : (pos + 15u);
    }
    return result;
}

std::map<std::string, std::vector<ProfileRule>> builtin_profiles()
{
    std::map<std::string, std::vector<ProfileRule>> out;
    ProfileRule two_bit;
    two_bit.lengths = std::set<std::uint8_t>{2};
    two_bit.is_signed = false;
    two_bit.values = {
        {"error", RawSpecialSpec{Int128{2}, Int128{2}, std::nullopt}},
        {"not_available", RawSpecialSpec{Int128{3}, Int128{3}, std::nullopt}},
    };
    out["j1939"] = {
        make_j1939_bytes_rule(8),
        make_j1939_bytes_rule(16),
        make_j1939_bytes_rule(32),
        std::move(two_bit),
    };
    return out;
}

Int128 fit_raw_value(const std::string& where, Int128 value, std::uint8_t length, bool is_signed)
{
    if (is_signed)
    {
        const Int128 half = Int128::pow2(static_cast<unsigned>(length - 1u));
        const Int128 low = -half;
        const Int128 high = half - Int128{1};
        const Int128 span = Int128::pow2(length);
        const Int128 unsigned_top = span - Int128{1};
        if (low <= value && value <= high) return value;
        if (value > high && value <= unsigned_top) return value - span;
        fail(where, int128_to_string(value) + " does not fit in a " + std::to_string(length) + "-bit signed signal");
    }
    const Int128 top = Int128::pow2(length) - Int128{1};
    if (value < Int128{0} || value > top)
    {
        fail(where, int128_to_string(value) + " does not fit in a " + std::to_string(length) + "-bit unsigned signal");
    }
    return value;
}

std::vector<FittedSpecial> fit_specials(
    const std::string& where,
    const std::vector<std::pair<std::string, RawSpecialSpec>>& values,
    std::uint8_t length, bool is_signed, const std::string& source)
{
    std::vector<FittedSpecial> out;
    out.reserve(values.size());
    for (const auto& [name, spec] : values)
    {
        const std::string w = where + ": special value '" + name + "' (" + source + ")";
        const Int128 first_raw = fit_raw_value(w, spec.first, length, is_signed);
        const Int128 last_raw = fit_raw_value(w, spec.last, length, is_signed);
        if (first_raw > last_raw)
        {
            fail(w, "the range is reversed as raw values (" + int128_to_string(first_raw) + " > " +
                        int128_to_string(last_raw) + ")");
        }
        Int128 send_raw = first_raw;
        if (spec.send)
        {
            send_raw = fit_raw_value(w + " send", *spec.send, length, is_signed);
            if (send_raw < first_raw || send_raw > last_raw)
            {
                fail(w, "send " + int128_to_string(*spec.send) + " is outside the range");
            }
        }
        out.push_back(FittedSpecial{name, first_raw, last_raw, send_raw});
    }
    auto ordered = out;
    std::sort(ordered.begin(), ordered.end(),
              [](const FittedSpecial& a, const FittedSpecial& b) { return a.first < b.first; });
    for (std::size_t i = 1; i < ordered.size(); ++i)
    {
        if (ordered[i].first <= ordered[i - 1].last)
        {
            fail(where, "special values '" + ordered[i - 1].name + "' and '" + ordered[i].name + "' overlap (" +
                            source + ")");
        }
    }
    return out;
}

void narrow_without_specials(const std::string& where, Int128& low, Int128& high,
                             const std::vector<FittedSpecial>& specials, const std::string& source,
                             std::uint8_t length)
{
    bool changed = true;
    while (changed)
    {
        changed = false;
        for (const auto& sp : specials)
        {
            if (low > high || sp.last < low || sp.first > high) continue;
            if (sp.last >= high)
            {
                high = sp.first - Int128{1};
                changed = true;
            }
            else if (sp.first <= low)
            {
                low = sp.last + Int128{1};
                changed = true;
            }
        }
    }
    if (low > high)
    {
        fail(where, "the special values (" + source + ") leave no valid value (min, max)");
    }
    for (const auto& sp : specials)
    {
        if (sp.first <= high && sp.last >= low)
        {
            const std::string shown =
                sp.first == sp.last ? hex_raw(sp.first, length)
                                    : (hex_raw(sp.first, length) + " .. " + hex_raw(sp.last, length));
            fail(where, "special value '" + sp.name + "' (" + shown + ", " + source +
                            ") lies inside the valid range " + hex_raw(low, length) + " .. " +
                            hex_raw(high, length) + ": set 'min' and 'max' around it");
        }
    }
}

const ProfileRule* matching_rule(const std::vector<ProfileRule>& rules, std::uint8_t length, bool is_signed) noexcept
{
    for (const auto& rule : rules)
    {
        const bool len_ok = !rule.lengths || rule.lengths->contains(length);
        const bool sign_ok = !rule.is_signed || *rule.is_signed == is_signed;
        if (len_ok && sign_ok) return &rule;
    }
    return nullptr;
}

void check_profile_used(const std::string& where, const std::string& name, const std::string& scope,
                        const std::vector<InheritingSig>& inheriting, const std::set<std::string>& defined)
{
    if (!defined.contains(name) || inheriting.empty()) return;
    for (const auto& s : inheriting)
    {
        if (s.matched) return;
    }
    std::set<std::string> kinds;
    for (const auto& s : inheriting)
    {
        kinds.insert(std::to_string(s.length) + "-bit " + (s.is_signed ? "signed" : "unsigned"));
    }
    std::string list;
    for (const auto& k : kinds) list += (list.empty() ? "" : ", ") + k;
    fail(where, "profile '" + name + "' of the " + scope + " has no rule for any of its signals (" + list +
                    "): check its 'when'");
}

} // namespace vehicle_sil::scenario::codec_yaml_detail
