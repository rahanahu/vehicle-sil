// SPDX-License-Identifier: MIT
//
// Vector DBC encoding normalization, logical statement splitting, and token scanning.
#include "dbc_lexer.hpp"

#include <array>
#include <charconv>
#include <limits>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::can_codec::detail {
namespace {

void append_utf8_codepoint(std::string& out, std::uint32_t cp)
{
    if (cp < 0x80u)
    {
        out.push_back(static_cast<char>(cp));
    }
    else if (cp < 0x800u)
    {
        out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
    else
    {
        out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
}

} // namespace

bool is_valid_utf8(std::string_view text) noexcept
{
    const std::size_t n = text.size();
    std::size_t i = 0;
    while (i < n)
    {
        const auto c0 = static_cast<unsigned char>(text[i]);
        if (c0 < 0x80u)
        {
            ++i;
            continue;
        }
        if (c0 >= 0xC2u && c0 <= 0xDFu)
        {
            if (i + 1 >= n)
            {
                return false;
            }
            const auto c1 = static_cast<unsigned char>(text[i + 1]);
            if ((c1 & 0xC0u) != 0x80u)
            {
                return false;
            }
            i += 2;
            continue;
        }
        if (c0 >= 0xE0u && c0 <= 0xEFu)
        {
            if (i + 2 >= n)
            {
                return false;
            }
            const auto c1 = static_cast<unsigned char>(text[i + 1]);
            const auto c2 = static_cast<unsigned char>(text[i + 2]);
            if ((c1 & 0xC0u) != 0x80u || (c2 & 0xC0u) != 0x80u)
            {
                return false;
            }
            if ((c0 == 0xE0u && c1 < 0xA0u) || (c0 == 0xEDu && c1 >= 0xA0u))
            {
                return false;
            }
            i += 3;
            continue;
        }
        if (c0 >= 0xF0u && c0 <= 0xF4u)
        {
            if (i + 3 >= n)
            {
                return false;
            }
            const auto c1 = static_cast<unsigned char>(text[i + 1]);
            const auto c2 = static_cast<unsigned char>(text[i + 2]);
            const auto c3 = static_cast<unsigned char>(text[i + 3]);
            if ((c1 & 0xC0u) != 0x80u || (c2 & 0xC0u) != 0x80u || (c3 & 0xC0u) != 0x80u)
            {
                return false;
            }
            if ((c0 == 0xF0u && c1 < 0x90u) || (c0 == 0xF4u && c1 >= 0x90u))
            {
                return false;
            }
            i += 4;
            continue;
        }
        return false;
    }
    return true;
}

bool normalize_encoding_and_bom(std::string_view raw, std::string& out, std::string& error_out)
{
    out.clear();
    error_out.clear();
    if (is_valid_utf8(raw))
    {
        if (raw.size() >= 3 && static_cast<unsigned char>(raw[0]) == 0xEFu &&
            static_cast<unsigned char>(raw[1]) == 0xBBu && static_cast<unsigned char>(raw[2]) == 0xBFu)
        {
            raw.remove_prefix(3);
        }
        out.assign(raw);
        return true;
    }

    // Fallback to strict Windows-1252 (matching Python cp1252 fallback):
    // bytes 0x81, 0x8D, 0x8F, 0x90, 0x9D are undefined in Windows-1252 (encoded as 0x0000 here)
    // and must be rejected as invalid encoding.
    static constexpr std::array<std::uint16_t, 32> kCp1252High = {
        0x20AC, 0x0000, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160,
        0x2039, 0x0152, 0x0000, 0x017D, 0x0000, 0x0000, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022,
        0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x0000, 0x017E, 0x0178,
    };
    out.reserve(raw.size() + raw.size() / 8);
    for (std::size_t i = 0; i < raw.size(); ++i)
    {
        const auto b = static_cast<unsigned char>(raw[i]);
        if (b < 0x80u)
        {
            out.push_back(static_cast<char>(b));
        }
        else if (b < 0xA0u)
        {
            const std::uint16_t cp = kCp1252High[b - 0x80u];
            if (cp == 0u)
            {
                static constexpr char kHex[] = "0123456789ABCDEF";
                std::string hex = "0x";
                hex.push_back(kHex[(b >> 4u) & 0xFu]);
                hex.push_back(kHex[b & 0xFu]);
                error_out = "invalid encoding: input is not valid UTF-8 or Windows-1252 (undefined byte " + hex +
                            " at offset " + std::to_string(i) + ")";
                out.clear();
                return false;
            }
            append_utf8_codepoint(out, cp);
        }
        else
        {
            append_utf8_codepoint(out, b);
        }
    }
    return true;
}

std::string_view trim_ascii(std::string_view sv) noexcept
{
    while (!sv.empty() && is_ascii_space(sv.front()))
    {
        sv.remove_prefix(1);
    }
    while (!sv.empty() && is_ascii_space(sv.back()))
    {
        sv.remove_suffix(1);
    }
    return sv;
}

std::string to_lower_ascii(std::string_view sv)
{
    std::string out;
    out.reserve(sv.size());
    for (const char ch : sv)
    {
        if (ch >= 'A' && ch <= 'Z')
        {
            out.push_back(static_cast<char>(ch - 'A' + 'a'));
        }
        else
        {
            out.push_back(ch);
        }
    }
    return out;
}

std::string unescape_dbc_string(std::string_view raw)
{
    std::string out;
    out.reserve(raw.size());
    for (std::size_t i = 0; i < raw.size(); ++i)
    {
        if (raw[i] == '\\' && i + 1 < raw.size())
        {
            const char next = raw[i + 1];
            if (next == '"' || next == '\\')
            {
                out.push_back(next);
                ++i;
                continue;
            }
        }
        out.push_back(raw[i]);
    }
    return out;
}

std::size_t Cursor::skip_ws() noexcept
{
    const std::size_t start = pos;
    while (pos < s.size() && is_ascii_space(s[pos]))
    {
        ++pos;
    }
    return pos - start;
}

bool Cursor::consume_char(char ch) noexcept
{
    if (pos < s.size() && s[pos] == ch)
    {
        ++pos;
        return true;
    }
    return false;
}

bool Cursor::consume_keyword(std::string_view kw) noexcept
{
    if (s.size() - pos < kw.size())
    {
        return false;
    }
    if (s.substr(pos, kw.size()) != kw)
    {
        return false;
    }
    pos += kw.size();
    return true;
}

bool Cursor::read_ident(std::string_view& out) noexcept
{
    if (pos >= s.size() || !is_ident_start(s[pos]))
    {
        return false;
    }
    const std::size_t start = pos++;
    while (pos < s.size() && is_ident_char(s[pos]))
    {
        ++pos;
    }
    out = s.substr(start, pos - start);
    return true;
}

bool Cursor::read_uint_token(std::string_view& out) noexcept
{
    if (pos >= s.size() || !is_digit(s[pos]))
    {
        return false;
    }
    const std::size_t start = pos++;
    while (pos < s.size() && is_digit(s[pos]))
    {
        ++pos;
    }
    out = s.substr(start, pos - start);
    return true;
}

bool Cursor::read_int_token(std::string_view& out) noexcept
{
    const std::size_t start = pos;
    if (pos < s.size() && s[pos] == '-')
    {
        ++pos;
    }
    if (pos >= s.size() || !is_digit(s[pos]))
    {
        pos = start;
        return false;
    }
    while (pos < s.size() && is_digit(s[pos]))
    {
        ++pos;
    }
    out = s.substr(start, pos - start);
    return true;
}

bool Cursor::read_u64(std::uint64_t& out) noexcept
{
    const std::size_t start = pos;
    std::string_view tok;
    if (!read_uint_token(tok) || !parse_u64_decimal(tok, out))
    {
        pos = start;
        return false;
    }
    return true;
}

bool Cursor::read_i64(std::int64_t& out) noexcept
{
    const std::size_t start = pos;
    std::string_view tok;
    if (!read_int_token(tok) || !parse_i64_decimal(tok, out))
    {
        pos = start;
        return false;
    }
    return true;
}

bool Cursor::read_num_token(std::string_view& out) noexcept
{
    const std::size_t start = pos;
    if (pos < s.size() && (s[pos] == '+' || s[pos] == '-'))
    {
        ++pos;
    }
    bool has_int = false;
    while (pos < s.size() && is_digit(s[pos]))
    {
        has_int = true;
        ++pos;
    }
    bool has_frac = false;
    if (pos < s.size() && s[pos] == '.')
    {
        ++pos;
        while (pos < s.size() && is_digit(s[pos]))
        {
            has_frac = true;
            ++pos;
        }
    }
    if (!has_int && !has_frac)
    {
        pos = start;
        return false;
    }
    if (pos < s.size() && (s[pos] == 'e' || s[pos] == 'E'))
    {
        const std::size_t exp_save = pos++;
        if (pos < s.size() && (s[pos] == '+' || s[pos] == '-'))
        {
            ++pos;
        }
        if (pos >= s.size() || !is_digit(s[pos]))
        {
            pos = exp_save;
        }
        else
        {
            while (pos < s.size() && is_digit(s[pos]))
            {
                ++pos;
            }
        }
    }
    out = s.substr(start, pos - start);
    return true;
}

bool Cursor::read_quoted(std::string_view& raw_inner) noexcept
{
    if (pos >= s.size() || s[pos] != '"')
    {
        return false;
    }
    const std::size_t start = ++pos;
    while (pos < s.size())
    {
        if (s[pos] == '\\' && pos + 1 < s.size())
        {
            pos += 2;
            continue;
        }
        if (s[pos] == '"')
        {
            raw_inner = s.substr(start, pos - start);
            ++pos;
            return true;
        }
        ++pos;
    }
    pos = start - 1;
    return false;
}

bool Cursor::read_non_ws(std::string_view& out) noexcept
{
    if (pos >= s.size() || is_ascii_space(s[pos]))
    {
        return false;
    }
    const std::size_t start = pos++;
    while (pos < s.size() && !is_ascii_space(s[pos]))
    {
        ++pos;
    }
    out = s.substr(start, pos - start);
    return true;
}

bool parse_u64_decimal(std::string_view text, std::uint64_t& out) noexcept
{
    if (text.empty())
    {
        return false;
    }
    std::uint64_t val = 0;
    const auto res = std::from_chars(text.data(), text.data() + text.size(), val, 10);
    if (res.ec != std::errc{} || res.ptr != text.data() + text.size())
    {
        return false;
    }
    out = val;
    return true;
}

bool parse_i64_decimal(std::string_view text, std::int64_t& out) noexcept
{
    if (text.empty())
    {
        return false;
    }
    bool neg = false;
    if (text.front() == '-')
    {
        neg = true;
        text.remove_prefix(1);
    }
    std::uint64_t mag = 0;
    if (!parse_u64_decimal(text, mag))
    {
        return false;
    }
    constexpr std::uint64_t kMaxI64 = static_cast<std::uint64_t>((std::numeric_limits<std::int64_t>::max)());
    constexpr std::uint64_t kMinI64Mag = std::uint64_t{1} << 63;
    if (!neg)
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

bool strip_trailing_semicolon(std::string_view& sv) noexcept
{
    while (!sv.empty() && is_ascii_space(sv.back()))
    {
        sv.remove_suffix(1);
    }
    if (sv.empty() || sv.back() != ';')
    {
        return false;
    }
    sv.remove_suffix(1);
    return true;
}

bool check_end_semicolon(Cursor& c) noexcept
{
    c.skip_ws();
    if (!c.consume_char(';'))
    {
        return false;
    }
    c.skip_ws();
    return c.eof();
}

LexResult iter_dbc_statements(std::string_view text)
{
    LexResult result{};
    auto& out = result.statements;
    std::string buf;
    std::size_t start_line = 1;
    bool in_quote = false;
    bool has_buf = false;

    auto flush_stmt = [&]() {
        if (!has_buf)
        {
            return;
        }
        while (!buf.empty() && is_ascii_space(buf.back()))
        {
            buf.pop_back();
        }
        if (!buf.empty())
        {
            out.push_back(Statement{start_line, std::move(buf)});
        }
        buf.clear();
        has_buf = false;
    };

    std::size_t line_no = 1;
    std::size_t pos = 0;
    while (pos <= text.size())
    {
        std::size_t eol = pos;
        while (eol < text.size() && text[eol] != '\n' && text[eol] != '\r')
        {
            ++eol;
        }
        const std::string_view raw_line = text.substr(pos, eol - pos);

        bool at_eof = false;
        if (eol < text.size())
        {
            if (text[eol] == '\r' && eol + 1 < text.size() && text[eol + 1] == '\n')
            {
                pos = eol + 2;
            }
            else
            {
                pos = eol + 1;
            }
        }
        else
        {
            at_eof = true;
            pos = text.size() + 1;
        }

        std::size_t i = 0;
        if (in_quote)
        {
            buf.push_back('\n');
        }
        else
        {
            while (i < raw_line.size() && is_ascii_space(raw_line[i]))
            {
                ++i;
            }
            if (i < raw_line.size())
            {
                start_line = line_no;
                has_buf = true;
            }
        }

        std::size_t seg_start = i;
        while (i < raw_line.size())
        {
            const char ch = raw_line[i];
            if (in_quote)
            {
                if (ch == '\\' && i + 1 < raw_line.size())
                {
                    i += 2;
                    continue;
                }
                if (ch == '"')
                {
                    in_quote = false;
                }
                ++i;
                continue;
            }

            if (ch == '"')
            {
                in_quote = true;
                ++i;
                continue;
            }
            if (ch == ';')
            {
                buf.append(raw_line.data() + seg_start, i - seg_start + 1);
                flush_stmt();
                ++i;
                while (i < raw_line.size() && is_ascii_space(raw_line[i]))
                {
                    ++i;
                }
                seg_start = i;
                if (i < raw_line.size())
                {
                    start_line = line_no;
                    has_buf = true;
                }
                continue;
            }
            ++i;
        }

        if (has_buf)
        {
            if (seg_start < raw_line.size())
            {
                buf.append(raw_line.data() + seg_start, raw_line.size() - seg_start);
            }
            if (!in_quote)
            {
                flush_stmt();
            }
        }

        ++line_no;
        if (at_eof)
        {
            break;
        }
    }

    if (in_quote)
    {
        result.unterminated_quote_line = start_line;
    }
    else if (has_buf)
    {
        out.push_back(Statement{start_line, std::move(buf)});
    }
    return result;
}

} // namespace vehicle_sil::can_codec::detail
