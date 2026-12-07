// SPDX-License-Identifier: MIT
//
// Private helpers shared between yaml_contract.cpp, yaml_contract_text.cpp, and
// yaml_contract_scalar.cpp. Internal to vehicle_sil_config.
#pragma once

#include "vehicle_sil/config/detail/yaml_contract.hpp"

#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::config::detail {

[[nodiscard]] inline int hex_digit_value(char c) noexcept
{
    if (c >= '0' && c <= '9')
    {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f')
    {
        return 10 + (c - 'a');
    }
    if (c >= 'A' && c <= 'F')
    {
        return 10 + (c - 'A');
    }
    return -1;
}

/// Indexed UTF-8 source buffer mapping byte offsets to 1-based (line, Unicode scalar column).
class YamlSourceIndex
{
public:
    /// Validates UTF-8 and (when yaml_mode is true) rejects raw C0/DEL/C1 control chars, NUL,
    /// standalone CR, raw tabs, and raw NEL/LS/PS line breaks while recording every line start.
    bool build_and_validate(std::string_view text, bool yaml_mode, std::vector<YamlContractError>& errors);

    /// Indexes all line starts without failing on invalid UTF-8 bytes (for best-effort locations).
    void build_lines_lossy(std::string_view text);

    [[nodiscard]] YamlLocation location_at(std::size_t byte_offset) const noexcept;
    [[nodiscard]] YamlLocation location_from_line_col_offset(std::size_t offset, std::size_t line_1based,
                                                             std::size_t col_1based) const noexcept;

    [[nodiscard]] std::size_t line_count() const noexcept { return line_starts_.size(); }
    [[nodiscard]] std::size_t line_start_offset(std::size_t line_1based) const noexcept;
    [[nodiscard]] std::string_view line_content(std::size_t line_1based) const noexcept;
    [[nodiscard]] std::string_view text() const noexcept { return text_; }

private:
    std::string_view text_{};
    std::vector<std::size_t> line_starts_{};
};

/// Strict double-quoted scalar decoder for YAML 1.2 and JSON modes.
bool decode_double_quoted_scalar(std::string_view raw_inner, std::size_t inner_start_offset, bool json_mode,
                                 const YamlSourceIndex& idx, std::string_view path, std::string& out,
                                 std::vector<YamlContractError>& errors);

/// Pure line/text boundary helpers (no rapidyaml dependency).
[[nodiscard]] bool is_blank_or_comment_line(std::string_view line) noexcept;
[[nodiscard]] std::string_view strip_yaml_inline_comment(std::string_view line) noexcept;
void scan_yaml_prolog(const YamlSourceIndex& idx, bool& has_yaml_directive, std::size_t& doc_start_line,
                      std::vector<YamlContractError>& errors);
void validate_doc_start_line(const YamlSourceIndex& idx, std::size_t doc_start_line, bool root_is_block_container,
                             std::vector<YamlContractError>& errors);
[[nodiscard]] bool has_explicit_question_indicator(const YamlSourceIndex& idx, std::size_t key_token_offset,
                                                   std::size_t min_offset) noexcept;
void validate_post_document_lines(const YamlSourceIndex& idx, std::size_t after_line_1based,
                                  std::vector<YamlContractError>& errors);
[[nodiscard]] YamlLocation find_second_document_location(const YamlSourceIndex& idx, std::size_t first_doc_end_line,
                                                         std::size_t fallback_offset) noexcept;

enum class PlainResolutionStatus
{
    Ok,
    Error,
};

/// Resolves an unquoted plain scalar under YAML 1.2 Core + forbidden numeric spelling rules.
PlainResolutionStatus resolve_yaml_plain_scalar(std::string_view text, const YamlLocation& loc,
                                                const std::string& path, YamlNode& node,
                                                std::vector<YamlContractError>& errors);

/// Resolves a JSON non-string scalar (null, true, false, exact int, finite RFC 8259 real).
PlainResolutionStatus resolve_json_plain_scalar(std::string_view text, const YamlLocation& loc,
                                                const std::string& path, YamlNode& node,
                                                std::vector<YamlContractError>& errors);

} // namespace vehicle_sil::config::detail
