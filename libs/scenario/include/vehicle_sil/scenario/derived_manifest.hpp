// SPDX-License-Identifier: MIT
//
// Declarative derived-variable plugin manifest (schema/derived.schema.json).
// Pure parsing and catalog validation: no filesystem access, no dynamic library loading,
// and no environment variable reading. Used by `check --derived` and `run --derived`.
#pragma once

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/scenario/scenario.hpp"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::scenario {

/// Format version of a declarative derived-variable manifest ("vehicle_sil_derived").
inline constexpr int kDerivedManifestFormat = 1;
/// Maximum number of plugin instances allowed in a single manifest.
inline constexpr std::size_t kMaxDerivedPlugins = 64;
/// Maximum number of inputs or outputs per plugin instance.
inline constexpr std::size_t kMaxDerivedPluginVariables = 128;

/// One declared plugin instance in a derived manifest.
struct DerivedPluginDecl
{
    std::string id{};          ///< unique instance alias (defaults to `plugin`)
    std::string plugin{};      ///< ABI plugin name (must match vtbl->name and --allow-derived-plugin)
    std::string participant{}; ///< virtual read-only participant name exposed to scenarios/timeline
    std::int64_t step_ms = 0;  ///< nominal output cadence in milliseconds (1..config::kMaxMillis)
    std::string trigger{};     ///< "<participant>.<variable>", must appear in `inputs`
    std::vector<std::string> inputs{};  ///< "<participant>.<variable>" real ECU inputs
    std::vector<std::string> outputs{}; ///< variable names exposed under `participant`
    std::string config_json = "{}";     ///< canonical JSON object passed to create()

    friend bool operator==(const DerivedPluginDecl&, const DerivedPluginDecl&) = default;
};

/// One virtual read-only participant aggregated from all plugin instances sharing `name`.
struct DerivedParticipantDecl
{
    std::string name{};
    std::int64_t step_ms = 0;
    std::vector<std::string> outputs{};

    friend bool operator==(const DerivedParticipantDecl&, const DerivedParticipantDecl&) = default;
};

/// Validated declarative derived-variable manifest.
struct DerivedManifest
{
    std::string file{}; ///< shown file path for diagnostics
    std::vector<DerivedPluginDecl> plugins{};
    std::vector<DerivedParticipantDecl> participants{}; ///< aggregated virtual participants in first-seen order
    std::vector<std::string> source_participants{};     ///< distinct real source participants in first-seen order
    std::vector<std::string> source_variables{};        ///< distinct real "<participant>.<variable>" in first-seen order

    [[nodiscard]] bool empty() const noexcept { return plugins.empty(); }

    friend bool operator==(const DerivedManifest&, const DerivedManifest&) = default;
};

/// Result of reading a declarative derived manifest from JSON text.
struct DerivedManifestRead
{
    std::optional<DerivedManifest> manifest{};
    std::vector<config::Finding> findings{};
};

/// Validates whether `name` is a legal derived plugin name (non-empty ASCII `[A-Za-z0-9_.-]+`,
/// no path separators or '=').
[[nodiscard]] bool is_valid_derived_plugin_name(std::string_view name) noexcept;

/// Parses and structurally validates a declarative derived manifest JSON document.
/// Rejects any library path, runtime authorization, or external command keys.
/// Pure function: performs no filesystem access or dynamic loading.
[[nodiscard]] DerivedManifestRead read_derived_manifest(std::string_view text, std::string_view shown);

/// Validates `manifest` against the real participants in `base_catalog` (before derived
/// participants are appended):
/// - no derived participant collides with a real participant;
/// - every real source participant and input variable exists and is usable in `base_catalog`;
/// - no input references a derived participant (no derived-to-derived chaining).
[[nodiscard]] std::vector<config::Finding> validate_derived_manifest(const DerivedManifest& manifest,
                                                                     const ScenarioCatalog& base_catalog);

} // namespace vehicle_sil::scenario
