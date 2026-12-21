// SPDX-License-Identifier: MIT
//
// Vector DBC text normalization (UTF-8 / Windows-1252), statement splitting,
// low-level cursor scanning, and integer/string helpers.
#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::can_codec::detail {

[[nodiscard]] bool is_valid_utf8(std::string_view text) noexcept;
[[nodiscard]] bool normalize_encoding_and_bom(std::string_view raw, std::string& out, std::string& error_out);

[[nodiscard]] constexpr bool is_ascii_space(char ch) noexcept
{
    return ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' || ch == '\v' || ch == '\f';
}

[[nodiscard]] constexpr bool is_digit(char ch) noexcept { return ch >= '0' && ch <= '9'; }

[[nodiscard]] constexpr bool is_ident_start(char ch) noexcept
{
    return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch == '_';
}

[[nodiscard]] constexpr bool is_ident_char(char ch) noexcept { return is_ident_start(ch) || is_digit(ch); }

[[nodiscard]] std::string_view trim_ascii(std::string_view sv) noexcept;
[[nodiscard]] std::string to_lower_ascii(std::string_view sv);
[[nodiscard]] std::string unescape_dbc_string(std::string_view raw);

struct Cursor
{
    std::string_view s{};
    std::size_t pos = 0;

    [[nodiscard]] bool eof() const noexcept { return pos >= s.size(); }
    [[nodiscard]] char peek() const noexcept { return s[pos]; }
    [[nodiscard]] std::string_view rest() const noexcept { return s.substr(pos); }

    std::size_t skip_ws() noexcept;
    bool consume_char(char ch) noexcept;
    bool consume_keyword(std::string_view kw) noexcept;
    bool read_ident(std::string_view& out) noexcept;
    bool read_uint_token(std::string_view& out) noexcept;
    bool read_int_token(std::string_view& out) noexcept;
    bool read_u64(std::uint64_t& out) noexcept;
    bool read_i64(std::int64_t& out) noexcept;
    // Matches _NUM_PAT: [+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?
    bool read_num_token(std::string_view& out) noexcept;
    // Reads `"((?:[^"\\]|\\.)*)"`, setting `raw_inner` to the raw content inside quotes.
    bool read_quoted(std::string_view& raw_inner) noexcept;
    bool read_non_ws(std::string_view& out) noexcept;
};

[[nodiscard]] bool parse_u64_decimal(std::string_view text, std::uint64_t& out) noexcept;
[[nodiscard]] bool parse_i64_decimal(std::string_view text, std::int64_t& out) noexcept;
[[nodiscard]] bool strip_trailing_semicolon(std::string_view& sv) noexcept;
[[nodiscard]] bool check_end_semicolon(Cursor& c) noexcept;

struct Statement
{
    std::size_t line = 1;
    std::string text{};
};

struct LexResult
{
    std::vector<Statement> statements{};
    std::optional<std::size_t> unterminated_quote_line{};
};

[[nodiscard]] LexResult iter_dbc_statements(std::string_view text);

} // namespace vehicle_sil::can_codec::detail
