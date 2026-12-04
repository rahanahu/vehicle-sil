// SPDX-License-Identifier: MIT
//
// Standalone streaming FIPS 180-4 SHA-256 for vehicle_sil::can_log (C++20 stdlib only, zero
// external crypto or upper-layer dependencies). Internal.
#pragma once

#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <span>
#include <string>

namespace vehicle_sil::can_log::detail {

class Sha256
{
public:
    void update(std::span<const std::uint8_t> data) noexcept
    {
        if (data.empty())
        {
            return;
        }
        total_bytes_ += static_cast<std::uint64_t>(data.size());
        const std::uint8_t* ptr = data.data();
        std::size_t rem = data.size();

        if (buf_len_ > 0)
        {
            const std::size_t take = (64u - buf_len_) < rem ? (64u - buf_len_) : rem;
            std::memcpy(buf_.data() + buf_len_, ptr, take);
            buf_len_ += take;
            ptr += take;
            rem -= take;
            if (buf_len_ == 64u)
            {
                compress_block(buf_.data());
                buf_len_ = 0;
            }
        }
        while (rem >= 64u)
        {
            compress_block(ptr);
            ptr += 64u;
            rem -= 64u;
        }
        if (rem > 0)
        {
            std::memcpy(buf_.data(), ptr, rem);
            buf_len_ = rem;
        }
    }

    [[nodiscard]] std::string finalize_hex() noexcept
    {
        std::array<std::uint8_t, 64> tail{};
        if (buf_len_ > 0)
        {
            std::memcpy(tail.data(), buf_.data(), buf_len_);
        }
        tail[buf_len_] = 0x80u;
        if (buf_len_ >= 56u)
        {
            compress_block(tail.data());
            tail.fill(0);
        }
        const std::uint64_t bit_len = total_bytes_ * 8u;
        for (std::size_t i = 0; i < 8u; ++i)
        {
            tail[56u + i] = static_cast<std::uint8_t>((bit_len >> ((7u - i) * 8u)) & 0xffu);
        }
        compress_block(tail.data());

        static constexpr char kHex[] = "0123456789abcdef";
        std::string out;
        out.reserve(64);
        for (const std::uint32_t word : state_)
        {
            for (int shift = 28; shift >= 0; shift -= 4)
            {
                out.push_back(kHex[(word >> shift) & 0xfu]);
            }
        }
        return out;
    }

private:
    static constexpr std::array<std::uint32_t, 64> kRoundConstants{
        0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
        0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
        0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
        0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
        0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
        0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
        0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
        0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
    };

    static constexpr std::uint32_t load_be32(const std::uint8_t* p) noexcept
    {
        return (static_cast<std::uint32_t>(p[0]) << 24) | (static_cast<std::uint32_t>(p[1]) << 16) |
               (static_cast<std::uint32_t>(p[2]) << 8) | static_cast<std::uint32_t>(p[3]);
    }

    void compress_block(const std::uint8_t* block) noexcept
    {
        std::array<std::uint32_t, 64> w{};
        for (std::size_t t = 0; t < 16u; ++t)
        {
            w[t] = load_be32(block + t * 4u);
        }
        for (std::size_t t = 16u; t < 64u; ++t)
        {
            const std::uint32_t s0 = std::rotr(w[t - 15u], 7) ^ std::rotr(w[t - 15u], 18) ^ (w[t - 15u] >> 3);
            const std::uint32_t s1 = std::rotr(w[t - 2u], 17) ^ std::rotr(w[t - 2u], 19) ^ (w[t - 2u] >> 10);
            w[t] = w[t - 16u] + s0 + w[t - 7u] + s1;
        }

        std::uint32_t a = state_[0];
        std::uint32_t b = state_[1];
        std::uint32_t c = state_[2];
        std::uint32_t d = state_[3];
        std::uint32_t e = state_[4];
        std::uint32_t f = state_[5];
        std::uint32_t g = state_[6];
        std::uint32_t h = state_[7];

        for (std::size_t t = 0; t < 64u; ++t)
        {
            const std::uint32_t big_s1 = std::rotr(e, 6) ^ std::rotr(e, 11) ^ std::rotr(e, 25);
            const std::uint32_t ch = (e & f) ^ ((~e) & g);
            const std::uint32_t temp1 = h + big_s1 + ch + kRoundConstants[t] + w[t];
            const std::uint32_t big_s0 = std::rotr(a, 2) ^ std::rotr(a, 13) ^ std::rotr(a, 22);
            const std::uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            const std::uint32_t temp2 = big_s0 + maj;

            h = g;
            g = f;
            f = e;
            e = d + temp1;
            d = c;
            c = b;
            b = a;
            a = temp1 + temp2;
        }

        state_[0] += a;
        state_[1] += b;
        state_[2] += c;
        state_[3] += d;
        state_[4] += e;
        state_[5] += f;
        state_[6] += g;
        state_[7] += h;
    }

    std::array<std::uint32_t, 8> state_{
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u,
    };
    std::array<std::uint8_t, 64> buf_{};
    std::size_t buf_len_ = 0;
    std::uint64_t total_bytes_ = 0;
};

} // namespace vehicle_sil::can_log::detail
