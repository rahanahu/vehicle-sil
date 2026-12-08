// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch init: generates starter YAML 1.2 files with `# yaml-language-server: $schema=...`
// and current vehicle-sil format headers, strictly confined under the working directory.
#pragma once

#include <filesystem>
#include <optional>
#include <string>
#include <string_view>

namespace vehicle_sil::launch {

/// Which vehicle-sil YAML 1.2 file format `init` generates.
enum class InitKind
{
    Simulation, ///< vehicle_sil_simulation: 3
    Scenario,   ///< vehicle_sil_scenario: 2
    Template,   ///< vehicle_sil_scenario_template: 2
    Codec,      ///< vehicle_sil_codec: 1
    Dashboard,  ///< vehicle_sil_dashboard: 2
    Project,    ///< vehicle_sil_project: 2
};

/// Parses "simulation", "scenario", "template", "codec", "dashboard", or "project".
[[nodiscard]] std::optional<InitKind> parse_init_kind(std::string_view text) noexcept;

/// Canonical CLI name of `kind` ("simulation", "scenario", "template", "codec", "dashboard", "project").
[[nodiscard]] const char* to_string(InitKind kind) noexcept;

/// Default output filename (relative to the working directory) when `<path>` is omitted.
[[nodiscard]] std::string_view default_init_filename(InitKind kind) noexcept;

/// Relative schema path from the project root for `kind` (e.g. "schema/simulation.schema.json").
[[nodiscard]] std::string_view init_schema_path(InitKind kind) noexcept;

/// Generates the YAML 1.2 template text for `kind` (LF line endings, ending with '\n').
/// `schema_ref` overrides the `$schema=` URI/path when non-empty; otherwise `init_schema_path(kind)` is used.
[[nodiscard]] std::string init_template(InitKind kind, std::string_view schema_ref = {});

struct InitRequest
{
    InitKind kind = InitKind::Simulation;
    /// Output path as given by the user (UTF-8). Empty: uses `default_init_filename(kind)`.
    std::string path{};
    /// When false, refuses to overwrite an existing file.
    bool force = false;
    /// Base directory confining output paths. Empty: uses `std::filesystem::current_path()`.
    std::filesystem::path working_directory{};
};

enum class InitStatus
{
    Created,        ///< File written successfully
    AlreadyExists,  ///< Target exists and `force` was false
    InvalidPath,    ///< Target path is empty, invalid, escapes working directory, or crosses a symlink
    WriteFailed,    ///< Filesystem error while creating directories or writing file
};

struct InitResult
{
    InitStatus status = InitStatus::WriteFailed;
    /// Display path relative to the working directory (forward slashes) when resolved, else the requested path.
    std::string path{};
    /// Human-readable error message when `status != InitStatus::Created`.
    std::string error{};

    [[nodiscard]] bool ok() const noexcept { return status == InitStatus::Created; }
};

/// Generates and writes the requested YAML starter file strictly under `request.working_directory`
/// (or the current working directory if empty).
[[nodiscard]] InitResult run_init(const InitRequest& request);

} // namespace vehicle_sil::launch
