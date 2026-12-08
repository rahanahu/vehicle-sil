// SPDX-License-Identifier: MIT
//
// Internal numeric, rational, bit-layout, and indicator-profile helpers for Codec YAML parsing
// (codec_yaml.cpp).
#pragma once

#include <bit>
#include <cmath>
#include <compare>
#include <concepts>
#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

namespace vehicle_sil::config::codec_yaml_detail {

/// Portable unsigned 128-bit integer (no __int128 / compiler extension dependency; MSVC-safe).
struct UInt128
{
    std::uint64_t lo = 0;
    std::uint64_t hi = 0;

    constexpr UInt128() noexcept = default;
    constexpr UInt128(std::uint64_t low) noexcept : lo(low), hi(0) {}
    constexpr UInt128(std::uint64_t high, std::uint64_t low) noexcept : lo(low), hi(high) {}

    [[nodiscard]] constexpr bool is_zero() const noexcept { return lo == 0 && hi == 0; }

    [[nodiscard]] constexpr bool bit(unsigned i) const noexcept
    {
        if (i >= 128u)
        {
            return false;
        }
        return i < 64u ? (((lo >> i) & 1u) != 0u) : (((hi >> (i - 64u)) & 1u) != 0u);
    }

    constexpr void set_bit(unsigned i) noexcept
    {
        if (i < 64u)
        {
            lo |= (std::uint64_t{1} << i);
        }
        else if (i < 128u)
        {
            hi |= (std::uint64_t{1} << (i - 64u));
        }
    }

    [[nodiscard]] double to_double() const noexcept
    {
        return std::ldexp(static_cast<double>(hi), 64) + static_cast<double>(lo);
    }

    friend constexpr bool operator==(UInt128 a, UInt128 b) noexcept { return a.lo == b.lo && a.hi == b.hi; }

    friend constexpr std::strong_ordering operator<=>(UInt128 a, UInt128 b) noexcept
    {
        if (a.hi != b.hi)
        {
            return a.hi <=> b.hi;
        }
        return a.lo <=> b.lo;
    }

    friend constexpr UInt128 operator~(UInt128 a) noexcept { return UInt128{~a.hi, ~a.lo}; }
    friend constexpr UInt128 operator&(UInt128 a, UInt128 b) noexcept { return UInt128{a.hi & b.hi, a.lo & b.lo}; }
    friend constexpr UInt128 operator|(UInt128 a, UInt128 b) noexcept { return UInt128{a.hi | b.hi, a.lo | b.lo}; }

    friend constexpr UInt128 operator<<(UInt128 a, unsigned shift) noexcept
    {
        if (shift == 0u)
        {
            return a;
        }
        if (shift >= 128u)
        {
            return UInt128{0u, 0u};
        }
        if (shift >= 64u)
        {
            return UInt128{a.lo << (shift - 64u), 0u};
        }
        return UInt128{(a.hi << shift) | (a.lo >> (64u - shift)), a.lo << shift};
    }

    friend constexpr UInt128 operator>>(UInt128 a, unsigned shift) noexcept
    {
        if (shift == 0u)
        {
            return a;
        }
        if (shift >= 128u)
        {
            return UInt128{0u, 0u};
        }
        if (shift >= 64u)
        {
            return UInt128{0u, a.hi >> (shift - 64u)};
        }
        return UInt128{a.hi >> shift, (a.lo >> shift) | (a.hi << (64u - shift))};
    }

    friend constexpr UInt128 operator+(UInt128 a, UInt128 b) noexcept
    {
        const std::uint64_t low = a.lo + b.lo;
        const std::uint64_t carry = low < a.lo ? 1u : 0u;
        return UInt128{a.hi + b.hi + carry, low};
    }

    friend constexpr UInt128 operator-(UInt128 a, UInt128 b) noexcept
    {
        const std::uint64_t borrow = a.lo < b.lo ? 1u : 0u;
        return UInt128{a.hi - b.hi - borrow, a.lo - b.lo};
    }

    friend constexpr UInt128 operator*(UInt128 a, UInt128 b) noexcept
    {
        const std::uint64_t a0 = a.lo & 0xFFFFFFFFULL;
        const std::uint64_t a1 = a.lo >> 32u;
        const std::uint64_t b0 = b.lo & 0xFFFFFFFFULL;
        const std::uint64_t b1 = b.lo >> 32u;

        const std::uint64_t p00 = a0 * b0;
        const std::uint64_t p01 = a0 * b1;
        const std::uint64_t p10 = a1 * b0;
        const std::uint64_t p11 = a1 * b1;

        const std::uint64_t mid = (p00 >> 32u) + (p01 & 0xFFFFFFFFULL) + (p10 & 0xFFFFFFFFULL);
        const std::uint64_t low = (p00 & 0xFFFFFFFFULL) | (mid << 32u);
        const std::uint64_t high = p11 + (p01 >> 32u) + (p10 >> 32u) + (mid >> 32u) + a.lo * b.hi + a.hi * b.lo;
        return UInt128{high, low};
    }

    static constexpr std::pair<UInt128, UInt128> divmod(UInt128 a, UInt128 b) noexcept
    {
        if (b.is_zero())
        {
            return {UInt128{0u}, UInt128{0u}};
        }
        if (a.hi == 0u && b.hi == 0u)
        {
            return {UInt128{a.lo / b.lo}, UInt128{a.lo % b.lo}};
        }
        if (a < b)
        {
            return {UInt128{0u}, a};
        }
        const unsigned bits =
            a.hi != 0u ? (64u + static_cast<unsigned>(std::bit_width(a.hi))) : static_cast<unsigned>(std::bit_width(a.lo));
        UInt128 q{0u};
        UInt128 rem{0u};
        for (unsigned i = bits; i-- > 0u;)
        {
            rem = (rem << 1u) | UInt128{a.bit(i) ? 1u : 0u};
            if (rem >= b)
            {
                rem = rem - b;
                q.set_bit(i);
            }
        }
        return {q, rem};
    }

    friend constexpr UInt128 operator/(UInt128 a, UInt128 b) noexcept { return divmod(a, b).first; }
    friend constexpr UInt128 operator%(UInt128 a, UInt128 b) noexcept { return divmod(a, b).second; }

    constexpr UInt128& operator/=(UInt128 rhs) noexcept
    {
        *this = *this / rhs;
        return *this;
    }
};

/// Portable two's-complement signed 128-bit integer (no __int128 / compiler extension dependency; MSVC-safe).
struct Int128
{
    UInt128 bits{};

    constexpr Int128() noexcept = default;

    template <std::integral T>
    constexpr Int128(T v) noexcept
    {
        if constexpr (std::is_signed_v<T>)
        {
            const auto s = static_cast<std::int64_t>(v);
            bits = UInt128{s < 0 ? ~std::uint64_t{0} : std::uint64_t{0}, static_cast<std::uint64_t>(s)};
        }
        else
        {
            bits = UInt128{0u, static_cast<std::uint64_t>(v)};
        }
    }

    static constexpr Int128 from_u128(UInt128 u) noexcept
    {
        Int128 r;
        r.bits = u;
        return r;
    }

    static constexpr Int128 pow2(unsigned n) noexcept { return from_u128(UInt128{1u} << n); }

    [[nodiscard]] constexpr bool is_neg() const noexcept { return (bits.hi >> 63u) != 0u; }
    [[nodiscard]] constexpr bool is_zero() const noexcept { return bits.is_zero(); }
    [[nodiscard]] constexpr UInt128 abs_u128() const noexcept { return is_neg() ? (UInt128{0u} - bits) : bits; }
    [[nodiscard]] constexpr std::uint64_t to_u64() const noexcept { return bits.lo; }
    [[nodiscard]] constexpr std::int64_t to_i64() const noexcept { return static_cast<std::int64_t>(bits.lo); }
    [[nodiscard]] double to_double() const noexcept { return is_neg() ? -abs_u128().to_double() : bits.to_double(); }

    friend constexpr bool operator==(Int128 a, Int128 b) noexcept { return a.bits == b.bits; }

    friend constexpr std::strong_ordering operator<=>(Int128 a, Int128 b) noexcept
    {
        constexpr std::uint64_t kSignBit = std::uint64_t{1} << 63u;
        const std::uint64_t ahi = a.bits.hi ^ kSignBit;
        const std::uint64_t bhi = b.bits.hi ^ kSignBit;
        if (ahi != bhi)
        {
            return ahi <=> bhi;
        }
        return a.bits.lo <=> b.bits.lo;
    }

    friend constexpr Int128 operator-(Int128 a) noexcept { return from_u128(UInt128{0u} - a.bits); }
    friend constexpr Int128 operator+(Int128 a, Int128 b) noexcept { return from_u128(a.bits + b.bits); }
    friend constexpr Int128 operator-(Int128 a, Int128 b) noexcept { return from_u128(a.bits - b.bits); }

    constexpr Int128& operator++() noexcept
    {
        *this = *this + Int128{1};
        return *this;
    }

    constexpr Int128& operator--() noexcept
    {
        *this = *this - Int128{1};
        return *this;
    }

    friend constexpr Int128 operator*(Int128 a, Int128 b) noexcept
    {
        const bool neg = a.is_neg() != b.is_neg();
        const UInt128 mag = a.abs_u128() * b.abs_u128();
        return neg ? -from_u128(mag) : from_u128(mag);
    }

    friend constexpr Int128 operator/(Int128 a, Int128 b) noexcept
    {
        const bool neg = a.is_neg() != b.is_neg();
        const UInt128 q = a.abs_u128() / b.abs_u128();
        return neg ? -from_u128(q) : from_u128(q);
    }

    friend constexpr Int128 operator%(Int128 a, Int128 b) noexcept
    {
        const UInt128 r = a.abs_u128() % b.abs_u128();
        return a.is_neg() ? -from_u128(r) : from_u128(r);
    }

    constexpr Int128& operator/=(Int128 rhs) noexcept
    {
        *this = *this / rhs;
        return *this;
    }
};

struct CodecYamlError : std::runtime_error
{
    std::size_t line = 0;
    explicit CodecYamlError(std::string msg, std::size_t err_line = 0) :
      std::runtime_error(std::move(msg)), line(err_line)
    {
    }
};

[[noreturn]] void fail(const std::string& where, const std::string& msg, std::size_t line = 0);

/// Portable arbitrary-precision unsigned integer (base 2^32, little-endian limbs; empty = 0).
class BigUint
{
public:
    BigUint() = default;
    explicit BigUint(std::uint64_t v);

    [[nodiscard]] static BigUint from_u128(UInt128 u);
    [[nodiscard]] static BigUint from_decimal_digits(std::string_view digits);

    [[nodiscard]] bool is_zero() const noexcept { return limbs_.empty(); }
    [[nodiscard]] std::size_t bit_length() const noexcept;
    [[nodiscard]] std::uint64_t to_u64_unchecked() const noexcept;
    [[nodiscard]] UInt128 to_u128_clamped(UInt128 max_val) const noexcept;

    void mul_u32(std::uint32_t factor);
    void add_u32(std::uint32_t addend);
    void mul_pow10(std::size_t count);

    [[nodiscard]] static int compare(const BigUint& a, const BigUint& b) noexcept;
    [[nodiscard]] static BigUint add(const BigUint& a, const BigUint& b);
    /// Requires a >= b.
    [[nodiscard]] static BigUint sub(const BigUint& a, const BigUint& b);
    [[nodiscard]] static BigUint mul(const BigUint& a, const BigUint& b);
    [[nodiscard]] static BigUint shift_left(const BigUint& a, std::size_t bits);
    /// Returns {quotient, remainder}. Requires !divisor.is_zero().
    [[nodiscard]] static std::pair<BigUint, BigUint> divmod(const BigUint& dividend, const BigUint& divisor);

private:
    void normalize() noexcept;
    void shift_left_1(std::uint32_t carry_in);

    std::vector<std::uint32_t> limbs_{};
};

struct Rational
{
    bool negative = false;
    BigUint num{};
    BigUint den{1u};
    double approx = 0.0;

    [[nodiscard]] static Rational from_int(Int128 n);

    [[nodiscard]] bool is_zero() const noexcept { return num.is_zero(); }
    [[nodiscard]] bool is_positive() const noexcept { return !num.is_zero() && !negative; }
    [[nodiscard]] double to_double() const noexcept { return approx; }
};

struct RawSpecialSpec
{
    Int128 first = 0;
    Int128 last = 0;
    std::optional<Int128> send{};
};

struct ProfileRule
{
    std::optional<std::set<std::uint8_t>> lengths{};
    std::optional<bool> is_signed{};
    std::vector<std::pair<std::string, RawSpecialSpec>> values{};
};

struct FittedSpecial
{
    std::string name{};
    Int128 first = 0;
    Int128 last = 0;
    Int128 send = 0;
};

struct InheritingSig
{
    std::uint8_t length = 0;
    bool is_signed = false;
    bool matched = false;
};

[[nodiscard]] std::string int128_to_string(Int128 v);
[[nodiscard]] std::string hex_raw(Int128 value, std::uint8_t length);
[[nodiscard]] std::string hex_pgn(std::uint32_t pgn);
[[nodiscard]] Rational rational_sub(const Rational& a, const Rational& b);
[[nodiscard]] Rational rational_div(const Rational& a, const Rational& b);
[[nodiscard]] Int128 rational_floor_clamped(const Rational& r, Int128 clamp_lo, Int128 clamp_hi);
[[nodiscard]] Int128 rational_ceil_clamped(const Rational& r, Int128 clamp_lo, Int128 clamp_hi);
[[nodiscard]] bool parse_strict_bool(std::string_view text, bool quoted, bool& out) noexcept;
[[nodiscard]] bool parse_strict_int128(std::string_view text, Int128& out) noexcept;
[[nodiscard]] bool parse_integer_rational(std::string_view canonical_decimal, Rational& out);
[[nodiscard]] bool parse_decimal_rational(std::string_view raw, bool allow_fraction, Rational& out);
[[nodiscard]] bool is_special_name(std::string_view name) noexcept;
[[nodiscard]] std::vector<std::uint32_t> bit_positions(std::uint32_t start, std::uint8_t length, bool big_endian);
[[nodiscard]] std::map<std::string, std::vector<ProfileRule>> builtin_profiles();
[[nodiscard]] Int128 fit_raw_value(const std::string& where, Int128 value, std::uint8_t length, bool is_signed);
[[nodiscard]] std::vector<FittedSpecial> fit_specials(
    const std::string& where,
    const std::vector<std::pair<std::string, RawSpecialSpec>>& values,
    std::uint8_t length, bool is_signed, const std::string& source);
void narrow_without_specials(const std::string& where, Int128& low, Int128& high,
                             const std::vector<FittedSpecial>& specials, const std::string& source,
                             std::uint8_t length);
[[nodiscard]] const ProfileRule* matching_rule(const std::vector<ProfileRule>& rules, std::uint8_t length,
                                               bool is_signed) noexcept;
void check_profile_used(const std::string& where, const std::string& name, const std::string& scope,
                        const std::vector<InheritingSig>& inheriting, const std::set<std::string>& defined);

} // namespace vehicle_sil::config::codec_yaml_detail
