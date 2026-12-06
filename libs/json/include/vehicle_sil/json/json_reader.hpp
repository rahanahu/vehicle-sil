// SPDX-License-Identifier: MIT
//
// Strict, zero-dependency RFC 8259 JSON parser for vehicle-sil's standalone libraries
// (vehicle_sil::json, header only, no SIL Kit). Rejects duplicate object keys, trailing
// tokens, non-finite numbers, invalid UTF-8/surrogates, and excessive nesting depth.
#pragma once

#include "vehicle_sil/json/json_writer.hpp"

#include <charconv>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_set>
#include <utility>
#include <variant>
#include <vector>

namespace vehicle_sil::json {

struct JsonValue;
struct JsonObjectEntry;

using JsonArray = std::vector<JsonValue>;

/// Insertion-ordered JSON object (keys are guaranteed unique by parse_json()).
class JsonObject
{
public:
    using Entry = JsonObjectEntry;
    using iterator = std::vector<Entry>::iterator;
    using const_iterator = std::vector<Entry>::const_iterator;

    JsonObject();
    ~JsonObject();
    JsonObject(const JsonObject&);
    JsonObject& operator=(const JsonObject&);
    JsonObject(JsonObject&&) noexcept;
    JsonObject& operator=(JsonObject&&) noexcept;

    [[nodiscard]] bool empty() const noexcept;
    [[nodiscard]] std::size_t size() const noexcept;
    [[nodiscard]] iterator begin() noexcept;
    [[nodiscard]] iterator end() noexcept;
    [[nodiscard]] const_iterator begin() const noexcept;
    [[nodiscard]] const_iterator end() const noexcept;

    void emplace_back(std::string key, JsonValue value);

    [[nodiscard]] const JsonValue* find(std::string_view key) const noexcept;

    [[nodiscard]] bool contains(std::string_view key) const noexcept;

private:
    std::vector<Entry> entries_;
};

struct JsonValue
{
    using Storage =
        std::variant<std::nullptr_t, bool, std::int64_t, std::uint64_t, double, std::string, JsonArray, JsonObject>;

    Storage data{nullptr};

    JsonValue() = default;
    JsonValue(std::nullptr_t) : data(nullptr) {}
    JsonValue(bool value) : data(value) {}
    JsonValue(std::int64_t value) : data(value) {}
    JsonValue(std::uint64_t value) : data(value) {}
    JsonValue(double value) : data(value) {}
    JsonValue(std::string value) : data(std::move(value)) {}
    JsonValue(JsonArray value) : data(std::move(value)) {}
    JsonValue(JsonObject value) : data(std::move(value)) {}

    [[nodiscard]] bool is_null() const noexcept { return std::holds_alternative<std::nullptr_t>(data); }
    [[nodiscard]] bool is_bool() const noexcept { return std::holds_alternative<bool>(data); }
    [[nodiscard]] bool is_int64() const noexcept { return std::holds_alternative<std::int64_t>(data); }
    [[nodiscard]] bool is_uint64() const noexcept { return std::holds_alternative<std::uint64_t>(data); }
    [[nodiscard]] bool is_integer() const noexcept { return is_int64() || is_uint64(); }
    [[nodiscard]] bool is_double() const noexcept { return std::holds_alternative<double>(data); }
    [[nodiscard]] bool is_number() const noexcept { return is_int64() || is_uint64() || is_double(); }
    [[nodiscard]] bool is_string() const noexcept { return std::holds_alternative<std::string>(data); }
    [[nodiscard]] bool is_array() const noexcept { return std::holds_alternative<JsonArray>(data); }
    [[nodiscard]] bool is_object() const noexcept { return std::holds_alternative<JsonObject>(data); }

    [[nodiscard]] const bool* as_bool() const noexcept { return std::get_if<bool>(&data); }
    [[nodiscard]] const std::string* as_string() const noexcept { return std::get_if<std::string>(&data); }
    [[nodiscard]] const JsonArray* as_array() const noexcept { return std::get_if<JsonArray>(&data); }
    [[nodiscard]] const JsonObject* as_object() const noexcept { return std::get_if<JsonObject>(&data); }

    [[nodiscard]] std::optional<std::int64_t> as_int64() const noexcept
    {
        if (const auto* i = std::get_if<std::int64_t>(&data))
        {
            return *i;
        }
        if (const auto* u = std::get_if<std::uint64_t>(&data))
        {
            if (*u <= static_cast<std::uint64_t>((std::numeric_limits<std::int64_t>::max)()))
            {
                return static_cast<std::int64_t>(*u);
            }
        }
        return std::nullopt;
    }

    [[nodiscard]] std::optional<std::uint64_t> as_uint64() const noexcept
    {
        if (const auto* u = std::get_if<std::uint64_t>(&data))
        {
            return *u;
        }
        if (const auto* i = std::get_if<std::int64_t>(&data))
        {
            if (*i >= 0)
            {
                return static_cast<std::uint64_t>(*i);
            }
        }
        return std::nullopt;
    }

    [[nodiscard]] std::optional<double> as_double() const noexcept
    {
        if (const auto* d = std::get_if<double>(&data))
        {
            return std::isfinite(*d) ? std::optional<double>(*d) : std::nullopt;
        }
        if (const auto* i = std::get_if<std::int64_t>(&data))
        {
            return static_cast<double>(*i);
        }
        if (const auto* u = std::get_if<std::uint64_t>(&data))
        {
            return static_cast<double>(*u);
        }
        return std::nullopt;
    }
};

struct JsonObjectEntry
{
    std::string first{};
    JsonValue second{};
};

inline JsonObject::JsonObject() = default;
inline JsonObject::~JsonObject() = default;
inline JsonObject::JsonObject(const JsonObject&) = default;
inline JsonObject& JsonObject::operator=(const JsonObject&) = default;
inline JsonObject::JsonObject(JsonObject&&) noexcept = default;
inline JsonObject& JsonObject::operator=(JsonObject&&) noexcept = default;

inline bool JsonObject::empty() const noexcept { return entries_.empty(); }
inline std::size_t JsonObject::size() const noexcept { return entries_.size(); }
inline JsonObject::iterator JsonObject::begin() noexcept { return entries_.begin(); }
inline JsonObject::iterator JsonObject::end() noexcept { return entries_.end(); }
inline JsonObject::const_iterator JsonObject::begin() const noexcept { return entries_.begin(); }
inline JsonObject::const_iterator JsonObject::end() const noexcept { return entries_.end(); }

inline void JsonObject::emplace_back(std::string key, JsonValue value)
{
    entries_.push_back(JsonObjectEntry{std::move(key), std::move(value)});
}

inline const JsonValue* JsonObject::find(std::string_view key) const noexcept
{
    for (const auto& entry : entries_)
    {
        if (entry.first == key)
        {
            return &entry.second;
        }
    }
    return nullptr;
}

inline bool JsonObject::contains(std::string_view key) const noexcept
{
    return find(key) != nullptr;
}

struct JsonParseResult
{
    std::optional<JsonValue> value{};
    std::string error{};

    [[nodiscard]] bool ok() const noexcept { return value.has_value() && error.empty(); }
};

namespace detail {

class JsonParser
{
public:
    JsonParser(std::string_view input, std::size_t max_depth) noexcept : input_(input), max_depth_(max_depth) {}

    [[nodiscard]] JsonParseResult parse()
    {
        skip_ws();
        if (eof())
        {
            return fail("empty JSON input");
        }
        auto root = parse_value(0);
        if (!root.ok())
        {
            return root;
        }
        skip_ws();
        if (!eof())
        {
            return fail("unexpected trailing content after JSON value");
        }
        return root;
    }

private:
    [[nodiscard]] bool eof() const noexcept { return pos_ >= input_.size(); }
    [[nodiscard]] char peek() const noexcept { return input_[pos_]; }

    void advance() noexcept
    {
        if (input_[pos_] == '\n')
        {
            ++line_;
            col_ = 1;
        }
        else
        {
            ++col_;
        }
        ++pos_;
    }

    void skip_ws() noexcept
    {
        while (!eof())
        {
            const char c = peek();
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n')
            {
                advance();
            }
            else
            {
                break;
            }
        }
    }

    [[nodiscard]] JsonParseResult fail(std::string_view message) const
    {
        return JsonParseResult{std::nullopt,
                               "JSON parse error at " + std::to_string(line_) + ":" + std::to_string(col_) + ": " +
                                   std::string(message)};
    }

    [[nodiscard]] JsonParseResult parse_value(std::size_t depth)
    {
        skip_ws();
        if (eof())
        {
            return fail("unexpected end of input");
        }
        const char c = peek();
        switch (c)
        {
        case '{':
            return parse_object(depth);
        case '[':
            return parse_array(depth);
        case '"':
            return parse_string_value();
        case 't':
            return parse_literal("true", JsonValue{true});
        case 'f':
            return parse_literal("false", JsonValue{false});
        case 'n':
            return parse_literal("null", JsonValue{nullptr});
        default:
            if (c == '-' || (c >= '0' && c <= '9'))
            {
                return parse_number();
            }
            return fail("unexpected character");
        }
    }

    [[nodiscard]] JsonParseResult parse_literal(std::string_view expected, JsonValue value)
    {
        if (input_.substr(pos_, expected.size()) != expected)
        {
            return fail("invalid literal");
        }
        for (std::size_t i = 0; i < expected.size(); ++i)
        {
            advance();
        }
        return JsonParseResult{std::move(value), {}};
    }

    [[nodiscard]] JsonParseResult parse_object(std::size_t depth)
    {
        if (depth >= max_depth_)
        {
            return fail("maximum nesting depth exceeded");
        }
        advance(); // '{'
        skip_ws();
        JsonObject object;
        if (!eof() && peek() == '}')
        {
            advance();
            return JsonParseResult{JsonValue{std::move(object)}, {}};
        }
        std::unordered_set<std::string> seen_keys;
        while (true)
        {
            skip_ws();
            if (eof() || peek() != '"')
            {
                return fail("expected object key string");
            }
            auto key_res = parse_raw_string();
            if (!key_res.has_value())
            {
                return JsonParseResult{std::nullopt, std::move(error_)};
            }
            if (!seen_keys.insert(*key_res).second)
            {
                return fail("duplicate object key '" + *key_res + "'");
            }
            skip_ws();
            if (eof() || peek() != ':')
            {
                return fail("expected ':' after object key");
            }
            advance();
            auto val_res = parse_value(depth + 1);
            if (!val_res.ok())
            {
                return val_res;
            }
            object.emplace_back(std::move(*key_res), std::move(*val_res.value));
            skip_ws();
            if (eof())
            {
                return fail("unterminated object");
            }
            if (peek() == ',')
            {
                advance();
                continue;
            }
            if (peek() == '}')
            {
                advance();
                return JsonParseResult{JsonValue{std::move(object)}, {}};
            }
            return fail("expected ',' or '}' in object");
        }
    }

    [[nodiscard]] JsonParseResult parse_array(std::size_t depth)
    {
        if (depth >= max_depth_)
        {
            return fail("maximum nesting depth exceeded");
        }
        advance(); // '['
        skip_ws();
        JsonArray array;
        if (!eof() && peek() == ']')
        {
            advance();
            return JsonParseResult{JsonValue{std::move(array)}, {}};
        }
        while (true)
        {
            auto elem = parse_value(depth + 1);
            if (!elem.ok())
            {
                return elem;
            }
            array.push_back(std::move(*elem.value));
            skip_ws();
            if (eof())
            {
                return fail("unterminated array");
            }
            if (peek() == ',')
            {
                advance();
                continue;
            }
            if (peek() == ']')
            {
                advance();
                return JsonParseResult{JsonValue{std::move(array)}, {}};
            }
            return fail("expected ',' or ']' in array");
        }
    }

    [[nodiscard]] JsonParseResult parse_string_value()
    {
        auto s = parse_raw_string();
        if (!s.has_value())
        {
            return JsonParseResult{std::nullopt, std::move(error_)};
        }
        return JsonParseResult{JsonValue{std::move(*s)}, {}};
    }

    [[nodiscard]] bool parse_hex4(std::uint32_t& out)
    {
        if (pos_ + 4 > input_.size())
        {
            error_ = fail("incomplete \\uXXXX escape").error;
            return false;
        }
        std::uint32_t value = 0;
        for (int i = 0; i < 4; ++i)
        {
            const char c = peek();
            std::uint32_t digit = 0;
            if (c >= '0' && c <= '9')
            {
                digit = static_cast<std::uint32_t>(c - '0');
            }
            else if (c >= 'a' && c <= 'f')
            {
                digit = static_cast<std::uint32_t>(10 + (c - 'a'));
            }
            else if (c >= 'A' && c <= 'F')
            {
                digit = static_cast<std::uint32_t>(10 + (c - 'A'));
            }
            else
            {
                error_ = fail("invalid hex digit in \\uXXXX escape").error;
                return false;
            }
            value = (value << 4) | digit;
            advance();
        }
        out = value;
        return true;
    }

    static void append_utf8(std::string& out, std::uint32_t cp)
    {
        if (cp <= 0x7Fu)
        {
            out.push_back(static_cast<char>(cp));
        }
        else if (cp <= 0x7FFu)
        {
            out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        }
        else if (cp <= 0xFFFFu)
        {
            out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        }
        else
        {
            out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
        }
    }

    [[nodiscard]] std::optional<std::string> parse_raw_string()
    {
        advance(); // '"'
        std::string out;
        while (!eof())
        {
            const unsigned char byte = static_cast<unsigned char>(peek());
            if (byte == '"')
            {
                advance();
                return out;
            }
            if (byte < 0x20u)
            {
                error_ = fail("unescaped control character in string").error;
                return std::nullopt;
            }
            if (byte == '\\')
            {
                advance();
                if (eof())
                {
                    error_ = fail("unterminated escape sequence").error;
                    return std::nullopt;
                }
                const char esc = peek();
                advance();
                switch (esc)
                {
                case '"':
                    out.push_back('"');
                    break;
                case '\\':
                    out.push_back('\\');
                    break;
                case '/':
                    out.push_back('/');
                    break;
                case 'b':
                    out.push_back('\b');
                    break;
                case 'f':
                    out.push_back('\f');
                    break;
                case 'n':
                    out.push_back('\n');
                    break;
                case 'r':
                    out.push_back('\r');
                    break;
                case 't':
                    out.push_back('\t');
                    break;
                case 'u': {
                    std::uint32_t code = 0;
                    if (!parse_hex4(code))
                    {
                        return std::nullopt;
                    }
                    if (code >= 0xDC00u && code <= 0xDFFFu)
                    {
                        error_ = fail("unexpected low surrogate in \\uXXXX escape").error;
                        return std::nullopt;
                    }
                    if (code >= 0xD800u && code <= 0xDBFFu)
                    {
                        if (pos_ + 2 > input_.size() || input_[pos_] != '\\' || input_[pos_ + 1] != 'u')
                        {
                            error_ = fail("unpaired high surrogate in \\uXXXX escape").error;
                            return std::nullopt;
                        }
                        advance();
                        advance();
                        std::uint32_t low = 0;
                        if (!parse_hex4(low))
                        {
                            return std::nullopt;
                        }
                        if (low < 0xDC00u || low > 0xDFFFu)
                        {
                            error_ = fail("invalid low surrogate in \\uXXXX escape").error;
                            return std::nullopt;
                        }
                        code = 0x10000u + (((code - 0xD800u) << 10) | (low - 0xDC00u));
                    }
                    append_utf8(out, code);
                    break;
                }
                default:
                    error_ = fail("invalid escape character").error;
                    return std::nullopt;
                }
                continue;
            }
            if (byte >= 0x80u)
            {
                const std::size_t n = utf8_sequence_length(input_.substr(pos_));
                if (n == 0)
                {
                    error_ = fail("invalid UTF-8 sequence in string").error;
                    return std::nullopt;
                }
                out.append(input_.substr(pos_, n));
                for (std::size_t i = 0; i < n; ++i)
                {
                    advance();
                }
                continue;
            }
            out.push_back(static_cast<char>(byte));
            advance();
        }
        error_ = fail("unterminated string").error;
        return std::nullopt;
    }

    [[nodiscard]] JsonParseResult parse_number()
    {
        const std::size_t start = pos_;
        bool negative = false;
        if (peek() == '-')
        {
            negative = true;
            advance();
            if (eof())
            {
                return fail("invalid number: missing digits after '-'");
            }
        }
        if (peek() == '0')
        {
            advance();
            if (!eof() && peek() >= '0' && peek() <= '9')
            {
                return fail("invalid number: leading zero");
            }
        }
        else if (peek() >= '1' && peek() <= '9')
        {
            while (!eof() && peek() >= '0' && peek() <= '9')
            {
                advance();
            }
        }
        else
        {
            return fail("invalid number");
        }

        bool is_float = false;
        if (!eof() && peek() == '.')
        {
            is_float = true;
            advance();
            if (eof() || peek() < '0' || peek() > '9')
            {
                return fail("invalid number: expected digit after '.'");
            }
            while (!eof() && peek() >= '0' && peek() <= '9')
            {
                advance();
            }
        }
        if (!eof() && (peek() == 'e' || peek() == 'E'))
        {
            is_float = true;
            advance();
            if (!eof() && (peek() == '+' || peek() == '-'))
            {
                advance();
            }
            if (eof() || peek() < '0' || peek() > '9')
            {
                return fail("invalid number: expected exponent digits");
            }
            while (!eof() && peek() >= '0' && peek() <= '9')
            {
                advance();
            }
        }

        const std::string_view token = input_.substr(start, pos_ - start);
        if (!is_float)
        {
            if (negative)
            {
                std::int64_t val = 0;
                const auto res = std::from_chars(token.data(), token.data() + token.size(), val);
                if (res.ec == std::errc{} && res.ptr == token.data() + token.size())
                {
                    return JsonParseResult{JsonValue{val}, {}};
                }
            }
            else
            {
                std::uint64_t val = 0;
                const auto res = std::from_chars(token.data(), token.data() + token.size(), val);
                if (res.ec == std::errc{} && res.ptr == token.data() + token.size())
                {
                    if (val <= static_cast<std::uint64_t>((std::numeric_limits<std::int64_t>::max)()))
                    {
                        return JsonParseResult{JsonValue{static_cast<std::int64_t>(val)}, {}};
                    }
                    return JsonParseResult{JsonValue{val}, {}};
                }
            }
        }

        double d = 0.0;
        const auto res = std::from_chars(token.data(), token.data() + token.size(), d);
        if (res.ec != std::errc{} || res.ptr != token.data() + token.size() || !std::isfinite(d))
        {
            return fail("number out of finite double range");
        }
        return JsonParseResult{JsonValue{d}, {}};
    }

    std::string_view input_;
    std::size_t max_depth_;
    std::size_t pos_ = 0;
    std::size_t line_ = 1;
    std::size_t col_ = 1;
    std::string error_{};
};

} // namespace detail

/// Parses a strict RFC 8259 JSON document.
[[nodiscard]] inline JsonParseResult parse_json(std::string_view text, std::size_t max_depth = 64)
{
    detail::JsonParser parser(text, max_depth);
    return parser.parse();
}

} // namespace vehicle_sil::json
