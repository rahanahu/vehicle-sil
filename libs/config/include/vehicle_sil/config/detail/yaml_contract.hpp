// SPDX-License-Identifier: MIT
//
// Shared YAML 1.2 Core input contract parser, validator, and scalar resolver for vehicle-sil's
// owned YAML files (simulation, scenario, scenario template), with an explicit JSON mode that
// preserves JSON semantics without leaking YAML-only rules. Internal to vehicle_sil_config.
#pragma once

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::config::detail {

/// Explicitly selects YAML vs JSON parsing without guessing from the first character.
enum class YamlContractMode
{
    Yaml, ///< Owned YAML (.yaml/.yml or inline YAML): always YAML, even for root flow maps '{...}'.
    Json, ///< JSON input mode: preserves JSON semantics and escapes without YAML-only restrictions.
};

/// Lexical style of a scalar in the source text.
enum class YamlScalarStyle
{
    None,         ///< Container or empty document.
    Plain,        ///< Unquoted scalar (including an empty plain value).
    SingleQuoted, ///< '...'
    DoubleQuoted, ///< "..."
    Literal,      ///< |
    Folded,       ///< >
};

/// Resolved YAML 1.2 Core kind of a node.
enum class YamlNodeKind
{
    Null,
    Bool,
    Int,
    Real,
    String,
    Sequence,
    Mapping,
};

/// 1-based source location where column counts Unicode scalar values (code points), not UTF-8 bytes.
struct YamlLocation
{
    std::size_t line = 0;   ///< 1-based line number (0 if unknown).
    std::size_t column = 0; ///< 1-based Unicode scalar column (0 if unknown).

    friend bool operator==(const YamlLocation&, const YamlLocation&) = default;
};

/// Exact integer value resolved from a YAML 1.2 Core integer scalar (signed decimal or unsigned 0x hex).
/// Keeps exact sign and 64-bit signed/unsigned ranges without silently narrowing to double or string.
struct YamlIntValue
{
    std::optional<std::int64_t> i64{};
    std::optional<std::uint64_t> u64{};
    bool negative = false;         ///< true strictly when mathematically < 0.
    bool is_hex = false;           ///< true when written with lowercase 0x prefix.
    std::string canonical_decimal; ///< Exact canonical base-10 string (e.g. "10", "-9223372036854775808").

    [[nodiscard]] bool fits_int64() const noexcept { return i64.has_value(); }
    [[nodiscard]] bool fits_uint64() const noexcept { return u64.has_value(); }
    [[nodiscard]] bool fits_64bit() const noexcept { return i64.has_value() || u64.has_value(); }

    friend bool operator==(const YamlIntValue&, const YamlIntValue&) = default;
};

/// A diagnostic emitted during YAML contract parsing or validation.
struct YamlContractError
{
    /// Rule code: "yaml-syntax", "yaml-version", "yaml-number-spelling", "yaml-number-range",
    /// "yaml-duplicate-key", "yaml-type", "yaml-limit".
    std::string code;
    std::string message;
    std::string path;                             ///< Dot/bracket field path ("" for document/root).
    std::string raw;                              ///< Offending raw source token when available.
    YamlLocation location{};                      ///< 1-based line and Unicode scalar column.
    std::optional<YamlLocation> first_location{}; ///< First occurrence for "yaml-duplicate-key".
    std::string detail{};                         ///< Optional source snippet for syntax errors.

    friend bool operator==(const YamlContractError&, const YamlContractError&) = default;
};

/// Optional parsing mode and resource budgets.
struct YamlContractOptions
{
    YamlContractMode mode = YamlContractMode::Yaml;
    std::size_t max_bytes = 0;         ///< 0 = unlimited.
    std::size_t max_depth = 0;         ///< 0 = unlimited.
    std::size_t max_nodes = 0;         ///< 0 = unlimited.
    std::size_t max_scalar_length = 0; ///< 0 = unlimited.
};

struct YamlNode;

/// One key-value entry in a mapping (keys are always decoded strings and guaranteed unique on success).
struct YamlMapEntry
{
    std::string key;
    std::string raw_key;
    YamlScalarStyle key_style = YamlScalarStyle::Plain;
    YamlLocation key_location{};
    std::unique_ptr<YamlNode> value;
};

/// One resolved node in a parsed YAML/JSON contract document.
struct YamlNode
{
    YamlNodeKind kind = YamlNodeKind::Null;
    YamlScalarStyle style = YamlScalarStyle::None;
    YamlLocation location{}; ///< 1-based line and Unicode scalar column of the value token.
    std::string raw{};       ///< Unfiltered raw scalar text (empty for containers or empty null).
    std::string path{};      ///< Field path from root (e.g. "messages[0].length").

    // Resolved scalar payloads (active according to `kind`):
    bool bool_value = false;
    YamlIntValue int_value{};
    double real_value = 0.0;
    std::string string_value{};

    // Container payloads (active according to `kind`):
    std::vector<std::unique_ptr<YamlNode>> sequence_items{};
    std::vector<YamlMapEntry> mapping_entries{};

    [[nodiscard]] bool is_null() const noexcept { return kind == YamlNodeKind::Null; }
    [[nodiscard]] bool is_bool() const noexcept { return kind == YamlNodeKind::Bool; }
    [[nodiscard]] bool is_int() const noexcept { return kind == YamlNodeKind::Int; }
    [[nodiscard]] bool is_real() const noexcept { return kind == YamlNodeKind::Real; }
    [[nodiscard]] bool is_string() const noexcept { return kind == YamlNodeKind::String; }
    [[nodiscard]] bool is_sequence() const noexcept { return kind == YamlNodeKind::Sequence; }
    [[nodiscard]] bool is_mapping() const noexcept { return kind == YamlNodeKind::Mapping; }
    [[nodiscard]] bool is_quoted() const noexcept
    {
        return style == YamlScalarStyle::SingleQuoted || style == YamlScalarStyle::DoubleQuoted;
    }
    [[nodiscard]] bool is_block_scalar() const noexcept
    {
        return style == YamlScalarStyle::Literal || style == YamlScalarStyle::Folded;
    }

    /// Strict typed field accessors per the vehicle-sil YAML contract:
    /// - Integer fields accept ONLY Kind::Int (rejecting Real values such as 1.0 and 1e3).
    /// - Real fields accept Kind::Real and 64-bit Kind::Int.
    /// - Bool fields accept ONLY Kind::Bool.
    /// - String fields accept ONLY Kind::String.
    [[nodiscard]] std::optional<bool> as_bool() const noexcept;
    [[nodiscard]] std::optional<std::int64_t> as_int64() const noexcept;
    [[nodiscard]] std::optional<std::uint64_t> as_uint64() const noexcept;
    [[nodiscard]] std::optional<double> as_real() const noexcept;
    [[nodiscard]] std::optional<std::string_view> as_string() const noexcept;

    [[nodiscard]] const YamlNode* find(std::string_view key) const noexcept;
    [[nodiscard]] const YamlMapEntry* find_entry(std::string_view key) const noexcept;
};

/// Result of parsing and validating one document under the YAML/JSON contract.
struct YamlContractResult
{
    std::unique_ptr<YamlNode> root{};
    std::vector<YamlContractError> errors{};
    bool empty = false;              ///< true when the input contains only whitespace/comments.
    bool has_yaml_directive = false; ///< true when %YAML 1.2 was present.

    [[nodiscard]] bool ok() const noexcept { return errors.empty(); }
};

/// Parses and validates `text` under the vehicle-sil YAML 1.2 Core contract (or explicit JSON mode).
[[nodiscard]] YamlContractResult parse_yaml_contract(std::string_view text, YamlContractOptions options = {});

/// Convenience helper for YamlContractMode::Yaml.
[[nodiscard]] inline YamlContractResult parse_yaml_contract_yaml(std::string_view text)
{
    return parse_yaml_contract(text, YamlContractOptions{YamlContractMode::Yaml});
}

/// Convenience helper for YamlContractMode::Json.
[[nodiscard]] inline YamlContractResult parse_yaml_contract_json(std::string_view text)
{
    return parse_yaml_contract(text, YamlContractOptions{YamlContractMode::Json});
}

/// Checks whether an unquoted plain scalar violates the forbidden numeric spelling rules
/// (leading-zero decimal, octal, binary, underscore digit separators, uppercase/signed hex,
/// or non-finite .nan/.inf). Returns a diagnostic message if forbidden, else std::nullopt.
[[nodiscard]] std::optional<std::string> check_forbidden_number_spelling(std::string_view plain_text);

/// Computes the 1-based (line, Unicode scalar column) for `byte_offset` in a BOM-stripped UTF-8 buffer.
[[nodiscard]] YamlLocation utf8_scalar_location(std::string_view utf8_text, std::size_t byte_offset);

} // namespace vehicle_sil::config::detail
