// SPDX-License-Identifier: MIT
//
// Exact arbitrary-precision decimal arithmetic for Vector DBC parsing.
#include "dbc_decimal.hpp"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <limits>
#include <string>
#include <string_view>
#include <utility>

namespace vehicle_sil::can_codec::detail {
namespace {

constexpr bool is_ascii_digit(char ch) noexcept { return ch >= '0' && ch <= '9'; }

} // namespace

BigUint::BigUint(std::uint64_t v)
{
    if (v != 0)
    {
        limbs_.push_back(static_cast<std::uint32_t>(v & 0xFFFFFFFFULL));
        if (v > 0xFFFFFFFFULL)
        {
            limbs_.push_back(static_cast<std::uint32_t>(v >> 32));
        }
    }
}

bool BigUint::equals_u64(std::uint64_t v) const noexcept
{
    if (v == 0)
    {
        return limbs_.empty();
    }
    if (v <= 0xFFFFFFFFULL)
    {
        return limbs_.size() == 1 && limbs_[0] == static_cast<std::uint32_t>(v);
    }
    return limbs_.size() == 2 && limbs_[0] == static_cast<std::uint32_t>(v & 0xFFFFFFFFULL) &&
           limbs_[1] == static_cast<std::uint32_t>(v >> 32);
}

std::uint64_t BigUint::to_u64_unchecked() const noexcept
{
    std::uint64_t out = 0;
    if (!limbs_.empty())
    {
        out = limbs_[0];
    }
    if (limbs_.size() >= 2)
    {
        out |= (static_cast<std::uint64_t>(limbs_[1]) << 32);
    }
    return out;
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
        carry = prod >> 32;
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
        carry = sum >> 32;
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
    while (count >= 9)
    {
        mul_u32(1000000000u);
        count -= 9;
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
    const std::size_t n = (std::max)(a.limbs_.size(), b.limbs_.size());
    out.limbs_.resize(n);
    std::uint64_t carry = 0;
    for (std::size_t i = 0; i < n; ++i)
    {
        const std::uint64_t av = (i < a.limbs_.size()) ? a.limbs_[i] : 0u;
        const std::uint64_t bv = (i < b.limbs_.size()) ? b.limbs_[i] : 0u;
        const std::uint64_t sum = av + bv + carry;
        out.limbs_[i] = static_cast<std::uint32_t>(sum & 0xFFFFFFFFULL);
        carry = sum >> 32;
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
            out.limbs_[i] = static_cast<std::uint32_t>((std::uint64_t{1} << 32) + av - subtrahend);
            borrow = 1;
        }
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
        const std::uint32_t next_carry = limb >> 31;
        limb = (limb << 1) | carry;
        carry = next_carry;
    }
    if (carry != 0u)
    {
        limbs_.push_back(carry);
    }
}

BigInt BigInt::from_i64(std::int64_t v)
{
    if (v < 0)
    {
        const auto u = static_cast<std::uint64_t>(-(v + 1)) + 1ULL;
        return BigInt{true, BigUint{u}};
    }
    return BigInt{false, BigUint{static_cast<std::uint64_t>(v)}};
}

BigInt BigInt::from_u64(std::uint64_t v) { return BigInt{false, BigUint{v}}; }

int BigInt::compare(const BigInt& a, const BigInt& b) noexcept
{
    const bool a_neg = a.negative && !a.mag.is_zero();
    const bool b_neg = b.negative && !b.mag.is_zero();
    if (a_neg != b_neg)
    {
        return a_neg ? -1 : 1;
    }
    const int mc = BigUint::compare(a.mag, b.mag);
    return a_neg ? -mc : mc;
}

std::int64_t BigInt::to_i64_unchecked() const noexcept
{
    if (mag.is_zero())
    {
        return 0;
    }
    const std::uint64_t u = mag.to_u64_unchecked();
    if (!negative)
    {
        return static_cast<std::int64_t>(u);
    }
    constexpr std::uint64_t kMinI64Mag = std::uint64_t{1} << 63;
    if (u == kMinI64Mag)
    {
        return (std::numeric_limits<std::int64_t>::min)();
    }
    return -static_cast<std::int64_t>(u);
}

int Decimal::compare(const Decimal& a, const Decimal& b)
{
    const bool a_zero = a.is_zero();
    const bool b_zero = b.is_zero();
    if (a_zero && b_zero)
    {
        return 0;
    }
    if (a_zero)
    {
        return b.negative ? 1 : -1;
    }
    if (b_zero)
    {
        return a.negative ? -1 : 1;
    }
    if (a.negative != b.negative)
    {
        return a.negative ? -1 : 1;
    }
    int mc = 0;
    if (a.exp10 == b.exp10)
    {
        mc = BigUint::compare(a.digits, b.digits);
    }
    else if (a.exp10 > b.exp10)
    {
        BigUint scaled = a.digits;
        scaled.mul_pow10(static_cast<std::size_t>(a.exp10 - b.exp10));
        mc = BigUint::compare(scaled, b.digits);
    }
    else
    {
        BigUint scaled = b.digits;
        scaled.mul_pow10(static_cast<std::size_t>(b.exp10 - a.exp10));
        mc = BigUint::compare(a.digits, scaled);
    }
    return a.negative ? -mc : mc;
}

std::pair<BigInt, BigInt> exact_div_sub_bounds(const Decimal& a, const Decimal& b, const Decimal& c)
{
    bool diff_neg = false;
    BigUint diff_mag;
    std::int64_t diff_exp = 0;

    if (a.is_zero() && b.is_zero())
    {
        return {BigInt{}, BigInt{}};
    }
    if (a.is_zero())
    {
        diff_neg = !b.negative;
        diff_mag = b.digits;
        diff_exp = b.exp10;
    }
    else if (b.is_zero())
    {
        diff_neg = a.negative;
        diff_mag = a.digits;
        diff_exp = a.exp10;
    }
    else
    {
        diff_exp = (std::min)(a.exp10, b.exp10);
        BigUint ma = a.digits;
        if (a.exp10 > diff_exp)
        {
            ma.mul_pow10(static_cast<std::size_t>(a.exp10 - diff_exp));
        }
        BigUint mb = b.digits;
        if (b.exp10 > diff_exp)
        {
            mb.mul_pow10(static_cast<std::size_t>(b.exp10 - diff_exp));
        }
        // Compute a + (-b).
        const bool neg_b_sign = !b.negative;
        if (a.negative == neg_b_sign)
        {
            diff_neg = a.negative;
            diff_mag = BigUint::add(ma, mb);
        }
        else
        {
            const int cmp = BigUint::compare(ma, mb);
            if (cmp == 0)
            {
                return {BigInt{}, BigInt{}};
            }
            if (cmp > 0)
            {
                diff_neg = a.negative;
                diff_mag = BigUint::sub(ma, mb);
            }
            else
            {
                diff_neg = neg_b_sign;
                diff_mag = BigUint::sub(mb, ma);
            }
        }
    }

    if (diff_mag.is_zero())
    {
        return {BigInt{}, BigInt{}};
    }

    const bool q_neg = (diff_neg != c.negative);
    BigUint num = std::move(diff_mag);
    BigUint den = c.digits;
    if (diff_exp > c.exp10)
    {
        num.mul_pow10(static_cast<std::size_t>(diff_exp - c.exp10));
    }
    else if (c.exp10 > diff_exp)
    {
        den.mul_pow10(static_cast<std::size_t>(c.exp10 - diff_exp));
    }

    auto [q, r] = BigUint::divmod(num, den);
    if (r.is_zero())
    {
        BigInt exact{q_neg && !q.is_zero(), q};
        return {exact, exact};
    }
    if (!q_neg)
    {
        BigInt floor_v{false, q};
        BigUint q_plus_1 = q;
        q_plus_1.add_u32(1u);
        BigInt ceil_v{false, std::move(q_plus_1)};
        return {std::move(floor_v), std::move(ceil_v)};
    }
    BigUint q_plus_1 = q;
    q_plus_1.add_u32(1u);
    BigInt floor_v{true, std::move(q_plus_1)};
    BigInt ceil_v{!q.is_zero(), std::move(q)};
    return {std::move(floor_v), std::move(ceil_v)};
}

bool parse_decimal(std::string_view text, std::string_view filename, std::size_t line_no, std::string_view label,
                   std::string_view msg_name, std::string_view sig_name, Decimal& out, std::string& error)
{
    auto fail = [&](std::string_view detail_msg) -> bool {
        error = std::string(filename) + ":" + std::to_string(line_no) + ": message '" + std::string(msg_name) +
                "' signal '" + std::string(sig_name) + "': " + std::string(detail_msg);
        return false;
    };

    if (text.empty())
    {
        return fail("invalid " + std::string(label) + " ''");
    }

    std::size_t i = 0;
    bool neg = false;
    if (text[i] == '+' || text[i] == '-')
    {
        neg = (text[i] == '-');
        ++i;
    }

    std::string sig_digits;
    sig_digits.reserve(text.size());
    bool seen_dot = false;
    std::int64_t frac_digits = 0;
    bool any_digit = false;

    while (i < text.size() && text[i] != 'e' && text[i] != 'E')
    {
        if (text[i] == '.')
        {
            if (seen_dot)
            {
                return fail("invalid " + std::string(label) + " '" + std::string(text) + "'");
            }
            seen_dot = true;
            ++i;
            continue;
        }
        if (!is_ascii_digit(text[i]))
        {
            return fail("invalid " + std::string(label) + " '" + std::string(text) + "'");
        }
        any_digit = true;
        if (!sig_digits.empty() || text[i] != '0')
        {
            sig_digits.push_back(text[i]);
        }
        if (seen_dot)
        {
            ++frac_digits;
        }
        ++i;
    }
    if (!any_digit)
    {
        return fail("invalid " + std::string(label) + " '" + std::string(text) + "'");
    }

    std::int64_t exp_part = 0;
    if (i < text.size() && (text[i] == 'e' || text[i] == 'E'))
    {
        ++i;
        bool exp_neg = false;
        if (i < text.size() && (text[i] == '+' || text[i] == '-'))
        {
            exp_neg = (text[i] == '-');
            ++i;
        }
        if (i >= text.size())
        {
            return fail("invalid " + std::string(label) + " '" + std::string(text) + "'");
        }
        const std::string_view exp_digits = text.substr(i);
        for (const char ch : exp_digits)
        {
            if (!is_ascii_digit(ch))
            {
                return fail("invalid " + std::string(label) + " '" + std::string(text) + "'");
            }
        }
        // Parse exponent clamped safely; if non-zero mantissa has huge exponent, double conversion catches it.
        std::uint64_t exp_mag = 0;
        const auto res = std::from_chars(exp_digits.data(), exp_digits.data() + exp_digits.size(), exp_mag, 10);
        if (res.ec == std::errc::result_out_of_range || exp_mag > 1000000ULL)
        {
            if (!sig_digits.empty())
            {
                return fail(std::string(label) + " '" + std::string(text) + "' does not fit in double");
            }
            exp_mag = 0;
        }
        exp_part = exp_neg ? -static_cast<std::int64_t>(exp_mag) : static_cast<std::int64_t>(exp_mag);
    }

    if (sig_digits.empty())
    {
        out = Decimal{};
        return true;
    }

    // Parse finite non-zero double (strip leading '+' because std::from_chars forbids '+').
    std::string_view double_text = text;
    if (!double_text.empty() && double_text.front() == '+')
    {
        double_text.remove_prefix(1);
    }
    double parsed_double = 0.0;
    const auto dres = std::from_chars(double_text.data(), double_text.data() + double_text.size(), parsed_double);
    if (dres.ec != std::errc{} || dres.ptr != double_text.data() + double_text.size() ||
        !std::isfinite(parsed_double) || parsed_double == 0.0)
    {
        return fail(std::string(label) + " '" + std::string(text) + "' does not fit in double");
    }

    // Strip trailing zeros to canonicalize Decimal representation.
    std::int64_t total_exp = exp_part - frac_digits;
    while (!sig_digits.empty() && sig_digits.back() == '0')
    {
        sig_digits.pop_back();
        ++total_exp;
    }

    BigUint mag;
    std::size_t idx = 0;
    while (idx < sig_digits.size())
    {
        const std::size_t chunk_len = (std::min)(std::size_t{9}, sig_digits.size() - idx);
        std::uint32_t pow10 = 1u;
        std::uint32_t chunk = 0u;
        for (std::size_t k = 0; k < chunk_len; ++k)
        {
            pow10 *= 10u;
            chunk = chunk * 10u + static_cast<std::uint32_t>(sig_digits[idx + k] - '0');
        }
        mag.mul_u32(pow10);
        mag.add_u32(chunk);
        idx += chunk_len;
    }

    out.negative = neg;
    out.digits = std::move(mag);
    out.exp10 = total_exp;
    out.as_double = parsed_double;
    return true;
}

} // namespace vehicle_sil::can_codec::detail
