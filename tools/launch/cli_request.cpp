// SPDX-License-Identifier: MIT
#include "cli_request.hpp"

#include "cli_spec.hpp"

#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/launch/execution_runtime.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <system_error>

namespace vehicle_sil::launch_cli {

namespace {

std::filesystem::path resolve_tool_directory(const RequestEnv& env)
{
    return env.tool_directory ? env.tool_directory() : std::filesystem::path{};
}

std::string resolve_request_text(const RequestEnv& env, const std::string& name, std::string& text)
{
    if (env.read_request_text)
    {
        return env.read_request_text(name, text);
    }
    return launch::read_request_file_text(process::path_from_utf8(name), text);
}

std::string resolve_new_instance(const RequestEnv& env)
{
    return env.new_instance ? env.new_instance() : launch::new_launcher_instance();
}

bool resolve_same_file(const RequestEnv& env, const std::string& a, const std::string& b)
{
    if (env.same_file)
    {
        return env.same_file(a, b);
    }
    return launch::same_file_path(process::path_from_utf8(a), process::path_from_utf8(b));
}

std::int64_t parse_bounded_ms(const cli::Args& args, const char* option, std::int64_t otherwise, std::int64_t min)
{
    const auto count = args.millis(option, std::chrono::milliseconds(otherwise)).count();
    if (count < min || count > config::kMaxMillis)
    {
        throw cli::UsageError("--" + std::string(option) + " must be between " + std::to_string(min) + " and " +
                              std::to_string(config::kMaxMillis));
    }
    return static_cast<std::int64_t>(count);
}

bool read_control_options(const cli::Args& args, launch::RunHost& host, bool control_server_enabled)
{
    const bool control = args.has("control");
    for (const char* option : {"control-credentials", "control-tls-cert", "control-tls-key", "control-audit-log"})
    {
        if (args.has(option) && !control)
        {
            throw cli::UsageError("--" + std::string(option) + " is for --control: without it there is no control server");
        }
    }
    if (control && !control_server_enabled)
    {
        throw cli::UsageError("--control needs a vehicle_sil_launch built with the control server: configure with "
                              "-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON (it needs gRPC) and build again; `vehicle_sil_launch "
                              "version --json` lists control-server in its features when it has it (docs/control-api.md)");
    }
    if (control)
    {
        read_control(args, host);
    }
    return control;
}

} // namespace

RequestEnv default_request_env(bool control_server_enabled)
{
    RequestEnv env;
    env.control_server_enabled = control_server_enabled;
    env.tool_directory = [] { return process::current_executable().parent_path(); };
    env.read_request_text = [](const std::string& name, std::string& text) {
        return launch::read_request_file_text(process::path_from_utf8(name), text);
    };
    env.new_instance = launch::new_launcher_instance;
    env.same_file = [](const std::string& a, const std::string& b) {
        return launch::same_file_path(process::path_from_utf8(a), process::path_from_utf8(b));
    };
    return env;
}

launch::RunRequest RequestArgument::over(const launch::RunRequest& arguments, const RequestEnv& env) const
{
    if (!file)
    {
        return arguments;
    }
    launch::RunRequest request = launch::with_request_file(arguments, *file, overrides);
    if (request.host.tool_directory.empty())
    {
        request.host.tool_directory = resolve_tool_directory(env);
    }
    return request;
}

RequestArgument read_request_argument(const cli::Args& args, const RequestEnv& env)
{
    RequestArgument out;
    if (!args.has("request"))
    {
        return out;
    }
    const std::string name = args.str("request", "");
    if (name.empty())
    {
        throw cli::UsageError("--request needs a request file: --request <file>.json");
    }
    std::string text;
    if (const std::string problem = resolve_request_text(env, name, text); !problem.empty())
    {
        config::Finding finding{config::Severity::Error, "usage", "--request " + name + ": " + problem, 0, "", ""};
        finding.file = name;
        throw RequestFileError{{std::move(finding)}};
    }
    launch::RequestFileRead read = launch::read_request_file(text, name);
    if (!read.file)
    {
        throw RequestFileError{std::move(read.findings)};
    }
    out.file = std::move(read.file);
    out.overrides.time_policy = args.has("time-policy");
    out.overrides.strict = args.has_flag("strict");
    out.overrides.start_paused = args.has_flag("start-paused");
    out.overrides.after_scenario = args.has("after-scenario");
    out.overrides.record_events = args.has_flag("record-events");
    out.overrides.record_can = args.has_flag("record-can");
    out.overrides.allow_scenarios = args.has_flag("allow-scenarios");
    return out;
}

void require_valid(const launch::RunRequest& request, launch::RequestCommand command, const RequestArgument& asked)
{
    if (asked.file)
    {
        return;
    }
    const std::vector<config::Finding> findings = launch::validate_request(request, command);
    if (!findings.empty())
    {
        throw cli::UsageError(findings.front().message);
    }
}

launch::RunRequest whole_request(const launch::RunRequest& arguments, launch::RequestCommand command,
                                 const RequestArgument& asked, const RequestEnv& env)
{
    if (!asked.file)
    {
        return arguments; // judged as the arguments were read (require_valid())
    }
    launch::RunRequest request = asked.over(arguments, env);
    const std::vector<config::Finding> findings = launch::validate_request(request, command);
    if (!findings.empty())
    {
        throw cli::UsageError(findings.front().message);
    }
    return request;
}

void read_speed(const cli::Args& args, launch::RunIntent& intent)
{
    if (args.has("speed"))
    {
        std::optional<double> speed;
        if (!config::parse_speed(args.str("speed", ""), speed))
        {
            throw cli::UsageError("--speed must be a number of simulation seconds per wall-clock second from 0.000001 to "
                                  "1000000 (1: real time, 2: twice as fast) or max (as fast as possible), not '" +
                                  args.str("speed", "") + "'");
        }
        intent.speed.emplace(speed);
    }
}

void read_after_scenario(const cli::Args& args, launch::RunIntent& intent)
{
    if (args.has("after-scenario"))
    {
        const std::string raw = args.str("after-scenario", "");
        const std::optional<config::AfterScenario> after = config::after_scenario_named(raw);
        if (!after)
        {
            throw cli::UsageError("--after-scenario must be stop (end the run when the scenario finishes; the default) "
                                  "or pause (pause at the scenario end time for manual handover), not '" +
                                  raw + "'");
        }
        intent.after_scenario = *after;
    }
}

std::vector<config::ConnectRequest> read_connect_arguments(const cli::Args& args)
{
    std::vector<config::ConnectRequest> out;
    for (const std::string& given : args.all("connect"))
    {
        std::optional<config::ConnectRequest> connect = config::parse_connect(given);
        if (!connect)
        {
            throw cli::UsageError("--connect " + given +
                                  ": write --connect <network>=<target>, the network as the file names it, e.g. --connect "
                                  "\"ETH_EXT=vEthernet (A)\" (none as the target: SIL Kit only)");
        }
        for (const config::ConnectRequest& before : out)
        {
            if (before.network == connect->network)
            {
                throw cli::UsageError("--connect " + connect->network + " is given twice (" + before.target + " and " +
                                      connect->target + "): connect each network once");
            }
        }
        connect->physical_option = true;
        out.push_back(std::move(*connect));
    }
    for (const std::string& given : args.all("connect-virtual"))
    {
        std::optional<config::ConnectRequest> connect = config::parse_connect(given);
        if (!connect)
        {
            throw cli::UsageError("--connect-virtual " + given +
                                  ": write --connect-virtual <network>=<target>, e.g. --connect-virtual ETH_EXT=tap0");
        }
        auto existing = std::find_if(out.begin(), out.end(),
                                     [&](const auto& link) { return link.network == connect->network; });
        if (existing == out.end())
        {
            existing = out.insert(out.end(), config::ConnectRequest{std::move(connect->network),
                                                                     std::string(config::kNoTarget)});
        }
        if (existing->ethernet_fields)
        {
            throw cli::UsageError("--connect-virtual " + existing->network +
                                  " is given twice: select one virtual interface per network");
        }
        existing->ethernet_fields = true;
        existing->virtual_option = true;
        if (connect->target != config::kNoTarget)
        {
            existing->virtual_target = std::move(connect->target);
        }
    }
    return out;
}

void read_control(const cli::Args& args, launch::RunHost& host)
{
    launch::ControlHost& server = host.control.emplace();
    server.listen = args.str("control", "");
    server.credentials = args.str("control-credentials", "");
    server.tls_cert = args.str("control-tls-cert", "");
    server.tls_key = args.str("control-tls-key", "");
    server.audit_log = args.str("control-audit-log", "");
}

launch::RunRequest read_request(const cli::Args& args, launch::RequestCommand command, const RequestArgument& asked,
                                const RequestEnv& env)
{
    const bool isTest = command == launch::RequestCommand::Test;
    const std::string name = isTest ? "test" : command == launch::RequestCommand::Run ? "run" : "check";
    const auto& positionals = args.positionals();
    if (isTest ? positionals.empty() : positionals.size() != 1)
    {
        if (isTest)
        {
            throw cli::UsageError(
                "test needs the configuration file: vehicle_sil_launch test [options] [--] <config> [<scenario-or-dir>...]");
        }
        throw cli::UsageError(positionals.empty()
                                  ? name + " needs the configuration file: vehicle_sil_launch " + name + " <file>"
                                  : name + " takes one file, not " + std::to_string(positionals.size()));
    }
    launch::RunRequest request;
    launch::RunIntent& intent = request.intent;
    launch::RunHost& host = request.host;
    host.describe_timeout = args.millis("describe-timeout-ms", host.describe_timeout);
    if (host.describe_timeout.count() == 0)
    {
        throw cli::UsageError("--describe-timeout-ms must be at least 1");
    }
    if (args.has("stop-at-ms"))
    {
        intent.stop_at_ms = parse_bounded_ms(args, "stop-at-ms", 0, 1);
    }
    if (args.has("record-after-fail-ms"))
    {
        const auto count = args.millis("record-after-fail-ms", std::chrono::milliseconds(0)).count();
        if (count < 1 || count > launch::kMaxRecordAfterFailMs)
        {
            throw cli::UsageError("--record-after-fail-ms must be between 1 and " +
                                  std::to_string(launch::kMaxRecordAfterFailMs));
        }
        intent.record_after_fail_ms = static_cast<std::int64_t>(count);
    }
    host.start_timeout_ms = parse_bounded_ms(args, "participant-start-timeout-ms", host.start_timeout_ms, 1);
    host.stop_timeout_ms = parse_bounded_ms(args, "participant-stop-timeout-ms", host.stop_timeout_ms, 1);
    intent.strict = args.flag("strict");
    intent.record_events = args.flag("record-events");
    intent.record_can = args.flag("record-can");
    if (args.has("can-max-bytes"))
    {
        const std::string raw = args.str("can-max-bytes", "");
        std::uint64_t parsed = 0;
        const char* const begin = raw.data();
        const char* const end = begin + raw.size();
        const auto res = std::from_chars(begin, end, parsed);
        if (raw.empty() || res.ec != std::errc{} || res.ptr != end || parsed < launch::kMinCanMaxBytes ||
            parsed > launch::kMaxCanMaxBytes)
        {
            throw cli::UsageError("--can-max-bytes must be an integer between " +
                                  std::to_string(launch::kMinCanMaxBytes) + " and " +
                                  std::to_string(launch::kMaxCanMaxBytes) + " bytes, not '" + raw + "'");
        }
        intent.can_max_bytes = parsed;
    }
    if (command == launch::RequestCommand::Run)
    {
        host.stdin_commands = args.flag("stdin-commands");
    }
    if (!isTest)
    {
        intent.allow_scenarios = args.flag("allow-scenarios");
    }
    intent.disable = args.all("disable");
    intent.enable = args.all("enable");
    intent.manual = args.all("manual");
    intent.record = args.all("record");
    if (args.has("variant") && !isTest) // test: each of its --variant, in build_test_options()
    {
        intent.variant = args.str("variant", "");
        if (intent.variant->empty())
        {
            throw cli::UsageError("--variant needs the name of a variant of the file");
        }
    }
    for (const std::string& given : args.all("param"))
    {
        // <name>=<value>; the value is the rest, also with a '=' in it, also empty.
        const auto equals = given.find('=');
        config::ParamValue param;
        param.name = given.substr(0, equals);
        param.source = config::ParamSource::CommandLine;
        param.from_cli = true;
        if (equals == std::string::npos || !config::is_param_name(param.name))
        {
            throw cli::UsageError("--param " + given + ": write --param <name>=<value> (the name as the scenario has it in "
                                  "${<name>}: letters, digits and _), e.g. --param idle_rpm=650");
        }
        param.text = given.substr(equals + 1);
        for (const config::ParamValue& before : intent.params)
        {
            if (before.name == param.name)
            {
                throw cli::UsageError("--param " + param.name + " is given twice (" + before.text + " and " + param.text +
                                      "): give each parameter one value");
            }
        }
        intent.params.push_back(std::move(param));
    }
    // Given, not yet checked for a value: its error comes after the ones of --connect and --time-policy.
    if (args.has("scenario"))
    {
        intent.scenario = args.str("scenario", "");
    }
    if (!isTest && args.has("derived"))
    {
        host.derived_manifest = args.str("derived", "");
        if (host.derived_manifest.empty())
        {
            throw cli::UsageError("--derived needs a manifest file: --derived <file>.json");
        }
    }
    if (!isTest && args.has("case")) // test: each of its --case, in build_test_options()
    {
        intent.scenario_case = args.str("case", "");
    }
    require_valid(request, command, asked);
    intent.connect = read_connect_arguments(args);
    host.tool_directory = resolve_tool_directory(env);
    if (args.has("time-policy"))
    {
        const std::optional<config::TimePolicy> policy = config::time_policy_named(args.str("time-policy", ""));
        if (!policy)
        {
            throw cli::UsageError("--time-policy must be realtime (a run that is connected outside the simulation goes at "
                                  "speed 1; the default) or free (its speed and time can be changed), not '" +
                                  args.str("time-policy", "") + "'");
        }
        intent.time_policy = *policy;
    }
    if (intent.scenario)
    {
        if (intent.scenario->empty())
        {
            throw cli::UsageError("--scenario needs a scenario file");
        }
    }
    if (intent.scenario_case && intent.scenario_case->empty())
    {
        throw cli::UsageError("--case needs the name of a case of the scenario");
    }
    // What a check reads instead of the file and the executables (validate_request(): check only).
    host.config_from_stdin = args.flag("text-from-stdin");
    host.descriptions = args.str("descriptions", "");
    host.write_descriptions = args.str("write-descriptions", "");
    host.compare_commands = args.str("compare-commands", "");
    require_valid(request, command, asked);
    for (const std::string option : {"descriptions", "write-descriptions"})
    {
        if (args.has(option) && args.str(option, "").empty())
        {
            throw cli::UsageError("--" + option + " needs a file: --" + option + " <file>.json");
        }
    }
    if (args.has("compare-commands") && host.compare_commands.empty())
    {
        throw cli::UsageError("--compare-commands needs a file: --compare-commands <configuration file>");
    }
    host.config = positionals[0];
    return request;
}

ParsedCheck build_check_request(const cli::Args& args, const RequestEnv& env)
{
    if (args.flag("scenario-only"))
    {
        for (const char* flag : {"file-only", "record-events", "record-can", "allow-scenarios"})
        {
            if (args.has_flag(flag))
            {
                throw cli::UsageError("--" + std::string(flag) +
                                      " cannot be used with --scenario-only: --scenario-only checks a standalone "
                                      "scenario without a simulation configuration");
            }
        }
        for (const char* opt : {"describe-timeout-ms", "stop-at-ms", "participant-start-timeout-ms",
                                "participant-stop-timeout-ms", "speed", "scenario", "derived", "after-scenario",
                                "record-after-fail-ms", "can-max-bytes", "variant", "time-policy", "request",
                                "descriptions", "write-descriptions", "compare-commands"})
        {
            if (args.has(opt))
            {
                throw cli::UsageError("--" + std::string(opt) +
                                      " cannot be used with --scenario-only: --scenario-only checks a standalone "
                                      "scenario without a simulation configuration");
            }
        }
        for (const char* rep : {"disable", "enable", "manual", "record", "connect", "connect-virtual"})
        {
            if (!args.all(rep).empty())
            {
                throw cli::UsageError("--" + std::string(rep) +
                                      " cannot be used with --scenario-only: --scenario-only checks a standalone "
                                      "scenario without a simulation configuration");
            }
        }
        const auto& positionals = args.positionals();
        if (positionals.size() != 1)
        {
            throw cli::UsageError(
                positionals.empty()
                    ? "check --scenario-only needs a scenario file: vehicle_sil_launch check --scenario-only <file>"
                    : "check --scenario-only takes one file, not " + std::to_string(positionals.size()));
        }
        launch::RunRequest request;
        request.host.config = positionals[0];
        request.host.config_from_stdin = args.flag("text-from-stdin");
        request.intent.strict = args.flag("strict");
        if (args.has("case"))
        {
            const std::string case_name = args.str("case", "");
            if (case_name.empty())
            {
                throw cli::UsageError("--case needs the name of a case of the scenario");
            }
            request.intent.scenario_case = case_name;
        }
        for (const std::string& given : args.all("param"))
        {
            const auto equals = given.find('=');
            config::ParamValue param;
            param.name = given.substr(0, equals);
            param.source = config::ParamSource::CommandLine;
            param.from_cli = true;
            if (equals == std::string::npos || !config::is_param_name(param.name))
            {
                throw cli::UsageError("--param " + given +
                                      ": write --param <name>=<value> (the name as the scenario has it in "
                                      "${<name>}: letters, digits and _), e.g. --param idle_rpm=650");
            }
            param.text = given.substr(equals + 1);
            for (const config::ParamValue& before : request.intent.params)
            {
                if (before.name == param.name)
                {
                    throw cli::UsageError("--param " + param.name + " is given twice (" + before.text + " and " +
                                          param.text + "): give each parameter one value");
                }
            }
            request.intent.params.push_back(std::move(param));
        }
        return {std::move(request), /*file_only=*/false, /*scenario_only=*/true, args.flag("json")};
    }
    if (args.flag("file-only") && args.flag("text-from-stdin"))
    {
        throw cli::UsageError("--file-only cannot be used with --text-from-stdin: --file-only reads the configuration file itself");
    }
    const RequestArgument asked = read_request_argument(args, env);
    launch::RunRequest request = read_request(args, launch::RequestCommand::Check, asked, env);
    read_speed(args, request.intent);
    read_after_scenario(args, request.intent);
    require_valid(request, launch::RequestCommand::Check, asked);
    request = whole_request(request, launch::RequestCommand::Check, asked, env);
    return {std::move(request), args.flag("file-only"), /*scenario_only=*/false, args.flag("json")};
}

ParsedConnections build_connections_request(const cli::Args& args, const RequestEnv& env)
{
    const auto& positionals = args.positionals();
    if (positionals.size() != 1)
    {
        throw cli::UsageError(positionals.empty()
                                  ? "connections needs the configuration file: vehicle_sil_launch connections <file>"
                                  : "connections takes one file, not " + std::to_string(positionals.size()));
    }
    launch::ConnectionsOptions options;
    if (args.has("network"))
    {
        options.network = args.str("network", "");
        if (options.network->empty())
        {
            throw cli::UsageError("--network needs the name of a network of the file");
        }
    }
    options.connect = read_connect_arguments(args);
    options.tool_directory = resolve_tool_directory(env);
    options.request = read_request_argument(args, env).file;
    return {positionals[0], std::move(options), args.flag("json")};
}

ParsedRun build_run_request(const cli::Args& args, const RequestEnv& env)
{
    const RequestArgument asked = read_request_argument(args, env);
    launch::RunRequest request = read_request(args, launch::RequestCommand::Run, asked, env);
    launch::RunHost& host = request.host;
    if (args.has("log-dir") && args.str("log-dir", "").empty())
    {
        throw cli::UsageError("--log-dir needs a directory");
    }
    if (args.has("log-dir"))
    {
        host.log_dir = process::path_from_utf8(args.str("log-dir", ""));
    }
    if (args.has("timeline"))
    {
        host.timeline = args.str("timeline", "");
        if (host.timeline.empty())
        {
            throw cli::UsageError("--timeline needs a file to write: --timeline <file>.json");
        }
        require_valid(request, launch::RequestCommand::Run, asked);
    }
    if (args.has("control-metrics"))
    {
        host.control_metrics = args.str("control-metrics", "");
        if (host.control_metrics.empty())
        {
            throw cli::UsageError("--control-metrics needs a file to write: --control-metrics <file>.json");
        }
        require_valid(request, launch::RequestCommand::Run, asked);
    }
    if (args.has("external-registry"))
    {
        const std::string uri = args.str("external-registry", "");
        if (const std::string err = external_registry_uri_error(uri); !err.empty())
        {
            throw cli::UsageError(err);
        }
        host.external_registry_uri = uri;
    }
    if (args.has("timeout-ms"))
    {
        host.timeout = args.millis("timeout-ms", std::chrono::milliseconds(0));
        if (host.timeout->count() == 0)
        {
            throw cli::UsageError("--timeout-ms must be at least 1");
        }
    }
    for (const std::string& given : args.all("allow-derived-plugin"))
    {
        const std::size_t eq = given.find('=');
        const std::string plugin_name = eq == std::string::npos ? std::string{} : given.substr(0, eq);
        const std::string lib_path = eq == std::string::npos ? std::string{} : given.substr(eq + 1);
        if (eq == std::string::npos || !scenario::is_valid_derived_plugin_name(plugin_name) || lib_path.empty())
        {
            throw cli::UsageError("--allow-derived-plugin " + given +
                                  ": write --allow-derived-plugin <name>=<abs-path> (e.g. --allow-derived-plugin "
                                  "efficiency_monitor=/abs/path/to/libefficiency_monitor.so)");
        }
        if (!process::path_from_utf8(lib_path).is_absolute())
        {
            throw cli::UsageError("--allow-derived-plugin " + plugin_name +
                                  ": library path must be absolute, not '" + lib_path + "'");
        }
        for (const launch::AllowedDerivedPlugin& before : host.allowed_derived_plugins)
        {
            if (before.name == plugin_name)
            {
                throw cli::UsageError("--allow-derived-plugin " + plugin_name +
                                      " is given twice: authorize each plugin name once");
            }
        }
        host.allowed_derived_plugins.push_back(launch::AllowedDerivedPlugin{plugin_name, lib_path});
    }

    read_speed(args, request.intent);
    if (read_control_options(args, host, env.control_server_enabled))
    {
        // The run's ID, as serve would give its first run: a client may name it (Ping tells it), and
        // one that names another run is refused; one that names none is taken.
        host.control->run_id = resolve_new_instance(env) + "-1";
        host.control->run_id_required = false;
    }
    host.stdin_commands = args.flag("stdin-commands");
    request.intent.start_paused = args.flag("start-paused");
    read_after_scenario(args, request.intent);
    require_valid(request, launch::RequestCommand::Run, asked);
    // From here on the request is the whole of it: the arguments over the file of --request,
    // judged now that the fields the rules need (--stdin-commands, --control) are read.
    request = whole_request(request, launch::RequestCommand::Run, asked, env);
    if (request.host.timeline.empty())
    {
        std::vector<std::string> record_opts;
        if (!args.all("record").empty())
        {
            record_opts.emplace_back("--record");
        }
        if (args.has("record-after-fail-ms"))
        {
            record_opts.emplace_back("--record-after-fail-ms");
        }
        if (args.flag("record-events"))
        {
            record_opts.emplace_back("--record-events");
        }
        if (args.flag("record-can") && !request.host.control.has_value())
        {
            record_opts.emplace_back("--record-can");
        }
        if (args.has("can-max-bytes") && !request.host.control.has_value())
        {
            record_opts.emplace_back("--can-max-bytes");
        }
        if (!record_opts.empty())
        {
            std::string list;
            for (std::size_t i = 0; i < record_opts.size(); ++i)
            {
                if (i > 0)
                {
                    list += (i + 1 == record_opts.size() ? " and " : ", ");
                }
                list += record_opts[i];
            }
            throw cli::UsageError(
                list +
                (record_opts.size() == 1 ? " writes to a timeline file and requires" : " write to a timeline file and require") +
                " --timeline <file>: pass --timeline <file> or leave " + list + " out");
        }
    }
    if (!request.host.control_metrics.empty() && args.has("request"))
    {
        const std::string request_file = args.str("request", "");
        if (resolve_same_file(env, request.host.control_metrics, request_file))
        {
            throw cli::UsageError("--control-metrics cannot write to the same file as --request (" + request_file +
                                  "): choose a different output path");
        }
    }
    return {std::move(request), args.flag("json")};
}

ParsedServe build_serve_request(const cli::Args& args, const RequestEnv& env)
{
    const bool once = args.flag("once");
    const auto& positionals = args.positionals();
    if (positionals.size() != 1)
    {
        throw cli::UsageError(positionals.empty()
                                  ? "serve needs the configuration file: vehicle_sil_launch serve <file>"
                                  : "serve takes one file, not " + std::to_string(positionals.size()));
    }
    launch::RunRequest base;
    launch::RunHost& host = base.host;
    host.config = positionals[0];
    host.tool_directory = resolve_tool_directory(env);
    host.stdin_commands = true;
    host.describe_timeout = args.millis("describe-timeout-ms", host.describe_timeout);
    if (host.describe_timeout.count() == 0)
    {
        throw cli::UsageError("--describe-timeout-ms must be at least 1");
    }
    host.start_timeout_ms = parse_bounded_ms(args, "participant-start-timeout-ms", host.start_timeout_ms, 1);
    host.stop_timeout_ms = parse_bounded_ms(args, "participant-stop-timeout-ms", host.stop_timeout_ms, 1);
    if (args.has("log-dir"))
    {
        const std::string dir = args.str("log-dir", "");
        if (dir.empty())
        {
            throw cli::UsageError("--log-dir needs a directory");
        }
        host.log_dir = process::path_from_utf8(dir);
    }
    if (args.has("events-stall-ms"))
    {
        const auto stall = static_cast<std::int64_t>(args.millis("events-stall-ms", std::chrono::milliseconds(0)).count());
        if (stall < kMinEventsStallMs || stall > kMaxEventsStallMs)
        {
            throw cli::UsageError("--events-stall-ms must be from " + std::to_string(kMinEventsStallMs) + " to " +
                                  std::to_string(kMaxEventsStallMs));
        }
    }
    if (args.has("timeout-ms"))
    {
        host.timeout = args.millis("timeout-ms", std::chrono::milliseconds(0));
        if (host.timeout->count() == 0)
        {
            throw cli::UsageError("--timeout-ms must be at least 1");
        }
    }
    if (args.has("external-registry"))
    {
        const std::string uri = args.str("external-registry", "");
        if (const std::string err = external_registry_uri_error(uri); !err.empty())
        {
            throw cli::UsageError(err);
        }
        host.external_registry_uri = uri;
    }
    static_cast<void>(read_control_options(args, host, env.control_server_enabled));
    return {std::move(base), once};
}

ParsedTest build_test_options(const cli::Args& args, const RequestEnv& env)
{
    const RequestArgument asked = read_request_argument(args, env);
    if (asked.file)
    {
        if (auto incompatible = launch::validate_test_request_file(*asked.file); !incompatible.empty())
        {
            throw RequestFileError{std::move(incompatible)};
        }
    }
    const launch::RunRequest cli_request = read_request(args, launch::RequestCommand::Test, asked, env);
    launch::RunRequest request = whole_request(cli_request, launch::RequestCommand::Test, asked, env);
    launch::TestOptions options;
    if (args.has("request"))
    {
        options.request_file = args.str("request", "");
    }
    options.cli_strict = args.optional_flag("strict");
    if (args.has("time-policy"))
    {
        options.cli_time_policy = cli_request.intent.time_policy;
    }
    options.variants = args.all("variant");
    for (const std::string& variant : options.variants)
    {
        if (variant.empty())
        {
            throw cli::UsageError("--variant needs the name of a variant of the file");
        }
    }
    if (!options.variants.empty())
    {
        // Explicit CLI --variant overrides any "variant" in --request.
        request.intent.variant.reset();
        auto& fields = request.origin.fields;
        fields.erase(std::remove(fields.begin(), fields.end(), "variant"), fields.end());
    }
    else if (request.intent.variant)
    {
        options.variants.push_back(*request.intent.variant);
        request.intent.variant.reset();
    }
    options.cases = args.all("case");
    for (const std::string& scenarioCase : options.cases)
    {
        if (scenarioCase.empty())
        {
            throw cli::UsageError("--case needs the name of a case of a scenario");
        }
    }
    options.fail_fast = args.flag("fail-fast");
    if (args.has("timeout-ms"))
    {
        request.host.timeout = args.millis("timeout-ms", std::chrono::milliseconds(0));
        if (request.host.timeout->count() == 0)
        {
            throw cli::UsageError("--timeout-ms must be at least 1");
        }
    }
    if (args.has("external-registry"))
    {
        const std::string uri = args.str("external-registry", "");
        if (const std::string err = external_registry_uri_error(uri); !err.empty())
        {
            throw cli::UsageError(err);
        }
        request.host.external_registry_uri = uri;
    }
    const auto& positionals = args.positionals();
    if (positionals.size() > 1)
    {
        options.scenario_targets.assign(positionals.begin() + 1, positionals.end());
    }
    if (!request.intent.speed)
    {
        // As fast as possible, whatever the file says (at speed 1 with the time lock): a default, not
        // a speed the user asked for, which the check would refuse with the time lock.
        request.intent.speed.emplace(std::optional<double>{});
        options.fastest_by_default = true;
    }
    else
    {
        options.fastest_by_default = false;
    }
    options.request = std::move(request);
    return {std::move(options), args.flag("json")};
}

launch::MonitorRequest build_monitor_request(const cli::Args& args)
{
    if (!args.positionals().empty())
    {
        throw cli::UsageError("monitor takes no positional arguments (got '" + args.positionals().front() + "')");
    }
    launch::MonitorRequest request;
    request.registry_uri = args.str("registry", "");
    request.mutable_can_networks() = args.all("network");
    if (args.has("name"))
    {
        request.participant_name = args.str("name", "");
        if (request.participant_name.empty())
        {
            throw cli::UsageError("--name must not be empty");
        }
    }
    request.json = args.flag("json");
    request.stdin_commands = args.flag("stdin-commands");
    if (args.has("timeout-ms"))
    {
        const auto count = args.millis("timeout-ms", std::chrono::milliseconds(0)).count();
        if (count < 1 || count > launch::kMaxMonitorTimeoutMs)
        {
            throw cli::UsageError("--timeout-ms must be between 1 and " + std::to_string(launch::kMaxMonitorTimeoutMs));
        }
        request.timeout_ms = std::chrono::milliseconds(count);
    }
    if (args.has("events-stall-ms"))
    {
        const auto stall = static_cast<std::int64_t>(args.millis("events-stall-ms", std::chrono::milliseconds(0)).count());
        if (stall < kMinEventsStallMs || stall > kMaxEventsStallMs)
        {
            throw cli::UsageError("--events-stall-ms must be from " + std::to_string(kMinEventsStallMs) + " to " +
                                  std::to_string(kMaxEventsStallMs));
        }
    }
    if (const auto err = launch::validate_monitor_request(request))
    {
        throw cli::UsageError(*err);
    }
    return request;
}

launch::InitRequest build_init_request(const cli::Args& args)
{
    const auto& positionals = args.positionals();
    if (positionals.size() > 1)
    {
        throw cli::UsageError("init takes at most one output path (got '" + positionals[1] + "')");
    }
    launch::InitRequest request;
    if (args.has("kind"))
    {
        const std::string kind_text = args.str("kind", "");
        const auto parsed = launch::parse_init_kind(kind_text);
        if (!parsed)
        {
            throw cli::UsageError("unknown --kind '" + kind_text +
                                  "': expected simulation, scenario, template, codec, dashboard, or project");
        }
        request.kind = *parsed;
    }
    request.force = args.flag("force");
    if (!positionals.empty())
    {
        if (positionals.front().empty())
        {
            throw cli::UsageError("output path must not be empty");
        }
        request.path = positionals.front();
    }
    return request;
}

} // namespace vehicle_sil::launch_cli
