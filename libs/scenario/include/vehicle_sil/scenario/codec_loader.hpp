// SPDX-License-Identifier: MIT
//
// Unified CAN/J1939 codec definition loader (canonical JSON, Codec YAML, and Vector DBC)
// returning a validated `vehicle_sil::can_codec::DefinitionDocument`.
#pragma once

#include "vehicle_sil/can_codec/can_codec.hpp"
#include "vehicle_sil/can_codec/dbc_parser.hpp"

#include <optional>
#include <string_view>

namespace vehicle_sil::scenario {

/// Parses `"auto"`, `"raw"`, or `"j1939"` into `can_codec::DbcMode`; returns `std::nullopt` otherwise.
[[nodiscard]] std::optional<can_codec::DbcMode> parse_dbc_mode(std::string_view text) noexcept;

/// Parses a Codec YAML (`.yaml`/`.yml`) document into a validated `can_codec::DefinitionDocument`,
/// matching `python/vehicle_sil_control/codec_yaml.py` semantics (Raw CAN + J1939 messages,
/// `proprietary_a`/`proprietary_b`, `selector`, `values` enums, `special_values`/`not_available`/`error`,
/// `indicators`/`indicator_profiles` including built-in `j1939` profile with automatic `raw_min`/`raw_max`
/// narrowing).
[[nodiscard]] can_codec::ParseDocumentResult parse_codec_yaml_to_document(
    std::string_view yaml_text, std::string_view filename = "<yaml>");

/// Loads and validates a codec definition document by file extension:
/// - `.json` -> `can_codec::parse_definition_json()`
/// - `.dbc` -> `can_codec::parse_dbc_to_document()`
/// - `.yaml` / `.yml` -> `parse_codec_yaml_to_document()`
/// Always validates the resulting `DefinitionDocument` with `can_codec::validate_document()`.
[[nodiscard]] can_codec::ParseDocumentResult load_codec_document(
    std::string_view filename, std::string_view text,
    can_codec::DbcMode dbc_mode = can_codec::DbcMode::Auto);

} // namespace vehicle_sil::scenario
