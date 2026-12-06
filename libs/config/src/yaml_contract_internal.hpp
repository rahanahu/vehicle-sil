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

/// Indexed UTF-8 source buffer mapping byte offsets to 1-based (line, Unicode scalar column).
class YamlSourceIndex
{
public:
    /// Validates UTF-8 and (when yaml_mode is true) rejects raw NUL, standalone CR, raw tabs,
    /// and raw NEL/LS/PS line breaks while recording every line start byte offset.
    bool build_and_validate(std::string_view text, bool yaml_mode, std::vector<YamlContractError>& errors);

    [[nodiscard]] YamlLocation location_at(std::size_t byte_offset) const noexcept;
    [[nodiscard]] YamlLocation location_from_line_col_offset(std::size_t offset, std::size_t line_1based,
                                                             std::size_t col_1based) const noexcept;

    [[nodiscard]] std::size_t line_count() const noexcept { return line_starts_.size(); }
    [[nodiscard]] std::string_view line_content(std::size_t line_1based) const noexcept;
    [[nodiscard]] std::string_view text() const noexcept { return text_; }

private:
    std::string_view text_{};
    std::vector<std::size_t> line_starts_{};
};

/// Strict double-quoted scalar decoder for YAML 1.2 and JSON modes.
/// Rejects active \x80..\xFF in YAML mode, lone surrogates, out-of-range \U escapes, and invalid
/// escapes, while combining valid UTF-16 surrogate pairs into UTF-8.
bool decode_double_quoted_scalar(std::string_view raw_inner, std::size_t inner_start_offset, bool json_mode,
                                 const YamlSourceIndex& idx, std::string_view path, std::string& out,
                                 std::vector<YamlContractError>& errors);

enum class PlainResolutionStatus
{
    Ok,
    Error,
};

/// Resolves an unquoted plain scalar under YAML 1.2 Core + forbidden numeric spelling rules.
PlainResolutionStatus resolve_yaml_plain_scalar(std::string_view text, const YamlLocation& loc,
                                                const std::string& path, YamlNode& node,
                                                std::vector<YamlContractError>& errors);

/// Resolves a JSON non-string scalar (null, true, false, exact int, finite real).
PlainResolutionStatus resolve_json_plain_scalar(std::string_view text, const YamlLocation& loc,
                                                const std::string& path, YamlNode& node,
                                                std::vector<YamlContractError>& errors);

} // namespace vehicle_sil::config::detail
