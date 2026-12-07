// SPDX-License-Identifier: MIT
//
// Shared helpers mapping resolved YAML 1.2 Core (or JSON) contract nodes to vehicle-sil config
// primitives (ParamValue, CanFaultConfig, error formatting, format mode resolution). Internal.
#pragma once

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/detail/yaml_contract.hpp"

#include <cstddef>
#include <functional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::config::detail {

/// Resolves YamlContractMode from ConfigInputFormat (Auto peeks at the first non-whitespace byte).
[[nodiscard]] YamlContractMode resolve_contract_mode(std::string_view text, ConfigInputFormat format) noexcept;

/// True when a contract error prevents validating the parsed document structure.
[[nodiscard]] bool is_fatal_contract_error(const YamlContractError& err) noexcept;

/// Human-readable description of a resolved YamlNode for diagnostic messages.
[[nodiscard]] std::string shown_yaml_value(const YamlNode& node);

/// Canonical decimal text for a Real YamlNode (normalizing YAML-only forms like ".5", "+1.5", "1.").
[[nodiscard]] std::string canonical_real_text(const YamlNode& node);

/// Populates a typed ParamValue from a scalar YamlNode (Bool, Int, Real, or String).
/// Returns false with `error_code` and `error_message` if the node is null, a container, out of
/// 64-bit integer range, or (when `forbid_param_refs` is true) a string containing "${".
[[nodiscard]] bool param_value_from_yaml(const YamlNode& node, std::string name, ParamSource source, std::size_t line,
                                         bool forbid_param_refs, ParamValue& out, std::string& error_code,
                                         std::string& error_message, std::string_view label_prefix = {});

/// Reads a `faults:` sequence of CAN fault rules from a resolved YamlNode.
[[nodiscard]] std::vector<CanFaultConfig> read_faults_from_yaml(
    const YamlNode& node, const std::string& prefix,
    const std::function<bool(const YamlNode&)>& has_contract_error,
    const std::function<void(std::string code, const YamlNode* value_node, const YamlMapEntry* key_entry,
                             std::size_t fallback_line, std::string message)>& emit_error);

} // namespace vehicle_sil::config::detail
