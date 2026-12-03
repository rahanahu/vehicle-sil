// SPDX-License-Identifier: MIT
//
// Offline `.canlog` v1 inspection, query, bucket, stats, and diff subcommand for vehicle_sil_launch.
#pragma once

#include "vehicle_sil/cli/args.hpp"

#include <string>

namespace vehicle_sil::launch_cli {

struct CanLogCliOutput
{
    int exit_code = cli::kExitOk;
    std::string stdout_text{};
    std::string stderr_text{};
};

/// Executes `vehicle_sil_launch can-log <summary|query|buckets|stats|diff> [options] [--] <file> [<file2>]`.
/// Throws `cli::UsageError` on invalid subcommand actions, options, or argument counts.
[[nodiscard]] CanLogCliOutput run_can_log_cli(const cli::Args& args);

} // namespace vehicle_sil::launch_cli
