// SPDX-License-Identifier: MIT
//
// Pure CLI subcommand schema, help text, pre-parse option scanning, version argument parsing,
// and usage diagnostic formatting for vehicle_sil_launch. No process, thread, or filesystem I/O.
#pragma once

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/launch/error_result.hpp"

#include <chrono>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::launch_cli {

enum class Subcommand
{
    None,
    Check,
    Run,
    Serve,
    Test,
    Connections,
    Version,
};

[[nodiscard]] std::optional<Subcommand> parse_subcommand(std::string_view token);
[[nodiscard]] launch::CommandKind command_kind(Subcommand subcommand);
[[nodiscard]] std::string_view usage_hint(Subcommand subcommand);
[[nodiscard]] const char* help_text(Subcommand subcommand, bool control_server_enabled);

struct CommandSpec
{
    std::span<const std::string_view> value_options;
    std::span<const std::string_view> flags;
    std::span<const std::string_view> repeatable;
};

[[nodiscard]] CommandSpec command_spec(Subcommand subcommand);

struct CommandScan
{
    bool help = false;
    bool version = false;
    bool json = false;
    std::string file{};
};

/// Scans the arguments after `<command>` using that command's option schema: locates `--help`/`-h`,
/// `--version`, `--json`/`--json=true|false`, and the target `<file>` (for usage-error JSON
/// and `serve` hello before `cli::Args` parses).
[[nodiscard]] CommandScan scan_command_args(const CommandSpec& spec, const std::vector<std::string>& rest,
                                            bool allow_extra_positionals = false);

/// --events-stall-ms: at least this (a reader may stop for a moment), and what fits the clocks.
inline constexpr std::int64_t kMinEventsStallMs = 1000;
inline constexpr std::int64_t kMaxEventsStallMs = 86'400'000;

/// The value of --events-stall-ms in `arguments` if it is one the option takes; else the default
/// (the events start before the command line is read as a whole, which then says what is wrong).
[[nodiscard]] std::chrono::milliseconds events_stall_timeout(const std::vector<std::string>& arguments);

/// Formats usage error findings and the command's usage hint into individual stderr lines.
[[nodiscard]] std::vector<std::string> format_usage_stderr_lines(const std::vector<config::Finding>& errors,
                                                                 Subcommand subcommand, const std::string& file = {});

enum class VersionPrecheck
{
    None,
    Help,
    Version,
};

/// Scans arguments after `version` up to `--` for `--help`/`-h` or `--version`.
[[nodiscard]] VersionPrecheck scan_version_precheck(const std::vector<std::string>& rest);

struct VersionArgs
{
    bool json = false;
    std::string error{};
};

/// Parses arguments of `version` or `--version` (accepts only `--json[=true|false]`).
[[nodiscard]] VersionArgs parse_version_args(const std::vector<std::string>& rest);

/// Optional features this build adds to `launch::kFeatures` for `version --json`.
[[nodiscard]] std::vector<std::string_view> build_features(bool control_server_enabled);

} // namespace vehicle_sil::launch_cli
