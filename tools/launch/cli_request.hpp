// SPDX-License-Identifier: MIT
//
// Pure CLI argument and --request file conversion into launch::RunRequest and subcommand options
// for vehicle_sil_launch, plus request-level usage diagnostics. Host hooks are injectable via
// RequestEnv so unit tests can exercise every subcommand and error path in-process.
#pragma once

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/launch/connections.hpp"
#include "vehicle_sil/launch/init.hpp"
#include "vehicle_sil/launch/monitor.hpp"
#include "vehicle_sil/launch/request.hpp"
#include "vehicle_sil/launch/test.hpp"

#include <filesystem>
#include <functional>
#include <optional>
#include <string>
#include <vector>

namespace vehicle_sil::launch_cli {

/// What is wrong with the file of --request: every error of it, for usage_error().
struct RequestFileError
{
    std::vector<config::Finding> findings;
};

/// Reads `--request <file>` text: empty return on success, else a diagnostic reason.
using RequestTextReader = std::function<std::string(const std::string& name, std::string& text)>;

/// Host hooks used while turning CLI arguments into a RunRequest or subcommand options.
/// Unset callbacks fall back to pure defaults (empty tool directory) or the production helpers
/// via default_request_env().
struct RequestEnv
{
    bool control_server_enabled = false;
    /// Called lazily only when the request needs the launcher's directory (--connect, connections, serve).
    std::function<std::filesystem::path()> tool_directory{};
    /// Reads `--request <file>` text. Empty: falls back to launch::read_request_file_text().
    RequestTextReader read_request_text{};
    /// Generates a launcher instance ID for `run --control`. Empty: falls back to launch::new_launcher_instance().
    std::function<std::string()> new_instance{};
    /// Compares two UTF-8 file paths for identity (`--control-metrics` vs `--request`). Empty: falls back to launch::same_file_path().
    std::function<bool(const std::string&, const std::string&)> same_file{};
};

/// Production environment wired to the current executable, filesystem, and instance generator.
[[nodiscard]] RequestEnv default_request_env(bool control_server_enabled);

/// --request <file>: the request file, which the arguments are laid over. Without the option
/// there is none, and a request is the arguments alone.
struct RequestArgument
{
    std::optional<launch::RequestFile> file{};
    launch::RequestOverrides overrides{};

    /// `arguments` with what the file adds (launch::with_request_file()).
    [[nodiscard]] launch::RunRequest over(const launch::RunRequest& arguments, const RequestEnv& env = {}) const;
};

/// Reads the file of --request, if the option is given. Only this file: none is looked for.
/// Throws cli::UsageError for an empty path or RequestFileError with what is wrong with the file.
[[nodiscard]] RequestArgument read_request_argument(const cli::Args& args, const RequestEnv& env = {});

/// Refuses the first rule of the request that its fields so far break (launch::validate_request()).
/// Called where the arguments are read in the order the user's mistakes are reported in: a rule
/// whose fields are not read yet does not fire. With a request file (`asked`) nothing is judged
/// here: the file gives fields too, so the rules wait until every argument is read
/// (whole_request()).
void require_valid(const launch::RunRequest& request, launch::RequestCommand command, const RequestArgument& asked = {});

/// The request of the command once every argument is read: `arguments` over the request file, if
/// there is one, judged as a whole (launch::validate_request(); the first rule broken is refused).
[[nodiscard]] launch::RunRequest whole_request(const launch::RunRequest& arguments, launch::RequestCommand command,
                                               const RequestArgument& asked, const RequestEnv& env = {});

void read_speed(const cli::Args& args, launch::RunIntent& intent);
void read_after_scenario(const cli::Args& args, launch::RunIntent& intent);

/// Parses repeatable `--connect <network>=<target>` options and rejects malformed or duplicate networks.
[[nodiscard]] std::vector<config::ConnectRequest> read_connect_arguments(const cli::Args& args);

/// --control and its files, as given: the run reads and checks them (launch::run_file()), and a
/// value that is wrong comes back as a usage error of the run.
void read_control(const cli::Args& args, launch::RunHost& host);

/// What check, run and test share: the configuration file and the arguments that say what to run.
[[nodiscard]] launch::RunRequest read_request(const cli::Args& args, launch::RequestCommand command,
                                              const RequestArgument& asked = {}, const RequestEnv& env = {});

struct ParsedCheck
{
    launch::RunRequest request{};
    bool file_only = false;
    bool scenario_only = false;
    bool json = false;
};

[[nodiscard]] ParsedCheck build_check_request(const cli::Args& args, const RequestEnv& env = {});

struct ParsedConnections
{
    std::string file{};
    launch::ConnectionsOptions options{};
    bool json = false;
};

[[nodiscard]] ParsedConnections build_connections_request(const cli::Args& args, const RequestEnv& env = {});

struct ParsedRun
{
    launch::RunRequest request{};
    bool json = false;
};

[[nodiscard]] ParsedRun build_run_request(const cli::Args& args, const RequestEnv& env = {});

struct ParsedServe
{
    launch::RunRequest base{};
    bool once = false;
};

[[nodiscard]] ParsedServe build_serve_request(const cli::Args& args, const RequestEnv& env = {});

struct ParsedTest
{
    launch::TestOptions options{};
    bool json = false;
};

[[nodiscard]] ParsedTest build_test_options(const cli::Args& args, const RequestEnv& env = {});

[[nodiscard]] launch::MonitorRequest build_monitor_request(const cli::Args& args);

[[nodiscard]] launch::InitRequest build_init_request(const cli::Args& args);

} // namespace vehicle_sil::launch_cli
