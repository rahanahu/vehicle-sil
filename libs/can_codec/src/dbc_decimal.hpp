// SPDX-License-Identifier: MIT
//
// Exact arbitrary-precision decimal arithmetic for Vector DBC signal scale/offset/bounds
// conversion (matches Python fractions.Fraction semantics).
#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::can_codec::detail {

class BigUint
{
public:
    BigUint() = default;
    explicit BigUint(std::uint64_t v);

    [[nodiscard]] bool is_zero() const noexcept { return limbs_.empty(); }
    [[nodiscard]] bool equals_u64(std::uint64_t v) const noexcept;
    [[nodiscard]] std::uint64_t to_u64_unchecked() const noexcept;

    void mul_u32(std::uint32_t factor);
    void add_u32(std::uint32_t addend);
    void mul_pow10(std::size_t count);

    [[nodiscard]] static int compare(const BigUint& a, const BigUint& b) noexcept;
    [[nodiscard]] static BigUint add(const BigUint& a, const BigUint& b);
    // Requires a >= b.
    [[nodiscard]] static BigUint sub(const BigUint& a, const BigUint& b);
    // Returns {quotient, remainder}. Requires divisor != 0.
    [[nodiscard]] static std::pair<BigUint, BigUint> divmod(const BigUint& dividend, const BigUint& divisor);

private:
    void normalize() noexcept;
    void shift_left_1(std::uint32_t carry_in);

    std::vector<std::uint32_t> limbs_{};
};

struct BigInt
{
    bool negative = false;
    BigUint mag{};

    [[nodiscard]] static BigInt from_i64(std::int64_t v);
    [[nodiscard]] static BigInt from_u64(std::uint64_t v);
    [[nodiscard]] static int compare(const BigInt& a, const BigInt& b) noexcept;

    [[nodiscard]] std::int64_t to_i64_unchecked() const noexcept;
    [[nodiscard]] std::uint64_t to_u64_unchecked() const noexcept { return mag.to_u64_unchecked(); }
};

struct Decimal
{
    bool negative = false;
    BigUint digits{};
    std::int64_t exp10 = 0;
    double as_double = 0.0;

    [[nodiscard]] bool is_zero() const noexcept { return digits.is_zero(); }
    [[nodiscard]] bool is_positive() const noexcept { return !digits.is_zero() && !negative; }
    [[nodiscard]] bool equals_one() const noexcept { return !negative && exp10 == 0 && digits.equals_u64(1u); }

    [[nodiscard]] static int compare(const Decimal& a, const Decimal& b);
};

// Computes exact {floor((a - b) / c), ceil((a - b) / c)}. Requires !c.is_zero().
[[nodiscard]] std::pair<BigInt, BigInt> exact_div_sub_bounds(const Decimal& a, const Decimal& b, const Decimal& c);

[[nodiscard]] bool parse_decimal(std::string_view text, std::string_view filename, std::size_t line_no,
                                 std::string_view label, std::string_view msg_name, std::string_view sig_name,
                                 Decimal& out, std::string& error);

} // namespace vehicle_sil::can_codec::detail
