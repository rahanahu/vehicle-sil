// SPDX-License-Identifier: MIT
//
// UTF-8 source indexing (1-based Unicode scalar columns) and strict double-quoted scalar decoding
// for the vehicle-sil YAML 1.2 Core input contract.
#include "yaml_contract_internal.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <iterator>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::config::detail {

namespace {

void append_utf8(std::string& out, std::uint32_t cp)
{
    if (cp <= 0x7FU)
    {
        out.push_back(static_cast<char>(cp));
    }
    else if (cp <= 0x7FFU)
    {
        out.push_back(static_cast<char>(0xC0U | (cp >> 6U)));
        out.push_back(static_cast<char>(0x80U | (cp & 0x3FU)));
    }
    else if (cp <= 0xFFFFU)
    {
        out.push_back(static_cast<char>(0xE0U | (cp >> 12U)));
        out.push_back(static_cast<char>(0x80U | ((cp >> 6U) & 0x3FU)));
        out.push_back(static_cast<char>(0x80U | (cp & 0x3FU)));
    }
    else
    {
        out.push_back(static_cast<char>(0xF0U | (cp >> 18U)));
        out.push_back(static_cast<char>(0x80U | ((cp >> 12U) & 0x3FU)));
        out.push_back(static_cast<char>(0x80U | ((cp >> 6U) & 0x3FU)));
        out.push_back(static_cast<char>(0x80U | (cp & 0x3FU)));
    }
}

std::string format_codepoint(std::uint32_t cp)
{
    static constexpr char kHex[] = "0123456789ABCDEF";
    std::string hex;
    std::uint32_t v = cp;
    do
    {
        hex.push_back(kHex[v & 0xFU]);
        v >>= 4U;
    } while (v != 0U);
    while (hex.size() < 4U)
    {
        hex.push_back('0');
    }
    std::reverse(hex.begin(), hex.end());
    return "U+" + hex;
}

} // namespace

bool YamlSourceIndex::build_and_validate(std::string_view text, bool yaml_mode,
                                         std::vector<YamlContractError>& errors)
{
    text_ = text;
    line_starts_.clear();
    line_starts_.push_back(0);

    std::size_t line = 1;
    std::size_t col = 1;

    for (std::size_t i = 0; i < text.size();)
    {
        const unsigned char b0 = static_cast<unsigned char>(text[i]);
        if (b0 == 0x00U)
        {
            errors.push_back(YamlContractError{
                "yaml-syntax", "NUL byte is not allowed in input", {}, "\\0", YamlLocation{line, col}});
            ++i;
            ++col;
            continue;
        }
        if (b0 == '\r')
        {
            if (i + 1 < text.size() && text[i + 1] == '\n')
            {
                i += 2;
                line_starts_.push_back(i);
                ++line;
                col = 1;
                continue;
            }
            if (yaml_mode)
            {
                errors.push_back(YamlContractError{"yaml-syntax",
                                                   "standalone carriage return (CR without LF) is not allowed",
                                                   {},
                                                   "\\r",
                                                   YamlLocation{line, col}});
            }
            ++i;
            line_starts_.push_back(i);
            ++line;
            col = 1;
            continue;
        }
        if (b0 == '\n')
        {
            ++i;
            line_starts_.push_back(i);
            ++line;
            col = 1;
            continue;
        }
        if (b0 == '\t')
        {
            if (yaml_mode)
            {
                errors.push_back(YamlContractError{
                    "yaml-syntax",
                    "raw tab character is not allowed; use spaces for indentation/separation and \"\\t\" for tab data",
                    {},
                    "\\t",
                    YamlLocation{line, col}});
            }
            ++i;
            ++col;
            continue;
        }
        if (b0 < 0x80U)
        {
            if (yaml_mode && (b0 < 0x20U || b0 == 0x7FU))
            {
                const std::string code_str = format_codepoint(b0);
                errors.push_back(YamlContractError{
                    "yaml-syntax",
                    "unescaped control character " + code_str + " is not allowed in YAML input",
                    {},
                    code_str,
                    YamlLocation{line, col}});
            }
            ++i;
            ++col;
            continue;
        }

        std::uint32_t cp = 0;
        std::size_t seq_len = 0;
        bool ok = false;
        if ((b0 & 0xE0U) == 0xC0U && b0 >= 0xC2U)
        {
            seq_len = 2;
            if (i + 1 < text.size())
            {
                const unsigned char b1 = static_cast<unsigned char>(text[i + 1]);
                if ((b1 & 0xC0U) == 0x80U)
                {
                    cp = (static_cast<std::uint32_t>(b0 & 0x1FU) << 6U) | static_cast<std::uint32_t>(b1 & 0x3FU);
                    ok = cp >= 0x80U;
                }
            }
        }
        else if ((b0 & 0xF0U) == 0xE0U)
        {
            seq_len = 3;
            if (i + 2 < text.size())
            {
                const unsigned char b1 = static_cast<unsigned char>(text[i + 1]);
                const unsigned char b2 = static_cast<unsigned char>(text[i + 2]);
                if ((b1 & 0xC0U) == 0x80U && (b2 & 0xC0U) == 0x80U)
                {
                    cp = (static_cast<std::uint32_t>(b0 & 0x0FU) << 12U) |
                         (static_cast<std::uint32_t>(b1 & 0x3FU) << 6U) | static_cast<std::uint32_t>(b2 & 0x3FU);
                    ok = cp >= 0x800U && !(cp >= 0xD800U && cp <= 0xDFFFU);
                }
            }
        }
        else if ((b0 & 0xF8U) == 0xF0U && b0 <= 0xF4U)
        {
            seq_len = 4;
            if (i + 3 < text.size())
            {
                const unsigned char b1 = static_cast<unsigned char>(text[i + 1]);
                const unsigned char b2 = static_cast<unsigned char>(text[i + 2]);
                const unsigned char b3 = static_cast<unsigned char>(text[i + 3]);
                if ((b1 & 0xC0U) == 0x80U && (b2 & 0xC0U) == 0x80U && (b3 & 0xC0U) == 0x80U)
                {
                    cp = (static_cast<std::uint32_t>(b0 & 0x07U) << 18U) |
                         (static_cast<std::uint32_t>(b1 & 0x3FU) << 12U) |
                         (static_cast<std::uint32_t>(b2 & 0x3FU) << 6U) | static_cast<std::uint32_t>(b3 & 0x3FU);
                    ok = cp >= 0x10000U && cp <= 0x10FFFFU;
                }
            }
        }

        if (!ok)
        {
            errors.push_back(YamlContractError{
                "yaml-syntax", "invalid UTF-8 byte sequence", {}, {}, YamlLocation{line, col}});
            return false;
        }

        if (yaml_mode)
        {
            if (cp == 0x0085U || cp == 0x2028U || cp == 0x2029U)
            {
                const std::string code_str = format_codepoint(cp);
                errors.push_back(YamlContractError{
                    "yaml-syntax",
                    "raw Unicode line-break character " + code_str +
                        " is not allowed; use \\uXXXX inside double quotes instead",
                    {},
                    code_str,
                    YamlLocation{line, col}});
            }
            else if ((cp >= 0x0080U && cp <= 0x009FU) || cp == 0xFFFEU || cp == 0xFFFFU)
            {
                const std::string code_str = format_codepoint(cp);
                errors.push_back(YamlContractError{
                    "yaml-syntax",
                    "non-printable Unicode character " + code_str + " is not allowed in YAML input",
                    {},
                    code_str,
                    YamlLocation{line, col}});
            }
        }

        i += seq_len;
        ++col;
    }
    return true;
}

void YamlSourceIndex::build_lines_lossy(std::string_view text)
{
    text_ = text;
    line_starts_.clear();
    line_starts_.push_back(0);
    for (std::size_t i = 0; i < text.size();)
    {
        if (text[i] == '\r')
        {
            i += (i + 1 < text.size() && text[i + 1] == '\n') ? 2 : 1;
            line_starts_.push_back(i);
        }
        else if (text[i] == '\n')
        {
            ++i;
            line_starts_.push_back(i);
        }
        else
        {
            ++i;
        }
    }
}

YamlLocation YamlSourceIndex::location_at(std::size_t byte_offset) const noexcept
{
    if (line_starts_.empty())
    {
        return {1, 1};
    }
    const std::size_t clamped = std::min(byte_offset, text_.size());
    const auto it = std::upper_bound(line_starts_.begin(), line_starts_.end(), clamped);
    const std::size_t line_idx =
        it == line_starts_.begin() ? 0U : static_cast<std::size_t>(std::distance(line_starts_.begin(), it) - 1);
    const std::size_t line_start = line_starts_[line_idx];
    std::size_t scalars = 0;
    for (std::size_t i = line_start; i < clamped; ++i)
    {
        if ((static_cast<unsigned char>(text_[i]) & 0xC0U) != 0x80U)
        {
            ++scalars;
        }
    }
    return YamlLocation{line_idx + 1, scalars + 1};
}

YamlLocation YamlSourceIndex::location_from_line_col_offset(std::size_t offset, std::size_t line_1based,
                                                            std::size_t col_1based) const noexcept
{
    if (offset <= text_.size() && (offset > 0 || (line_1based <= 1 && col_1based <= 1)))
    {
        return location_at(offset);
    }
    if (line_1based >= 1 && line_1based <= line_starts_.size())
    {
        const std::size_t start = line_starts_[line_1based - 1];
        const std::size_t line_end = line_1based < line_starts_.size() ? line_starts_[line_1based] : text_.size();
        const std::size_t byte_col = col_1based > 0 ? col_1based - 1 : 0;
        return location_at(std::min(start + byte_col, line_end));
    }
    // Line numbers outside the source buffer (e.g. rapidyaml internal __LINE__) map to unknown.
    return YamlLocation{0, 0};
}

std::size_t YamlSourceIndex::line_start_offset(std::size_t line_1based) const noexcept
{
    if (line_1based == 0 || line_1based > line_starts_.size())
    {
        return text_.size();
    }
    return line_starts_[line_1based - 1];
}

std::string_view YamlSourceIndex::line_content(std::size_t line_1based) const noexcept
{
    if (line_1based == 0 || line_1based > line_starts_.size())
    {
        return {};
    }
    const std::size_t start = line_starts_[line_1based - 1];
    std::size_t end = line_1based < line_starts_.size() ? line_starts_[line_1based] : text_.size();
    if (end > start && text_[end - 1] == '\n')
    {
        --end;
    }
    if (end > start && text_[end - 1] == '\r')
    {
        --end;
    }
    return text_.substr(start, end - start);
}

bool decode_double_quoted_scalar(std::string_view raw_inner, std::size_t inner_start_offset, bool json_mode,
                                 const YamlSourceIndex& idx, std::string_view path, std::string& out,
                                 std::vector<YamlContractError>& errors)
{
    out.clear();
    out.reserve(raw_inner.size());
    std::size_t protected_len = 0;

    const auto fail = [&](std::size_t rel_offset, std::string msg, std::string raw_tok = {}) -> bool {
        errors.push_back(YamlContractError{
            "yaml-syntax", std::move(msg), std::string(path), std::move(raw_tok),
            idx.location_at(inner_start_offset + rel_offset)});
        return false;
    };

    const auto parse_hex_n = [&](std::size_t start, std::size_t count, std::uint32_t& value) -> bool {
        if (start + count > raw_inner.size())
        {
            return false;
        }
        std::uint32_t acc = 0;
        for (std::size_t k = 0; k < count; ++k)
        {
            const int d = hex_digit_value(raw_inner[start + k]);
            if (d < 0)
            {
                return false;
            }
            acc = (acc << 4U) | static_cast<std::uint32_t>(d);
        }
        value = acc;
        return true;
    };

    const auto decode_u16_escape = [&](std::size_t esc_pos, std::size_t& i) -> bool {
        std::uint32_t cp = 0;
        if (!parse_hex_n(i + 2, 4, cp))
        {
            return fail(esc_pos, "invalid \\uXXXX escape in double-quoted string",
                        std::string(raw_inner.substr(esc_pos, std::min<std::size_t>(6, raw_inner.size() - esc_pos))));
        }
        i += 6;
        if (cp >= 0xD800U && cp <= 0xDBFFU)
        {
            std::uint32_t low = 0;
            if (i + 6 <= raw_inner.size() && raw_inner[i] == '\\' && raw_inner[i + 1] == 'u' &&
                parse_hex_n(i + 2, 4, low) && low >= 0xDC00U && low <= 0xDFFFU)
            {
                append_utf8(out, 0x10000U + ((cp - 0xD800U) << 10U) + (low - 0xDC00U));
                i += 6;
                return true;
            }
            return fail(esc_pos, "lone high surrogate escape is not allowed",
                        std::string(raw_inner.substr(esc_pos, 6)));
        }
        if (cp >= 0xDC00U && cp <= 0xDFFFU)
        {
            return fail(esc_pos, "lone low surrogate escape is not allowed",
                        std::string(raw_inner.substr(esc_pos, 6)));
        }
        append_utf8(out, cp);
        return true;
    };

    for (std::size_t i = 0; i < raw_inner.size();)
    {
        const char c = raw_inner[i];
        if (json_mode && static_cast<unsigned char>(c) < 0x20U)
        {
            return fail(i, "unescaped control character in JSON string");
        }

        if (!json_mode && (c == '\n' || c == '\r'))
        {
            while (out.size() > protected_len && out.back() == ' ')
            {
                out.pop_back();
            }
            std::size_t breaks = 0;
            while (i < raw_inner.size())
            {
                if (raw_inner[i] == '\r' && i + 1 < raw_inner.size() && raw_inner[i + 1] == '\n')
                {
                    ++breaks;
                    i += 2;
                }
                else if (raw_inner[i] == '\n')
                {
                    ++breaks;
                    ++i;
                }
                else if (raw_inner[i] == ' ')
                {
                    ++i;
                }
                else
                {
                    break;
                }
            }
            if (breaks == 1)
            {
                out.push_back(' ');
            }
            else if (breaks > 1)
            {
                out.append(breaks - 1, '\n');
            }
            protected_len = out.size();
            continue;
        }

        if (c != '\\')
        {
            out.push_back(c);
            ++i;
            continue;
        }

        const std::size_t esc_pos = i;
        if (i + 1 >= raw_inner.size())
        {
            return fail(esc_pos, "dangling backslash at end of double-quoted string", "\\");
        }
        const char next = raw_inner[i + 1];

        if (json_mode)
        {
            switch (next)
            {
            case '"': out.push_back('"'); i += 2; break;
            case '\\': out.push_back('\\'); i += 2; break;
            case '/': out.push_back('/'); i += 2; break;
            case 'b': out.push_back('\b'); i += 2; break;
            case 'f': out.push_back('\f'); i += 2; break;
            case 'n': out.push_back('\n'); i += 2; break;
            case 'r': out.push_back('\r'); i += 2; break;
            case 't': out.push_back('\t'); i += 2; break;
            case 'u':
                if (!decode_u16_escape(esc_pos, i))
                {
                    return false;
                }
                break;
            default:
                return fail(esc_pos, std::string("invalid escape sequence '\\") + next + "' in JSON string",
                            std::string(raw_inner.substr(esc_pos, 2)));
            }
            protected_len = out.size();
            continue;
        }

        // YAML 1.2 [115] s-double-escaped: escaped break produces nothing, then each empty line
        // produces '\n', then leading indentation on the next line is skipped.
        if (next == '\n' || (next == '\r' && i + 2 < raw_inner.size() && raw_inner[i + 2] == '\n'))
        {
            i += (next == '\r') ? 3 : 2;
            while (i < raw_inner.size())
            {
                while (i < raw_inner.size() && raw_inner[i] == ' ')
                {
                    ++i;
                }
                if (i < raw_inner.size() && raw_inner[i] == '\r' && i + 1 < raw_inner.size() &&
                    raw_inner[i + 1] == '\n')
                {
                    out.push_back('\n');
                    i += 2;
                }
                else if (i < raw_inner.size() && raw_inner[i] == '\n')
                {
                    out.push_back('\n');
                    ++i;
                }
                else
                {
                    break;
                }
            }
            protected_len = out.size();
            continue;
        }

        switch (next)
        {
        case '0': out.push_back('\0'); i += 2; break;
        case 'a': out.push_back('\a'); i += 2; break;
        case 'b': out.push_back('\b'); i += 2; break;
        case 't': out.push_back('\t'); i += 2; break;
        case 'n': out.push_back('\n'); i += 2; break;
        case 'v': out.push_back('\v'); i += 2; break;
        case 'f': out.push_back('\f'); i += 2; break;
        case 'r': out.push_back('\r'); i += 2; break;
        case 'e': out.push_back('\x1b'); i += 2; break;
        case ' ': out.push_back(' '); i += 2; break;
        case '"': out.push_back('"'); i += 2; break;
        case '/': out.push_back('/'); i += 2; break;
        case '\\': out.push_back('\\'); i += 2; break;
        case 'N': append_utf8(out, 0x0085U); i += 2; break;
        case '_': append_utf8(out, 0x00A0U); i += 2; break;
        case 'L': append_utf8(out, 0x2028U); i += 2; break;
        case 'P': append_utf8(out, 0x2029U); i += 2; break;
        case 'x': {
            std::uint32_t val = 0;
            if (!parse_hex_n(i + 2, 2, val))
            {
                return fail(esc_pos, "invalid \\xHH escape in double-quoted string",
                            std::string(raw_inner.substr(esc_pos, std::min<std::size_t>(4, raw_inner.size() - esc_pos))));
            }
            if (val >= 0x80U)
            {
                const std::string tok(raw_inner.substr(esc_pos, 4));
                return fail(esc_pos,
                            "active non-ASCII escape '" + tok +
                                "' is not allowed in double-quoted strings; write the UTF-8 character directly or use \\uXXXX",
                            tok);
            }
            out.push_back(static_cast<char>(val));
            i += 4;
            break;
        }
        case 'u':
            if (!decode_u16_escape(esc_pos, i))
            {
                return false;
            }
            break;
        case 'U': {
            std::uint32_t cp = 0;
            if (!parse_hex_n(i + 2, 8, cp))
            {
                return fail(esc_pos, "invalid \\UXXXXXXXX escape in double-quoted string",
                            std::string(raw_inner.substr(esc_pos, std::min<std::size_t>(10, raw_inner.size() - esc_pos))));
            }
            const std::string tok(raw_inner.substr(esc_pos, 10));
            if (cp > 0x10FFFFU)
            {
                return fail(esc_pos, "Unicode escape '" + tok + "' exceeds maximum code point U+10FFFF", tok);
            }
            if (cp >= 0xD800U && cp <= 0xDFFFU)
            {
                return fail(esc_pos, "surrogate code point in '" + tok + "' is not allowed", tok);
            }
            append_utf8(out, cp);
            i += 10;
            break;
        }
        default:
            return fail(esc_pos, std::string("unknown escape sequence '\\") + next + "' in double-quoted string",
                        std::string(raw_inner.substr(esc_pos, 2)));
        }
        protected_len = out.size();
    }
    return true;
}

YamlLocation utf8_scalar_location(std::string_view utf8_text, std::size_t byte_offset)
{
    YamlSourceIndex idx;
    idx.build_lines_lossy(utf8_text);
    return idx.location_at(byte_offset);
}

namespace {

bool is_marker_line(std::string_view line, std::string_view marker) noexcept
{
    return line.size() >= marker.size() && line.substr(0, marker.size()) == marker &&
           (line.size() == marker.size() || line[marker.size()] == ' ');
}

std::string_view strip_inline_comment(std::string_view line) noexcept
{
    for (std::size_t i = 0; i < line.size(); ++i)
    {
        if (line[i] == '#' && (i == 0 || line[i - 1] == ' '))
        {
            line = line.substr(0, i);
            break;
        }
    }
    while (!line.empty() && line.back() == ' ')
    {
        line.remove_suffix(1);
    }
    return line;
}

bool is_structural_question_pos(std::string_view text, std::size_t q_pos) noexcept
{
    std::size_t before = q_pos;
    while (before > 0 && text[before - 1] == ' ')
    {
        --before;
    }
    if (before == 0)
    {
        return true;
    }
    const char prev = text[before - 1];
    if (prev == '\n' || prev == '\r' || prev == '{' || prev == ',' || prev == '[' || prev == ':')
    {
        return true;
    }
    if (prev == '-')
    {
        std::size_t b = before - 1;
        while (b > 0 && text[b - 1] == ' ')
        {
            --b;
        }
        return b == 0 || text[b - 1] == '\n' || text[b - 1] == '\r';
    }
    return false;
}

} // namespace

bool is_blank_or_comment_line(std::string_view line) noexcept
{
    std::size_t i = 0;
    while (i < line.size() && line[i] == ' ')
    {
        ++i;
    }
    return i == line.size() || line[i] == '#';
}

std::string_view strip_yaml_inline_comment(std::string_view line) noexcept
{
    return strip_inline_comment(line);
}

void scan_yaml_prolog(const YamlSourceIndex& idx, bool& has_yaml_directive, std::size_t& doc_start_line,
                      std::vector<YamlContractError>& errors)
{
    bool saw_any_directive = false;
    YamlLocation last_directive_loc{};
    doc_start_line = 0;

    const std::size_t total_lines = idx.line_count();
    for (std::size_t line_no = 1; line_no <= total_lines; ++line_no)
    {
        const std::string_view line = idx.line_content(line_no);
        if (is_blank_or_comment_line(line))
        {
            continue;
        }
        if (!line.empty() && line[0] == '%')
        {
            saw_any_directive = true;
            last_directive_loc = YamlLocation{line_no, 1};
            const std::string_view body = strip_inline_comment(line);
            const std::string_view after_pct = body.substr(1);
            const std::size_t sp = after_pct.find(' ');
            const std::string_view name = sp == std::string_view::npos ? after_pct : after_pct.substr(0, sp);

            if (name == "YAML")
            {
                if (has_yaml_directive)
                {
                    errors.push_back(YamlContractError{"yaml-version",
                                                       "duplicate %YAML directive is not allowed",
                                                       {},
                                                       std::string(body),
                                                       YamlLocation{line_no, 1}});
                    continue;
                }
                std::string_view arg = sp == std::string_view::npos ? std::string_view{} : after_pct.substr(sp);
                while (!arg.empty() && arg.front() == ' ')
                {
                    arg.remove_prefix(1);
                }
                if (arg != "1.2")
                {
                    errors.push_back(YamlContractError{
                        "yaml-version",
                        "unsupported YAML directive '" + std::string(body) + "'; only %YAML 1.2 is supported",
                        {},
                        std::string(body),
                        YamlLocation{line_no, 1}});
                }
                has_yaml_directive = true;
            }
            else if (name == "TAG")
            {
                errors.push_back(YamlContractError{"yaml-syntax",
                                                   "%TAG directives are not allowed",
                                                   {},
                                                   std::string(body),
                                                   YamlLocation{line_no, 1}});
            }
            else
            {
                errors.push_back(YamlContractError{"yaml-version",
                                                   "unknown YAML directive '" + std::string(body) + "' is not allowed",
                                                   {},
                                                   std::string(body),
                                                   YamlLocation{line_no, 1}});
            }
            continue;
        }

        if (is_marker_line(line, "---"))
        {
            doc_start_line = line_no;
            return;
        }
        if (saw_any_directive)
        {
            errors.push_back(YamlContractError{"yaml-version",
                                               "missing '---' document start marker after YAML directive",
                                               {},
                                               std::string(line),
                                               YamlLocation{line_no, 1}});
            return;
        }
        if (is_marker_line(line, "..."))
        {
            errors.push_back(YamlContractError{"yaml-syntax",
                                               "unexpected document end marker '...' before document content",
                                               {},
                                               std::string(line),
                                               YamlLocation{line_no, 1}});
        }
        return;
    }

    if (saw_any_directive)
    {
        errors.push_back(YamlContractError{"yaml-version",
                                           "missing '---' document start marker after YAML directive",
                                           {},
                                           {},
                                           last_directive_loc});
    }
}

bool has_explicit_question_indicator(const YamlSourceIndex& idx, std::size_t key_token_offset,
                                     std::size_t min_offset) noexcept
{
    const std::string_view text = idx.text();
    if (key_token_offset == 0 || key_token_offset > text.size())
    {
        return false;
    }
    std::size_t p = key_token_offset;
    while (p > 0 && text[p - 1] == ' ')
    {
        --p;
    }
    if (p > 0 && p < key_token_offset && text[p - 1] == '?')
    {
        return (p - 1) >= min_offset && is_structural_question_pos(text, p - 1);
    }
    if (p > 0 && text[p - 1] != '\n' && text[p - 1] != '\r')
    {
        return false;
    }
    const std::size_t key_line = idx.location_at(key_token_offset).line;
    for (std::size_t line_no = key_line > 1 ? key_line - 1 : 0; line_no >= 1; --line_no)
    {
        const std::size_t line_start = idx.line_start_offset(line_no);
        const std::string_view line = idx.line_content(line_no);
        if (line_start + line.size() <= min_offset)
        {
            return false;
        }
        if (is_blank_or_comment_line(line))
        {
            continue;
        }
        const std::string_view trimmed = strip_inline_comment(line);
        if (!trimmed.empty() && trimmed.back() == '?')
        {
            const std::size_t q_offset = line_start + (trimmed.size() - 1);
            return q_offset >= min_offset && is_structural_question_pos(text, q_offset);
        }
        return false;
    }
    return false;
}

void validate_doc_start_line(const YamlSourceIndex& idx, std::size_t doc_start_line, bool root_is_block_container,
                             std::vector<YamlContractError>& errors)
{
    if (doc_start_line == 0 || !root_is_block_container || doc_start_line > idx.line_count())
    {
        return;
    }
    const std::string_view line = idx.line_content(doc_start_line);
    if (!is_marker_line(line, "---"))
    {
        return;
    }
    std::size_t col = 3;
    while (col < line.size() && line[col] == ' ')
    {
        ++col;
    }
    if (col < line.size() && line[col] != '#')
    {
        errors.push_back(YamlContractError{
            "yaml-syntax",
            "block collection is not allowed on the same line as document start marker '---'; place it on the next line",
            {},
            std::string(line.substr(col)),
            YamlLocation{doc_start_line, col + 1}});
    }
}

void validate_post_document_lines(const YamlSourceIndex& idx, std::size_t after_line_1based,
                                  std::vector<YamlContractError>& errors)
{
    bool saw_doc_end = false;
    const std::size_t total = idx.line_count();
    for (std::size_t line_no = after_line_1based + 1; line_no <= total; ++line_no)
    {
        const std::string_view line = idx.line_content(line_no);
        if (is_blank_or_comment_line(line))
        {
            continue;
        }
        std::size_t indent = 0;
        while (indent < line.size() && line[indent] == ' ')
        {
            ++indent;
        }
        if (indent > 0 && is_marker_line(line.substr(indent), "..."))
        {
            errors.push_back(YamlContractError{
                "yaml-syntax", "document end marker '...' must not be indented", {}, "...",
                YamlLocation{line_no, indent + 1}});
            return;
        }
        if (is_marker_line(line, "..."))
        {
            const std::string_view rest = strip_inline_comment(line.substr(3));
            if (!rest.empty())
            {
                errors.push_back(YamlContractError{
                    "yaml-syntax", "unexpected trailing content after document end marker '...'", {},
                    std::string(line), YamlLocation{line_no, 1}});
                return;
            }
            if (saw_doc_end)
            {
                errors.push_back(YamlContractError{
                    "yaml-syntax", "duplicate document end marker '...' is not allowed", {}, "...",
                    YamlLocation{line_no, 1}});
                return;
            }
            saw_doc_end = true;
            continue;
        }
        if (is_marker_line(line, "---"))
        {
            errors.push_back(YamlContractError{
                "yaml-syntax", "multiple YAML documents are not allowed; keep exactly one document", {}, "---",
                YamlLocation{line_no, 1}});
            return;
        }
        if (!line.empty() && line[0] == '%')
        {
            const std::string_view body = strip_inline_comment(line);
            const std::string code = body.rfind("%TAG", 0) == 0 ? "yaml-syntax" : "yaml-version";
            errors.push_back(YamlContractError{
                code, "YAML directive '" + std::string(body) + "' is not allowed after document start", {},
                std::string(body), YamlLocation{line_no, 1}});
            return;
        }
        if (saw_doc_end)
        {
            errors.push_back(YamlContractError{
                "yaml-syntax", "unexpected content after document end marker '...'", {}, std::string(line),
                YamlLocation{line_no, 1}});
            return;
        }
    }
}

YamlLocation find_second_document_location(const YamlSourceIndex& idx, std::size_t first_doc_end_line,
                                           std::size_t fallback_offset) noexcept
{
    for (std::size_t line_no = first_doc_end_line + 1; line_no <= idx.line_count(); ++line_no)
    {
        if (is_marker_line(idx.line_content(line_no), "---"))
        {
            return YamlLocation{line_no, 1};
        }
    }
    return idx.location_at(fallback_offset);
}

} // namespace vehicle_sil::config::detail
