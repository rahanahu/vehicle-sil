// SPDX-License-Identifier: MIT
//
// Unified CAN/J1939 codec definition loader (canonical JSON, Codec YAML, and Vector DBC)
// returning a validated `vehicle_sil::can_codec::DefinitionDocument`, plus `simulation.yaml`
// `networks[].codecs` preloading and validation.
#pragma once

#include "vehicle_sil/can_codec/can_codec.hpp"
#include "vehicle_sil/can_codec/dbc_parser.hpp"
#include "vehicle_sil/config/config.hpp"

#include <cstddef>
#include <functional>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::config {

/// A codec file attached to a CAN network in `simulation.yaml` (`networks[].codecs`),
/// pre-loaded from the configuration file's directory for configuration and scenario checking.
struct PreloadedNetworkCodec
{
    std::string network{};
    std::string file{};        ///< shown path as written in simulation.yaml
    std::string config_file{}; ///< simulation.yaml path for diagnostics (empty when unknown)
    can_codec::DbcMode dbc_mode = can_codec::DbcMode::Auto;
    std::size_t line = 0; ///< 1-based line in simulation.yaml (0 if unset)
    std::string text{};   ///< file contents when `read_error` is empty
    std::string read_error{};
};

/// Callback that reads a codec file relative to the configuration file's directory, returning
/// `std::nullopt` and populating `problem` on failure.
using CodecFileReader = std::function<std::optional<std::string>(const std::string& path, std::string& problem)>;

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

/// Formats codec registration conflicts for diagnostic messages.
[[nodiscard]] std::string format_codec_conflicts(std::span<const can_codec::ConflictInfo> conflicts);

/// Pre-loads CAN network codec files declared in `config.networks` (`kind: can`, `valid: true`)
/// using `read_config_file` relative to the configuration file's directory.
[[nodiscard]] std::vector<PreloadedNetworkCodec> preload_network_codecs(
    const SimulationConfig& config, std::string_view config_file, const CodecFileReader& read_config_file = {});

/// Parses and registers `codecs` into `registry`, appending any diagnostics to `findings`
/// (`"scenario-codec-file"`, `"scenario-codec"`, `"scenario-codec-conflict"`).
void register_preloaded_network_codecs(std::span<const PreloadedNetworkCodec> codecs,
                                       can_codec::CodecRegistry& registry,
                                       std::vector<Finding>& findings);

/// Validates, parses, and conflict-checks CAN network codecs declared in `config.networks`
/// even when no `--scenario` is passed.
[[nodiscard]] std::vector<Finding> check_network_codecs(const SimulationConfig& config, std::string_view config_file,
                                                        const CodecFileReader& read_config_file = {});

} // namespace vehicle_sil::config
