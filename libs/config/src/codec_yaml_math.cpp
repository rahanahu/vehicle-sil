// SPDX-License-Identifier: MIT
//
// Numeric, rational, bit-layout, and indicator-profile helpers for Codec YAML parsing.
#include "codec_yaml_math.hpp"

#include <algorithm>
#include <cmath>
#include <limits>
#include <utility>

namespace vehicle_sil::config::codec_yaml_detail {
namespace {

constexpr bool is_ascii_digit(char ch) noexcept { return ch >= '0' && ch <= '9'; }

/// Validates strict unsigned/signed decimal integer syntax: `0` or `[1-9][0-9]*` (optional leading sign).
bool split_strict_decimal_int(std::string_view text, bool allow_sign, bool& neg, std::string_view& digits) noexcept
{
    if (text.empty())
    {
        return false;
    }
    neg = false;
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
    const std::string_view body = text.substr(pos);
    if (body[0] == '0')
    {
        if (body.size() != 1)
        {
            return false;
        }
        neg = false;
        digits = body;
        return true;
    }
    for (const char c : body)
    {
        if (!is_ascii_digit(c))
        {
            return false;
        }
    }
    digits = body;
    return true;
}

/// Exact IEEE-754 binary64 round-to-nearest-ties-to-even conversion of `(-1)^neg * num / den` (`den > 0`).
/// Matches Python's `float(Fraction(num, den))`, including subnormals, tie-to-even, and overflow/underflow.
double big_ratio_to_double(bool neg, const BigUint& num, const BigUint& den)
{
    if (num.is_zero())
    {
        return 0.0;
    }
    const std::int64_t bn = static_cast<std::int64_t>(num.bit_length());
    const std::int64_t bd = static_cast<std::int64_t>(den.bit_length());
    std::int64_t e = bn - bd;

    if (e > 1024)
    {
        return neg ? -std::numeric_limits<double>::infinity() : std::numeric_limits<double>::infinity();
    }
    if (e < -1075)
    {
        return 0.0;
    }

    // Refine e so that 2^e <= num / den < 2^(e + 1).
    if (e >= 0)
    {
        const BigUint shifted_den = BigUint::shift_left(den, static_cast<std::size_t>(e));
        if (BigUint::compare(num, shifted_den) < 0)
        {
            --e;
        }
    }
    else
    {
        const BigUint shifted_num = BigUint::shift_left(num, static_cast<std::size_t>(-e));
        if (BigUint::compare(shifted_num, den) < 0)
        {
            --e;
        }
    }

    if (e > 1023)
    {
        return neg ? -std::numeric_limits<double>::infinity() : std::numeric_limits<double>::infinity();
    }
    if (e < -1075)
    {
        return 0.0;
    }

    // Normal: e in [-1022, 1023] -> k = e - 52 (53-bit significand).
    // Subnormal: e in [-1075, -1023] -> k = -1074 (significand in [0, 2^52]).
    const std::int64_t k = (e >= -1022) ? (e - 52) : -1074;
    BigUint dividend;
    BigUint divisor;
    if (k >= 0)
    {
        dividend = num;
        divisor = BigUint::shift_left(den, static_cast<std::size_t>(k));
    }
    else
    {
        dividend = BigUint::shift_left(num, static_cast<std::size_t>(-k));
        divisor = den;
    }

    auto [q_big, rem] = BigUint::divmod(dividend, divisor);
    std::uint64_t q = q_big.to_u64_unchecked();

    const BigUint twice_rem = BigUint::shift_left(rem, 1u);
    const int cmp = BigUint::compare(twice_rem, divisor);
    if (cmp > 0 || (cmp == 0 && (q & 1ULL) != 0ULL))
    {
        ++q;
    }

    int final_exp = static_cast<int>(k);
    if (e >= -1022 && q == (std::uint64_t{1} << 53u))
    {
        q >>= 1u;
        ++final_exp;
        if (final_exp + 52 > 1023)
        {
            return neg ? -std::numeric_limits<double>::infinity() : std::numeric_limits<double>::infinity();
        }
    }

    if (q == 0ULL)
    {
        return 0.0;
    }
    const double mag = std::ldexp(static_cast<double>(q), final_exp);
    return neg ? -mag : mag;
}

Int128 clamp_big_quotient(bool neg, const BigUint& mag, Int128 clamp_lo, Int128 clamp_hi) noexcept
{
    const Int128 lo_out = clamp_lo - Int128{1};
    const Int128 hi_out = clamp_hi + Int128{1};
    constexpr UInt128 kMaxMag = UInt128{1u} << 70u;
    const UInt128 clamped_u = mag.to_u128_clamped(kMaxMag);
    const Int128 iv = neg ? -Int128::from_u128(clamped_u) : Int128::from_u128(clamped_u);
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

void fail(const std::string& where, const std::string& msg, std::size_t line)
{
    throw CodecYamlError(where + ": " + msg, line);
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

std::string hex_pgn(std::uint32_t pgn)
{
    static constexpr char kHex[] = "0123456789ABCDEF";
    std::string digits;
    std::uint32_t v = pgn;
    do
    {
        digits.push_back(kHex[v & 0xFu]);
        v >>= 4u;
    } while (v != 0u);
    while (digits.size() < 4u)
    {
        digits.push_back('0');
    }
    std::reverse(digits.begin(), digits.end());
    return "0x" + digits;
}

BigUint::BigUint(std::uint64_t v)
{
    if (v != 0)
    {
        limbs_.push_back(static_cast<std::uint32_t>(v & 0xFFFFFFFFULL));
        if (v > 0xFFFFFFFFULL)
        {
            limbs_.push_back(static_cast<std::uint32_t>(v >> 32u));
        }
    }
}

BigUint BigUint::from_u128(UInt128 u)
{
    BigUint out;
    if (u.is_zero())
    {
        return out;
    }
    out.limbs_.push_back(static_cast<std::uint32_t>(u.lo & 0xFFFFFFFFULL));
    out.limbs_.push_back(static_cast<std::uint32_t>(u.lo >> 32u));
    out.limbs_.push_back(static_cast<std::uint32_t>(u.hi & 0xFFFFFFFFULL));
    out.limbs_.push_back(static_cast<std::uint32_t>(u.hi >> 32u));
    out.normalize();
    return out;
}

BigUint BigUint::from_decimal_digits(std::string_view digits)
{
    BigUint mag;
    std::size_t idx = 0;
    while (idx < digits.size() && digits[idx] == '0')
    {
        ++idx;
    }
    while (idx < digits.size())
    {
        const std::size_t chunk_len = std::min<std::size_t>(9u, digits.size() - idx);
        std::uint32_t pow10 = 1u;
        std::uint32_t chunk = 0u;
        for (std::size_t k = 0; k < chunk_len; ++k)
        {
            pow10 *= 10u;
            chunk = chunk * 10u + static_cast<std::uint32_t>(digits[idx + k] - '0');
        }
        mag.mul_u32(pow10);
        mag.add_u32(chunk);
        idx += chunk_len;
    }
    return mag;
}

std::size_t BigUint::bit_length() const noexcept
{
    if (limbs_.empty())
    {
        return 0;
    }
    return (limbs_.size() - 1u) * 32u + static_cast<std::size_t>(std::bit_width(limbs_.back()));
}

std::uint64_t BigUint::to_u64_unchecked() const noexcept
{
    std::uint64_t out = 0;
    if (!limbs_.empty())
    {
        out = limbs_[0];
    }
    if (limbs_.size() >= 2u)
    {
        out |= (static_cast<std::uint64_t>(limbs_[1]) << 32u);
    }
    return out;
}

UInt128 BigUint::to_u128_clamped(UInt128 max_val) const noexcept
{
    if (limbs_.size() > 4u)
    {
        return max_val;
    }
    std::uint64_t lo = 0;
    std::uint64_t hi = 0;
    if (limbs_.size() >= 1u) lo |= static_cast<std::uint64_t>(limbs_[0]);
    if (limbs_.size() >= 2u) lo |= (static_cast<std::uint64_t>(limbs_[1]) << 32u);
    if (limbs_.size() >= 3u) hi |= static_cast<std::uint64_t>(limbs_[2]);
    if (limbs_.size() >= 4u) hi |= (static_cast<std::uint64_t>(limbs_[3]) << 32u);
    const UInt128 v{hi, lo};
    return v > max_val ? max_val : v;
}

void BigUint::mul_u32(std::uint32_t factor)
{
    if (limbs_.empty() || factor == 1u)
    {
        return;
    }
    if (factor == 0u)
    {
        limbs_.clear();
        return;
    }
    std::uint64_t carry = 0;
    for (std::uint32_t& limb : limbs_)
    {
        const std::uint64_t prod = static_cast<std::uint64_t>(limb) * factor + carry;
        limb = static_cast<std::uint32_t>(prod & 0xFFFFFFFFULL);
        carry = prod >> 32u;
    }
    if (carry != 0)
    {
        limbs_.push_back(static_cast<std::uint32_t>(carry));
    }
}

void BigUint::add_u32(std::uint32_t addend)
{
    if (addend == 0u)
    {
        return;
    }
    std::uint64_t carry = addend;
    for (std::uint32_t& limb : limbs_)
    {
        const std::uint64_t sum = static_cast<std::uint64_t>(limb) + carry;
        limb = static_cast<std::uint32_t>(sum & 0xFFFFFFFFULL);
        carry = sum >> 32u;
        if (carry == 0)
        {
            return;
        }
    }
    if (carry != 0)
    {
        limbs_.push_back(static_cast<std::uint32_t>(carry));
    }
}

void BigUint::mul_pow10(std::size_t count)
{
    if (limbs_.empty())
    {
        return;
    }
    while (count >= 9u)
    {
        mul_u32(1000000000u);
        count -= 9u;
    }
    std::uint32_t p = 1u;
    for (std::size_t i = 0; i < count; ++i)
    {
        p *= 10u;
    }
    mul_u32(p);
}

int BigUint::compare(const BigUint& a, const BigUint& b) noexcept
{
    if (a.limbs_.size() != b.limbs_.size())
    {
        return a.limbs_.size() < b.limbs_.size() ? -1 : 1;
    }
    for (std::size_t i = a.limbs_.size(); i-- > 0;)
    {
        if (a.limbs_[i] != b.limbs_[i])
        {
            return a.limbs_[i] < b.limbs_[i] ? -1 : 1;
        }
    }
    return 0;
}

BigUint BigUint::add(const BigUint& a, const BigUint& b)
{
    BigUint out;
    const std::size_t n = std::max(a.limbs_.size(), b.limbs_.size());
    out.limbs_.resize(n);
    std::uint64_t carry = 0;
    for (std::size_t i = 0; i < n; ++i)
    {
        const std::uint64_t av = (i < a.limbs_.size()) ? a.limbs_[i] : 0u;
        const std::uint64_t bv = (i < b.limbs_.size()) ? b.limbs_[i] : 0u;
        const std::uint64_t sum = av + bv + carry;
        out.limbs_[i] = static_cast<std::uint32_t>(sum & 0xFFFFFFFFULL);
        carry = sum >> 32u;
    }
    if (carry != 0)
    {
        out.limbs_.push_back(static_cast<std::uint32_t>(carry));
    }
    return out;
}

BigUint BigUint::sub(const BigUint& a, const BigUint& b)
{
    BigUint out;
    out.limbs_.resize(a.limbs_.size());
    std::uint64_t borrow = 0;
    for (std::size_t i = 0; i < a.limbs_.size(); ++i)
    {
        const std::uint64_t av = a.limbs_[i];
        const std::uint64_t bv = (i < b.limbs_.size()) ? b.limbs_[i] : 0u;
        const std::uint64_t subtrahend = bv + borrow;
        if (av >= subtrahend)
        {
            out.limbs_[i] = static_cast<std::uint32_t>(av - subtrahend);
            borrow = 0;
        }
        else
        {
            out.limbs_[i] = static_cast<std::uint32_t>((std::uint64_t{1} << 32u) + av - subtrahend);
            borrow = 1;
        }
    }
    out.normalize();
    return out;
}

BigUint BigUint::mul(const BigUint& a, const BigUint& b)
{
    if (a.is_zero() || b.is_zero())
    {
        return BigUint{};
    }
    BigUint out;
    out.limbs_.assign(a.limbs_.size() + b.limbs_.size(), 0u);
    for (std::size_t i = 0; i < a.limbs_.size(); ++i)
    {
        std::uint64_t carry = 0;
        const std::uint64_t ai = a.limbs_[i];
        for (std::size_t j = 0; j < b.limbs_.size(); ++j)
        {
            const std::uint64_t cur = out.limbs_[i + j] + ai * b.limbs_[j] + carry;
            out.limbs_[i + j] = static_cast<std::uint32_t>(cur & 0xFFFFFFFFULL);
            carry = cur >> 32u;
        }
        out.limbs_[i + b.limbs_.size()] = static_cast<std::uint32_t>(carry);
    }
    out.normalize();
    return out;
}

BigUint BigUint::shift_left(const BigUint& a, std::size_t bits)
{
    if (a.is_zero() || bits == 0u)
    {
        return a;
    }
    const std::size_t word_shift = bits / 32u;
    const unsigned bit_shift = static_cast<unsigned>(bits % 32u);
    BigUint out;
    out.limbs_.assign(word_shift + a.limbs_.size() + (bit_shift != 0u ? 1u : 0u), 0u);
    if (bit_shift == 0u)
    {
        for (std::size_t i = 0; i < a.limbs_.size(); ++i)
        {
            out.limbs_[word_shift + i] = a.limbs_[i];
        }
    }
    else
    {
        std::uint32_t carry = 0;
        for (std::size_t i = 0; i < a.limbs_.size(); ++i)
        {
            const std::uint32_t w = a.limbs_[i];
            out.limbs_[word_shift + i] = (w << bit_shift) | carry;
            carry = w >> (32u - bit_shift);
        }
        out.limbs_[word_shift + a.limbs_.size()] = carry;
    }
    out.normalize();
    return out;
}

std::pair<BigUint, BigUint> BigUint::divmod(const BigUint& dividend, const BigUint& divisor)
{
    if (dividend.is_zero() || compare(dividend, divisor) < 0)
    {
        return {BigUint{}, dividend};
    }
    BigUint q;
    BigUint rem;
    q.limbs_.assign(dividend.limbs_.size(), 0u);
    for (std::size_t limb_idx = dividend.limbs_.size(); limb_idx-- > 0;)
    {
        const std::uint32_t w = dividend.limbs_[limb_idx];
        for (int bit = 31; bit >= 0; --bit)
        {
            rem.shift_left_1((w >> static_cast<unsigned>(bit)) & 1u);
            if (compare(rem, divisor) >= 0)
            {
                rem = sub(rem, divisor);
                q.limbs_[limb_idx] |= (std::uint32_t{1} << static_cast<unsigned>(bit));
            }
        }
    }
    q.normalize();
    return {std::move(q), std::move(rem)};
}

void BigUint::normalize() noexcept
{
    while (!limbs_.empty() && limbs_.back() == 0u)
    {
        limbs_.pop_back();
    }
}

void BigUint::shift_left_1(std::uint32_t carry_in)
{
    std::uint32_t carry = carry_in;
    for (std::uint32_t& limb : limbs_)
    {
        const std::uint32_t next_carry = limb >> 31u;
        limb = (limb << 1u) | carry;
        carry = next_carry;
    }
    if (carry != 0u)
    {
        limbs_.push_back(carry);
    }
}

Rational Rational::from_int(Int128 n)
{
    Rational r;
    if (n.is_zero())
    {
        return r;
    }
    r.negative = n.is_neg();
    r.num = BigUint::from_u128(n.abs_u128());
    r.den = BigUint{1u};
    r.approx = big_ratio_to_double(r.negative, r.num, r.den);
    return r;
}

Rational rational_sub(const Rational& a, const Rational& b)
{
    if (b.is_zero())
    {
        return a;
    }
    if (a.is_zero())
    {
        Rational r = b;
        r.negative = !r.negative;
        r.approx = -r.approx;
        return r;
    }
    const BigUint lhs = BigUint::mul(a.num, b.den);
    const BigUint rhs = BigUint::mul(b.num, a.den);
    const BigUint den = BigUint::mul(a.den, b.den);
    const bool neg_b_sign = !b.negative;

    Rational r;
    if (a.negative == neg_b_sign)
    {
        r.negative = a.negative;
        r.num = BigUint::add(lhs, rhs);
        r.den = den;
        return r;
    }
    const int cmp = BigUint::compare(lhs, rhs);
    if (cmp == 0)
    {
        return Rational{};
    }
    if (cmp > 0)
    {
        r.negative = a.negative;
        r.num = BigUint::sub(lhs, rhs);
    }
    else
    {
        r.negative = neg_b_sign;
        r.num = BigUint::sub(rhs, lhs);
    }
    r.den = den;
    return r;
}

Rational rational_div(const Rational& a, const Rational& b)
{
    if (a.is_zero())
    {
        return Rational{};
    }
    Rational r;
    r.negative = (a.negative != b.negative);
    r.num = BigUint::mul(a.num, b.den);
    r.den = BigUint::mul(a.den, b.num);
    return r;
}

Int128 rational_floor_clamped(const Rational& r, Int128 clamp_lo, Int128 clamp_hi)
{
    const Int128 lo_out = clamp_lo - Int128{1};
    const Int128 hi_out = clamp_hi + Int128{1};
    if (r.is_zero())
    {
        return std::clamp(Int128{0}, lo_out, hi_out);
    }
    const std::size_t bn = r.num.bit_length();
    const std::size_t bd = r.den.bit_length();
    if (bn > bd + 70u)
    {
        return r.negative ? lo_out : hi_out;
    }
    auto [q, rem] = BigUint::divmod(r.num, r.den);
    if (r.negative && !rem.is_zero())
    {
        q.add_u32(1u);
    }
    return clamp_big_quotient(r.negative && !q.is_zero(), q, clamp_lo, clamp_hi);
}

Int128 rational_ceil_clamped(const Rational& r, Int128 clamp_lo, Int128 clamp_hi)
{
    const Int128 lo_out = clamp_lo - Int128{1};
    const Int128 hi_out = clamp_hi + Int128{1};
    if (r.is_zero())
    {
        return std::clamp(Int128{0}, lo_out, hi_out);
    }
    const std::size_t bn = r.num.bit_length();
    const std::size_t bd = r.den.bit_length();
    if (bn > bd + 70u)
    {
        return r.negative ? lo_out : hi_out;
    }
    auto [q, rem] = BigUint::divmod(r.num, r.den);
    if (!r.negative && !rem.is_zero())
    {
        q.add_u32(1u);
    }
    return clamp_big_quotient(r.negative && !q.is_zero(), q, clamp_lo, clamp_hi);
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

bool parse_integer_rational(std::string_view canonical_decimal, Rational& out)
{
    bool neg = false;
    std::string_view digits;
    if (!split_strict_decimal_int(canonical_decimal, true, neg, digits))
    {
        return false;
    }
    if (digits == "0")
    {
        out = Rational{};
        return true;
    }
    // Any integer >= 10^309 exceeds DBL_MAX (~1.7976931348623157e308).
    if (digits.size() > 309u)
    {
        return false;
    }
    BigUint mag = BigUint::from_decimal_digits(digits);
    const double d = big_ratio_to_double(neg, mag, BigUint{1u});
    if (!std::isfinite(d))
    {
        return false;
    }
    Rational r;
    r.negative = neg;
    r.num = std::move(mag);
    r.den = BigUint{1u};
    r.approx = d;
    out = std::move(r);
    return true;
}

bool parse_decimal_rational(std::string_view raw, bool allow_fraction, Rational& out)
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
            if (raw.find('/', slash + 1) != std::string_view::npos)
            {
                return false;
            }
            const std::string_view left = raw.substr(0, slash);
            const std::string_view right = raw.substr(slash + 1);
            bool num_neg = false;
            std::string_view num_digits;
            bool den_neg = false;
            std::string_view den_digits;
            // Match Python _EXACT_FRAC_STR_RE: ^([+-]?(?:0|[1-9][0-9]*))/([1-9][0-9]*)$
            if (!split_strict_decimal_int(left, true, num_neg, num_digits) ||
                !split_strict_decimal_int(right, false, den_neg, den_digits) || den_digits == "0")
            {
                return false;
            }
            if (num_digits == "0")
            {
                out = Rational{};
                return true;
            }
            BigUint num = BigUint::from_decimal_digits(num_digits);
            BigUint den = BigUint::from_decimal_digits(den_digits);
            const double d = big_ratio_to_double(num_neg, num, den);
            if (!std::isfinite(d) || d == 0.0)
            {
                return false;
            }
            Rational r;
            r.negative = num_neg;
            r.num = std::move(num);
            r.den = std::move(den);
            r.approx = d;
            out = std::move(r);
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
    if (i >= raw.size())
    {
        return false;
    }

    std::string sig_digits;
    sig_digits.reserve(raw.size());
    int frac_digits = 0;
    bool has_int_digits = false;
    bool has_frac_digits = false;

    if (raw[i] == '0')
    {
        has_int_digits = true;
        ++i;
        if (i < raw.size() && is_ascii_digit(raw[i]))
        {
            return false; // Reject leading-zero decimals such as "010" or "00.5"
        }
    }
    else if (raw[i] >= '1' && raw[i] <= '9')
    {
        has_int_digits = true;
        while (i < raw.size() && is_ascii_digit(raw[i]))
        {
            sig_digits.push_back(raw[i]);
            ++i;
        }
    }

    if (i < raw.size() && raw[i] == '.')
    {
        ++i;
        while (i < raw.size() && is_ascii_digit(raw[i]))
        {
            has_frac_digits = true;
            if (!sig_digits.empty() || raw[i] != '0')
            {
                sig_digits.push_back(raw[i]);
            }
            ++frac_digits;
            ++i;
        }
        if (!has_int_digits && !has_frac_digits)
        {
            return false;
        }
    }
    else if (!has_int_digits)
    {
        return false;
    }

    int parsed_exp = 0;
    if (i < raw.size())
    {
        if (raw[i] != 'e' && raw[i] != 'E')
        {
            return false;
        }
        ++i;
        if (i >= raw.size())
        {
            return false;
        }
        bool exp_neg = false;
        if (raw[i] == '+' || raw[i] == '-')
        {
            exp_neg = (raw[i] == '-');
            ++i;
        }
        if (i >= raw.size() || !is_ascii_digit(raw[i]))
        {
            return false;
        }
        int exp_mag = 0;
        while (i < raw.size())
        {
            if (!is_ascii_digit(raw[i]))
            {
                return false;
            }
            if (exp_mag <= kMaxRationalExponent)
            {
                exp_mag = exp_mag * 10 + (raw[i] - '0');
            }
            ++i;
        }
        if (exp_mag > kMaxRationalExponent)
        {
            return false;
        }
        parsed_exp = exp_neg ? -exp_mag : exp_mag;
    }

    if (sig_digits.empty())
    {
        out = Rational{};
        return true;
    }

    int exp10 = parsed_exp - frac_digits;
    while (!sig_digits.empty() && sig_digits.back() == '0')
    {
        sig_digits.pop_back();
        ++exp10;
    }

    // Exact base-10 order of magnitude: |val| in [10^order10, 10^(order10 + 1)).
    // IEEE-754 double finite non-zero range is [~2.47e-324, ~1.79769e308].
    const int order10 = exp10 + static_cast<int>(sig_digits.size()) - 1;
    if (order10 > 308 || order10 < -324)
    {
        return false;
    }

    BigUint num = BigUint::from_decimal_digits(sig_digits);
    BigUint den{1u};
    if (exp10 > 0)
    {
        num.mul_pow10(static_cast<std::size_t>(exp10));
    }
    else if (exp10 < 0)
    {
        den.mul_pow10(static_cast<std::size_t>(-exp10));
    }

    const double d = big_ratio_to_double(neg, num, den);
    if (!std::isfinite(d) || d == 0.0)
    {
        return false;
    }

    Rational r;
    r.negative = neg;
    r.num = std::move(num);
    r.den = std::move(den);
    r.approx = d;
    out = std::move(r);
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

} // namespace vehicle_sil::config::codec_yaml_detail
