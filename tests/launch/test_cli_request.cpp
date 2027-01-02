// SPDX-License-Identifier: MIT
//
// In-process unit tests for vehicle_sil_launch CLI/--request -> RunRequest conversion and
// subcommand usage validation (tools/launch/cli_request.*). No child processes and no filesystem
// I/O (request files and tool paths are injected via RequestEnv).

#include "cli_request.hpp"
#include "cli_spec.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/cli/args.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace {

using namespace vehicle_sil;
using namespace vehicle_sil::launch_cli;
using vehicle_sil::config::test::check_text;

cli::Args parse_args(Subcommand subcommand, const std::vector<std::string>& rest)
{
    const CommandSpec spec = command_spec(subcommand);
    return cli::Args(rest, spec.value_options, spec.flags, spec.repeatable);
}

RequestEnv fake_env(bool control_server = true, std::map<std::string, std::string> request_files = {})
{
    RequestEnv env;
    env.control_server_enabled = control_server;
    env.tool_directory = [] { return std::filesystem::path("/fake/launcher/bin"); };
    env.new_instance = [] { return std::string("inst-test"); };
    env.read_request_text = [files = std::move(request_files)](const std::string& name, std::string& text) -> std::string {
        const auto it = files.find(name);
        if (it == files.end())
        {
            return "cannot open file";
        }
        text = it->second;
        return {};
    };
    env.same_file = [](const std::string& a, const std::string& b) { return a == b; };
    return env;
}

template <typename Fn>
std::string expect_usage_error(Fn&& fn)
{
    try
    {
        fn();
    }
    catch (const cli::UsageError& e)
    {
        return e.what();
    }
    throw unit::Failure("expected cli::UsageError, but succeeded");
}

template <typename Fn>
std::vector<config::Finding> expect_request_file_error(Fn&& fn)
{
    try
    {
        fn();
    }
    catch (const RequestFileError& e)
    {
        return e.findings;
    }
    throw unit::Failure("expected RequestFileError, but succeeded");
}

bool contains(std::string_view text, std::string_view needle)
{
    return text.find(needle) != std::string_view::npos;
}

} // namespace

TEST_CASE(cli_request_check_maps_all_fields_and_merges_request_file)
{
    const RequestEnv env = fake_env(
        true, {{"bench.json", R"({
            "vehicle_sil_run_request": 1,
            "variant": "from_file",
            "scenario": "from_file.yaml",
            "params": {"rpm": 600, "keep": "yes"},
            "connect": {"CAN1": "can0", "ETH1": "eth0"},
            "time_policy": "free",
            "strict": true,
            "after_scenario": "pause",
            "record_events": true,
            "record_can": true
        })"}});

    // Pure CLI without --request or --connect still resolves tool_directory (used for CAN fault simulator lookup).
    {
        const cli::Args args = parse_args(
            Subcommand::Check,
            {"--json", "--strict", "--file-only", "--variant", "fast", "--scenario", "s.yaml", "--case", "cold",
             "--param", "rpm=750", "--param", "eq=a=b", "--param", "empty=", "--after-scenario", "pause", "--record",
             "Engine.rpm", "--record-after-fail-ms", "500", "--record-events", "--record-can", "--time-policy", "free",
             "--speed", "2.5", "--disable", "A", "--enable", "B", "--manual", "C", "--descriptions", "desc.json",
             "--write-descriptions", "out.json", "--compare-commands", "other.yaml", "--describe-timeout-ms", "1500",
             "--participant-start-timeout-ms", "4000", "--participant-stop-timeout-ms", "3000", "sim.yaml"});
        const ParsedCheck parsed = build_check_request(args, env);
        CHECK(parsed.json);
        CHECK(parsed.file_only);
        const launch::RunRequest& r = parsed.request;
        check_text(r.host.config, "sim.yaml");
        CHECK(r.host.tool_directory == std::filesystem::path("/fake/launcher/bin"));
        CHECK(r.host.describe_timeout == std::chrono::milliseconds(1500));
        CHECK_EQ(r.host.start_timeout_ms, std::int64_t{4000});
        CHECK_EQ(r.host.stop_timeout_ms, std::int64_t{3000});
        check_text(r.host.descriptions, "desc.json");
        check_text(r.host.write_descriptions, "out.json");
        check_text(r.host.compare_commands, "other.yaml");
        CHECK(r.intent.strict);
        CHECK(r.intent.variant == std::optional<std::string>("fast"));
        CHECK(r.intent.scenario == std::optional<std::string>("s.yaml"));
        CHECK(r.intent.scenario_case == std::optional<std::string>("cold"));
        CHECK_EQ(r.intent.params.size(), std::size_t{3});
        check_text(r.intent.params[0].name, "rpm");
        check_text(r.intent.params[0].text, "750");
        CHECK(r.intent.params[0].from_cli);
        check_text(r.intent.params[1].text, "a=b");
        check_text(r.intent.params[2].text, "");
        CHECK(r.intent.after_scenario == config::AfterScenario::Pause);
        CHECK_EQ(r.intent.record.size(), std::size_t{1});
        CHECK(r.intent.record_after_fail_ms == std::optional<std::int64_t>(500));
        CHECK(r.intent.record_events);
        CHECK(r.intent.record_can);
        CHECK(r.intent.time_policy == config::TimePolicy::Free);
        CHECK(r.intent.speed.has_value() && r.intent.speed->has_value() && **r.intent.speed == 2.5);
        CHECK_EQ(r.intent.disable.size(), std::size_t{1});
        CHECK_EQ(r.intent.enable.size(), std::size_t{1});
        CHECK_EQ(r.intent.manual.size(), std::size_t{1});
    }

    // --stop-at-ms maps cleanly when not paired with --after-scenario pause.
    {
        const cli::Args args = parse_args(Subcommand::Check, {"--stop-at-ms", "2000", "sim.yaml"});
        const ParsedCheck parsed = build_check_request(args, env);
        CHECK(parsed.request.intent.stop_at_ms == std::optional<std::int64_t>(2000));
    }

    // --request merged with explicit CLI overrides (including explicit default values =false / stop / realtime).
    {
        const cli::Args args = parse_args(
            Subcommand::Check,
            {"--request", "bench.json", "--strict=false", "--time-policy", "realtime", "--after-scenario", "stop",
             "--record-events=false", "--record-can=false", "--connect", "CAN1=none", "--param", "rpm=900",
             "--speed", "max", "sim.yaml"});
        const ParsedCheck parsed = build_check_request(args, env);
        const launch::RunRequest& r = parsed.request;
        CHECK(r.intent.variant == std::optional<std::string>("from_file"));
        CHECK(r.intent.scenario == std::optional<std::string>("from_file.yaml"));
        CHECK(!r.intent.strict);
        CHECK(r.intent.time_policy == config::TimePolicy::Realtime);
        CHECK(r.intent.after_scenario == config::AfterScenario::Stop);
        CHECK(!r.intent.record_events);
        CHECK(!r.intent.record_can);
        CHECK(r.intent.speed.has_value() && !r.intent.speed->has_value()); // max
        // connect comes from CLI + request file -> tool_directory is populated.
        CHECK(r.host.tool_directory == std::filesystem::path("/fake/launcher/bin"));
        CHECK_EQ(r.intent.connect.size(), std::size_t{2});
        check_text(r.origin.file, "bench.json");
    }

    // --file-only with --text-from-stdin is refused immediately.
    {
        const cli::Args args = parse_args(Subcommand::Check, {"--file-only", "--text-from-stdin", "sim.yaml"});
        const std::string err = expect_usage_error([&] { static_cast<void>(build_check_request(args, env)); });
        CHECK(contains(err, "--file-only cannot be used with --text-from-stdin"));
    }
}

TEST_CASE(cli_request_ethernet_interfaces_replace_one_networks_complete_selection)
{
    const auto env = fake_env(true, {{"bench.json", R"({"vehicle_sil_run_request": 1,
        "connect": {"ETH": {"physical": "eth3", "virtual": "tap1"}, "CAN": "can0"}})"}});
    const auto parsed = build_run_request(
        parse_args(Subcommand::Run, {"--request", "bench.json", "--connect-virtual", "ETH=tap9", "sim.yaml"}), env);
    const auto& links = parsed.request.intent.connect;
    CHECK_EQ(links.size(), std::size_t{2});
    CHECK(links[0].network == "ETH" && links[0].target == "none" && links[0].virtual_target == "tap9");
    CHECK(links[1].network == "CAN" && links[1].target == "can0");
    const auto dual = build_connections_request(parse_args(Subcommand::Connections,
        {"--connect-virtual=ETH=tap9", "--connect=ETH=eth7", "sim.yaml"}), env);
    CHECK_EQ(dual.options.connect.size(), std::size_t{1});
    CHECK(dual.options.connect[0].target == "eth7" && dual.options.connect[0].virtual_target == "tap9");
    CHECK(contains(expect_usage_error([&] {
        static_cast<void>(build_run_request(parse_args(Subcommand::Run,
            {"--connect-virtual", "ETH=none", "--connect-virtual", "ETH=tap9", "sim.yaml"}), env));
    }), "--connect-virtual ETH is given twice"));

    const auto virtual_none = build_check_request(
        parse_args(Subcommand::Check, {"--connect-virtual", "ETH=none", "sim.yaml"}), env);
    CHECK_EQ(virtual_none.request.intent.connect.size(), std::size_t{1});
    CHECK(virtual_none.request.intent.connect[0].target == "none" &&
          !virtual_none.request.intent.connect[0].virtual_target &&
          virtual_none.request.intent.connect[0].ethernet_fields &&
          !virtual_none.request.intent.connect[0].physical_option &&
          virtual_none.request.intent.connect[0].virtual_option);

    const auto both_none = build_check_request(
        parse_args(Subcommand::Check, {"--connect", "ETH=none", "--connect-virtual", "ETH=none", "sim.yaml"}), env);
    CHECK_EQ(both_none.request.intent.connect.size(), std::size_t{1});
    CHECK(both_none.request.intent.connect[0].target == "none" &&
          !both_none.request.intent.connect[0].virtual_target &&
          both_none.request.intent.connect[0].ethernet_fields &&
          both_none.request.intent.connect[0].physical_option &&
          both_none.request.intent.connect[0].virtual_option);
}

TEST_CASE(cli_request_run_maps_host_options_control_and_diagnostics)
{
    const RequestEnv env_with_control = fake_env(
        true, {{"bench.json", R"({
            "vehicle_sil_run_request": 1,
            "scenario": "from_file.yaml",
            "start_paused": false
        })"},
               {"paused.json", R"({
            "vehicle_sil_run_request": 1,
            "start_paused": true
        })"}});
    const RequestEnv env_no_control = fake_env(false);

    // Full host + control server options.
    {
        const cli::Args args = parse_args(
            Subcommand::Run,
            {"--json", "--log-dir", "logs", "--timeline", "tl.json", "--record", "Engine.rpm", "--control-metrics",
             "metrics.json", "--external-registry", "silkit://127.0.0.1:8500", "--timeout-ms", "12000", "--control",
             "8510", "--control-credentials", "tok.json", "--control-tls-cert", "c.pem", "--control-tls-key", "k.pem",
             "--control-audit-log", "audit.log", "--stdin-commands", "--start-paused", "sim.yaml"});
        const ParsedRun parsed = build_run_request(args, env_with_control);
        CHECK(parsed.json);
        const launch::RunHost& h = parsed.request.host;
        check_text(h.config, "sim.yaml");
        CHECK(h.log_dir == std::filesystem::path("logs"));
        check_text(h.timeline, "tl.json");
        check_text(h.control_metrics, "metrics.json");
        check_text(h.external_registry_uri, "silkit://127.0.0.1:8500");
        CHECK(h.timeout == std::chrono::milliseconds(12000));
        CHECK(h.stdin_commands);
        CHECK(parsed.request.intent.start_paused);
        CHECK(h.control.has_value());
        check_text(h.control->listen, "8510");
        check_text(h.control->credentials, "tok.json");
        check_text(h.control->tls_cert, "c.pem");
        check_text(h.control->tls_key, "k.pem");
        check_text(h.control->audit_log, "audit.log");
        check_text(h.control->run_id, "inst-test-1");
        CHECK(!h.control->run_id_required);
    }

    // --control refused when built without control server; companion options refused without --control.
    {
        const cli::Args args = parse_args(Subcommand::Run, {"--control", "8510", "sim.yaml"});
        const std::string err = expect_usage_error([&] { static_cast<void>(build_run_request(args, env_no_control)); });
        CHECK(contains(err, "-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON"));
    }
    for (const char* opt : {"--control-credentials", "--control-tls-cert", "--control-tls-key", "--control-audit-log"})
    {
        const cli::Args args = parse_args(Subcommand::Run, {opt, "x", "sim.yaml"});
        const std::string err = expect_usage_error([&] { static_cast<void>(build_run_request(args, env_with_control)); });
        CHECK(contains(err, std::string(opt) + " is for --control"));
    }

    // Recording options without --timeline: singular, pair, and 3+ list formatting.
    {
        const cli::Args args1 = parse_args(Subcommand::Run, {"--record-events", "sim.yaml"});
        const std::string err1 = expect_usage_error([&] { static_cast<void>(build_run_request(args1, env_with_control)); });
        check_text(err1, "--record-events writes to a timeline file and requires --timeline <file>: pass "
                         "--timeline <file> or leave --record-events out");

        const cli::Args args2 = parse_args(Subcommand::Run, {"--record", "Engine.rpm", "--record-can", "sim.yaml"});
        const std::string err2 = expect_usage_error([&] { static_cast<void>(build_run_request(args2, env_with_control)); });
        check_text(err2, "--record and --record-can write to a timeline file and require --timeline <file>: "
                         "pass --timeline <file> or leave --record and --record-can out");

        const cli::Args args3 =
            parse_args(Subcommand::Run, {"--record", "Engine.rpm", "--record-events", "--record-can", "sim.yaml"});
        const std::string err3 = expect_usage_error([&] { static_cast<void>(build_run_request(args3, env_with_control)); });
        CHECK(contains(err3, "--record, --record-events and --record-can write to a timeline file and require --timeline <file>"));

        // --record-can with --control (no --timeline) is allowed for live gRPC CAN query.
        const cli::Args canControl =
            parse_args(Subcommand::Run, {"--record-can", "--can-max-bytes", "1048576", "--control", "127.0.0.1:0", "sim.yaml"});
        const ParsedRun parsedCanControl = build_run_request(canControl, env_with_control);
        CHECK(parsedCanControl.request.intent.record_can);
        CHECK(parsedCanControl.request.intent.can_max_bytes == std::optional<std::uint64_t>{1048576});

        // --can-max-bytes without --timeline and without --control is refused even when --request sets record_can.
        const RequestEnv env_req_can =
            fake_env(true, {{"rc.json", R"({"vehicle_sil_run_request": 1, "record_can": true})"}});
        const cli::Args reqCanMaxOnly =
            parse_args(Subcommand::Run, {"--request", "rc.json", "--can-max-bytes", "131072", "sim.yaml"});
        CHECK(contains(expect_usage_error([&] { static_cast<void>(build_run_request(reqCanMaxOnly, env_req_can)); }),
                       "--can-max-bytes writes to a timeline file and requires --timeline <file>"));

        // --can-max-bytes requires --record-can and enforces [65536, 4294967296] range.
        const cli::Args noRecordCan =
            parse_args(Subcommand::Run, {"--can-max-bytes", "1048576", "--timeline", "tl.json", "sim.yaml"});
        CHECK(contains(expect_usage_error([&] { static_cast<void>(build_run_request(noRecordCan, env_with_control)); }),
                       "--can-max-bytes requires --record-can"));
        const cli::Args tooSmall =
            parse_args(Subcommand::Run, {"--record-can", "--can-max-bytes", "1024", "--timeline", "tl.json", "sim.yaml"});
        CHECK(contains(expect_usage_error([&] { static_cast<void>(build_run_request(tooSmall, env_with_control)); }),
                       "--can-max-bytes must be an integer between"));
        const cli::Args nonNumeric =
            parse_args(Subcommand::Run, {"--record-can", "--can-max-bytes", "64MB", "--timeline", "tl.json", "sim.yaml"});
        CHECK(contains(expect_usage_error([&] { static_cast<void>(build_run_request(nonNumeric, env_with_control)); }),
                       "--can-max-bytes must be an integer between"));
    }

    // --control-metrics cannot overwrite --request.
    {
        const cli::Args args =
            parse_args(Subcommand::Run, {"--request", "bench.json", "--control-metrics", "bench.json", "sim.yaml"});
        const std::string err = expect_usage_error([&] { static_cast<void>(build_run_request(args, env_with_control)); });
        CHECK(contains(err, "--control-metrics cannot write to the same file as --request (bench.json)"));
    }

    // Deferred validation with --request: CLI --param passes when scenario is in bench.json,
    // and start_paused from paused.json passes with CLI --stdin-commands but fails without it.
    {
        const cli::Args args = parse_args(Subcommand::Run, {"--request", "bench.json", "--param", "rpm=700", "sim.yaml"});
        const ParsedRun parsed = build_run_request(args, env_with_control);
        CHECK(parsed.request.intent.scenario == std::optional<std::string>("from_file.yaml"));
        CHECK_EQ(parsed.request.intent.params.size(), std::size_t{1});
    }
    {
        const cli::Args ok_args = parse_args(Subcommand::Run, {"--request", "paused.json", "--stdin-commands", "sim.yaml"});
        const ParsedRun parsed = build_run_request(ok_args, env_with_control);
        CHECK(parsed.request.intent.start_paused);

        const cli::Args bad_args = parse_args(Subcommand::Run, {"--request", "paused.json", "sim.yaml"});
        const std::string err =
            expect_usage_error([&] { static_cast<void>(build_run_request(bad_args, env_with_control)); });
        CHECK(contains(err, "start_paused in paused.json"));
    }

    // Without --request, --param without --scenario fails during read_request() BEFORE later run-only errors.
    {
        const cli::Args args = parse_args(Subcommand::Run, {"--param", "rpm=700", "--speed", "bad", "sim.yaml"});
        const std::string err = expect_usage_error([&] { static_cast<void>(build_run_request(args, env_with_control)); });
        CHECK(contains(err, "--param sets a parameter of a scenario"));

        const cli::Args connect_args =
            parse_args(Subcommand::Run, {"--param", "rpm=700", "--connect", "bad", "sim.yaml"});
        const std::string connect_err =
            expect_usage_error([&] { static_cast<void>(build_run_request(connect_args, env_with_control)); });
        CHECK(contains(connect_err, "--param sets a parameter of a scenario"));

        const cli::Args policy_args =
            parse_args(Subcommand::Run, {"--param", "rpm=700", "--time-policy", "bad", "sim.yaml"});
        const std::string policy_err =
            expect_usage_error([&] { static_cast<void>(build_run_request(policy_args, env_with_control)); });
        CHECK(contains(policy_err, "--param sets a parameter of a scenario"));
    }

    // Syntax and range errors.
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(parse_args(Subcommand::Run, {}), env_with_control));
                   }),
                   "run needs the configuration file"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(parse_args(Subcommand::Run, {"a.yaml", "b.yaml"}), env_with_control));
                   }),
                   "run takes one file, not 2"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--describe-timeout-ms", "0", "sim.yaml"}), env_with_control));
                   }),
                   "--describe-timeout-ms must be at least 1"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(parse_args(Subcommand::Run, {"--timeout-ms", "0", "sim.yaml"}),
                                                           env_with_control));
                   }),
                   "--timeout-ms must be at least 1"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--record-after-fail-ms", "0", "sim.yaml"}), env_with_control));
                   }),
                   "--record-after-fail-ms must be between 1 and"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(parse_args(Subcommand::Run, {"--param", "bad-name=1", "sim.yaml"}),
                                                           env_with_control));
                   }),
                   "write --param <name>=<value>"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--param", "x=1", "--param", "x=2", "sim.yaml"}), env_with_control));
                   }),
                   "--param x is given twice"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(parse_args(Subcommand::Run, {"--connect", "CAN1", "sim.yaml"}),
                                                           env_with_control));
                   }),
                   "write --connect <network>=<target>"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--connect", "CAN1=can0", "--connect", "CAN1=can1", "sim.yaml"}),
                           env_with_control));
                   }),
                   "--connect CAN1 is given twice"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(parse_args(Subcommand::Run, {"--speed", "nope", "sim.yaml"}),
                                                           env_with_control));
                   }),
                   "--speed must be a number"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--time-policy", "weird", "sim.yaml"}), env_with_control));
                   }),
                   "--time-policy must be realtime"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--after-scenario", "hold", "sim.yaml"}), env_with_control));
                   }),
                   "--after-scenario must be stop"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--external-registry", "http://bad", "sim.yaml"}), env_with_control));
                   }),
                   "silkit://"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--scenario", "s.yaml", "--start-paused", "sim.yaml"}),
                           env_with_control));
                   }),
                   "--scenario cannot be used with --start-paused"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run, {"--scenario", "s.yaml", "--after-scenario", "pause", "sim.yaml"}),
                           env_with_control));
                   }),
                   "--after-scenario \"pause\" needs --stdin-commands or --control"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_run_request(
                           parse_args(Subcommand::Run,
                                      {"--scenario", "s.yaml", "--after-scenario=pause", "--stop-at-ms=100",
                                       "--stdin-commands", "sim.yaml"}),
                           env_with_control));
                   }),
                   "--after-scenario \"pause\" cannot be used with --stop-at-ms"));
    // Removed option --late-tolerance-ms is rejected on check, run, test, and serve.
    for (const Subcommand sub : {Subcommand::Check, Subcommand::Run, Subcommand::Test, Subcommand::Serve})
    {
        CHECK(contains(expect_usage_error([&] { static_cast<void>(parse_args(sub, {"--late-tolerance-ms", "20", "sim.yaml"})); }),
                       "unknown option --late-tolerance-ms"));
    }
}

TEST_CASE(cli_request_request_file_errors_surface_as_request_file_error)
{
    const RequestEnv env = fake_env(true, {{"broken.json", "{ not json"}});

    // Empty --request value is a CLI UsageError.
    {
        const cli::Args args = parse_args(Subcommand::Check, {"--request=", "sim.yaml"});
        const std::string err = expect_usage_error([&] { static_cast<void>(read_request_argument(args, env)); });
        check_text(err, "--request needs a request file: --request <file>.json");
    }

    // Missing/unreadable file throws RequestFileError naming the file.
    {
        const cli::Args args = parse_args(Subcommand::Check, {"--request", "missing.json", "sim.yaml"});
        const auto findings = expect_request_file_error([&] { static_cast<void>(read_request_argument(args, env)); });
        CHECK_EQ(findings.size(), std::size_t{1});
        check_text(findings[0].code, "usage");
        check_text(findings[0].file, "missing.json");
        check_text(findings[0].message, "--request missing.json: cannot open file");
    }

    // Malformed request JSON throws RequestFileError from launch::read_request_file().
    {
        const cli::Args args = parse_args(Subcommand::Check, {"--request", "broken.json", "sim.yaml"});
        const auto findings = expect_request_file_error([&] { static_cast<void>(read_request_argument(args, env)); });
        CHECK(!findings.empty());
        check_text(findings[0].code, "usage");
    }
}

TEST_CASE(cli_request_serve_options_and_diagnostics)
{
    const RequestEnv env_with_control = fake_env(true);
    const RequestEnv env_no_control = fake_env(false);

    {
        const cli::Args args = parse_args(
            Subcommand::Serve,
            {"--once", "--log-dir", "serve_logs", "--events-stall-ms", "5000", "--timeout-ms", "9000",
             "--describe-timeout-ms", "2000", "--participant-start-timeout-ms", "6000", "--participant-stop-timeout-ms",
             "4000", "--external-registry", "silkit://127.0.0.1:8500", "--control", "0", "--control-audit-log", "a.log",
             "sim.yaml"});
        const ParsedServe parsed = build_serve_request(args, env_with_control);
        CHECK(parsed.once);
        const launch::RunHost& h = parsed.base.host;
        check_text(h.config, "sim.yaml");
        CHECK(h.tool_directory == std::filesystem::path("/fake/launcher/bin"));
        CHECK(h.stdin_commands);
        CHECK(h.log_dir == std::filesystem::path("serve_logs"));
        CHECK(h.timeout == std::chrono::milliseconds(9000));
        CHECK(h.describe_timeout == std::chrono::milliseconds(2000));
        CHECK_EQ(h.start_timeout_ms, std::int64_t{6000});
        CHECK_EQ(h.stop_timeout_ms, std::int64_t{4000});
        check_text(h.external_registry_uri, "silkit://127.0.0.1:8500");
        CHECK(h.control.has_value());
        check_text(h.control->listen, "0");
        check_text(h.control->audit_log, "a.log");
        CHECK(h.control->run_id.empty());
    }

    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_serve_request(parse_args(Subcommand::Serve, {}), env_with_control));
                   }),
                   "serve needs the configuration file"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(
                           build_serve_request(parse_args(Subcommand::Serve, {"a.yaml", "b.yaml"}), env_with_control));
                   }),
                   "serve takes one file, not 2"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_serve_request(
                           parse_args(Subcommand::Serve, {"--events-stall-ms", "999", "sim.yaml"}), env_with_control));
                   }),
                   "--events-stall-ms must be from 1000 to 86400000"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_serve_request(parse_args(Subcommand::Serve, {"--log-dir=", "sim.yaml"}),
                                                             env_with_control));
                   }),
                   "--log-dir needs a directory"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_serve_request(parse_args(Subcommand::Serve, {"--control", "8510", "sim.yaml"}),
                                                             env_no_control));
                   }),
                   "-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON"));
}

TEST_CASE(cli_request_test_options_and_request_overrides)
{
    const RequestEnv env = fake_env(
        true,
        {{"shared.json", R"({
            "vehicle_sil_run_request": 1,
            "variant": "from_file",
            "strict": true,
            "speed": 2,
            "connect": {"CAN1": "can0"}
        })"},
         {"bad_for_test.json", R"({
            "vehicle_sil_run_request": 1,
            "scenario": "one.yaml"
        })"}});

    // Without --request: defaults to fastest_by_default = true and preserves extra scenario targets.
    {
        const cli::Args args = parse_args(
            Subcommand::Test,
            {"--json", "--fail-fast", "--strict=false", "--time-policy", "free", "--variant", "v1", "--variant", "v2",
             "--case", "c1", "--param", "p=1", "--timeout-ms", "5000", "--external-registry", "silkit://127.0.0.1:8500",
             "sim.yaml", "s1.yaml", "scenarios_dir"});
        const ParsedTest parsed = build_test_options(args, env);
        CHECK(parsed.json);
        const launch::TestOptions& o = parsed.options;
        CHECK(o.fail_fast);
        CHECK(o.cli_strict == std::optional<bool>(false));
        CHECK(o.cli_time_policy == std::optional<config::TimePolicy>(config::TimePolicy::Free));
        CHECK_EQ(o.variants.size(), std::size_t{2});
        check_text(o.variants[0], "v1");
        check_text(o.variants[1], "v2");
        CHECK_EQ(o.cases.size(), std::size_t{1});
        check_text(o.cases[0], "c1");
        CHECK_EQ(o.scenario_targets.size(), std::size_t{2});
        check_text(o.scenario_targets[0], "s1.yaml");
        check_text(o.scenario_targets[1], "scenarios_dir");
        CHECK(o.fastest_by_default);
        CHECK(o.request.intent.speed.has_value() && !o.request.intent.speed->has_value());
        CHECK(o.request.host.timeout == std::chrono::milliseconds(5000));
        check_text(o.request.host.external_registry_uri, "silkit://127.0.0.1:8500");
    }

    // With --request: adopts request variant/speed/connect when CLI does not override variant.
    {
        const cli::Args args = parse_args(Subcommand::Test, {"--request", "shared.json", "sim.yaml"});
        const ParsedTest parsed = build_test_options(args, env);
        const launch::TestOptions& o = parsed.options;
        CHECK(o.request_file == std::optional<std::string>("shared.json"));
        CHECK_EQ(o.variants.size(), std::size_t{1});
        check_text(o.variants[0], "from_file");
        CHECK(!o.request.intent.variant.has_value());
        CHECK(!o.fastest_by_default);
        CHECK(o.request.intent.speed.has_value() && o.request.intent.speed->has_value() && **o.request.intent.speed == 2.0);
        CHECK(o.request.host.tool_directory == std::filesystem::path("/fake/launcher/bin"));
    }

    // Explicit CLI --variant overrides request file variant and drops "variant" from origin.fields.
    {
        const cli::Args args =
            parse_args(Subcommand::Test, {"--request", "shared.json", "--variant", "cli_v", "sim.yaml"});
        const ParsedTest parsed = build_test_options(args, env);
        const launch::TestOptions& o = parsed.options;
        CHECK_EQ(o.variants.size(), std::size_t{1});
        check_text(o.variants[0], "cli_v");
        CHECK(!o.request.intent.variant.has_value());
        const auto& fields = o.request.origin.fields;
        CHECK(std::find(fields.begin(), fields.end(), "variant") == fields.end());
    }

    // Batch-incompatible request file fails with RequestFileError.
    {
        const cli::Args args = parse_args(Subcommand::Test, {"--request", "bad_for_test.json", "sim.yaml"});
        const auto findings = expect_request_file_error([&] { static_cast<void>(build_test_options(args, env)); });
        CHECK(!findings.empty());
    }

    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_test_options(parse_args(Subcommand::Test, {}), env));
                   }),
                   "test needs the configuration file"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_test_options(parse_args(Subcommand::Test, {"--variant=", "sim.yaml"}), env));
                   }),
                   "--variant needs the name of a variant"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_test_options(parse_args(Subcommand::Test, {"--case=", "sim.yaml"}), env));
                   }),
                   "--case needs the name of a case"));
}

TEST_CASE(cli_request_connections_options_and_diagnostics)
{
    const RequestEnv env =
        fake_env(true, {{"bench.json", R"({"vehicle_sil_run_request": 1, "connect": {"CAN1": "can0"}})"}});

    {
        const cli::Args args = parse_args(
            Subcommand::Connections,
            {"--json", "--network", "CAN1", "--connect", "CAN1=vcan0", "--request", "bench.json", "sim.yaml"});
        const ParsedConnections parsed = build_connections_request(args, env);
        CHECK(parsed.json);
        check_text(parsed.file, "sim.yaml");
        CHECK(parsed.options.network == std::optional<std::string>("CAN1"));
        CHECK_EQ(parsed.options.connect.size(), std::size_t{1});
        check_text(parsed.options.connect[0].network, "CAN1");
        check_text(parsed.options.connect[0].target, "vcan0");
        CHECK(parsed.options.tool_directory == std::filesystem::path("/fake/launcher/bin"));
        CHECK(parsed.options.request.has_value());
    }

    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_connections_request(parse_args(Subcommand::Connections, {}), env));
                   }),
                   "connections needs the configuration file"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(
                           build_connections_request(parse_args(Subcommand::Connections, {"a.yaml", "b.yaml"}), env));
                   }),
                   "connections takes one file, not 2"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(
                           build_connections_request(parse_args(Subcommand::Connections, {"--network=", "sim.yaml"}), env));
                   }),
                   "--network needs the name of a network"));
}

TEST_CASE(cli_request_monitor_options_and_validation)
{
    // Minimal valid monitor request (default participant name left empty for PID auto-naming).
    {
        const cli::Args args =
            parse_args(Subcommand::Monitor, {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1"});
        const launch::MonitorRequest req = build_monitor_request(args);
        check_text(req.registry_uri, "silkit://127.0.0.1:8500");
        CHECK_EQ(req.networks.size(), std::size_t{1});
        check_text(req.networks[0], "CAN1");
        CHECK(req.participant_name.empty());
        CHECK(!req.json);
        CHECK(!req.stdin_commands);
        CHECK(!req.timeout_ms.has_value());
    }

    // Full options with IPv6 loopback, multiple networks, explicit name, flags, and timeout bounds.
    {
        const cli::Args args = parse_args(
            Subcommand::Monitor,
            {"--registry", "silkit://[::1]:8500", "--network", "CAN_A", "--network", "CAN_B", "--name", "ExtMon",
             "--json", "--stdin-commands", "--timeout-ms", "86400000"});
        const launch::MonitorRequest req = build_monitor_request(args);
        check_text(req.registry_uri, "silkit://[::1]:8500");
        CHECK_EQ(req.networks.size(), std::size_t{2});
        check_text(req.networks[0], "CAN_A");
        check_text(req.networks[1], "CAN_B");
        check_text(req.participant_name, "ExtMon");
        CHECK(req.json);
        CHECK(req.stdin_commands);
        CHECK(req.timeout_ms == std::optional<std::chrono::milliseconds>(86'400'000));
    }
    {
        const cli::Args args = parse_args(
            Subcommand::Monitor,
            {"--registry", "silkit://localhost:8500", "--network", "CAN1", "--timeout-ms", "1"});
        const launch::MonitorRequest req = build_monitor_request(args);
        CHECK(req.timeout_ms == std::optional<std::chrono::milliseconds>(1));
    }

    // 32 unique networks accepted; 33 rejected.
    {
        std::vector<std::string> raw{"--registry", "silkit://127.0.0.1:8500"};
        for (int i = 1; i <= 32; ++i)
        {
            raw.push_back("--network");
            raw.push_back("CAN_" + std::to_string(i));
        }
        const launch::MonitorRequest req32 = build_monitor_request(parse_args(Subcommand::Monitor, raw));
        CHECK_EQ(req32.networks.size(), std::size_t{32});

        raw.push_back("--network");
        raw.push_back("CAN_33");
        CHECK(contains(expect_usage_error([&] {
                           static_cast<void>(build_monitor_request(parse_args(Subcommand::Monitor, raw)));
                       }),
                       "at most 32"));
    }

    // Usage rejections: registry URI, missing/empty/duplicate/control-char networks, explicit name, timeout, positionals.
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(parse_args(Subcommand::Monitor, {"--network", "CAN1"})));
                   }),
                   "monitor requires --registry"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor, {"--registry", "silkit://8.8.8.8:8500", "--network", "CAN1"})));
                   }),
                   "loopback address"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor, {"--registry", "silkit://0.0.0.0:8500", "--network", "CAN1"})));
                   }),
                   "loopback address"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor, {"--registry", "silkit://127.0.0.1:0", "--network", "CAN1"})));
                   }),
                   "--registry must be silkit://<loopback-host>:<port>"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor, {"--registry", "silkit://127.0.0.1:8500/sim", "--network", "CAN1"})));
                   }),
                   "--registry must be silkit://<loopback-host>:<port>"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor, {"--registry", "silkit://127.0.0.1:8500"})));
                   }),
                   "at least one --network"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor, {"--registry", "silkit://127.0.0.1:8500", "--network="})));
                   }),
                   "--network must not be empty"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1", "--network", "CAN1"})));
                   }),
                   "--network CAN1 is given twice"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", std::string("CAN\n1")})));
                   }),
                   "control characters"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", std::string("CAN\0X", 5)})));
                   }),
                   "control characters"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1", "--name="})));
                   }),
                   "--name must not be empty"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1", "--name", "bad\tname"})));
                   }),
                   "--name must not contain control characters"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1", "--timeout-ms", "0"})));
                   }),
                   "--timeout-ms must be between 1 and 86400000"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1", "--timeout-ms", "86400001"})));
                   }),
                   "--timeout-ms must be between 1 and 86400000"));
    {
        const auto stall_ok = build_monitor_request(parse_args(
            Subcommand::Monitor,
            {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1", "--json", "--events-stall-ms", "2500"}));
        CHECK(stall_ok.json);
    }
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1",
                                       "--events-stall-ms", "999"})));
                   }),
                   "--events-stall-ms must be from 1000 to 86400000"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1",
                                       "--events-stall-ms", "86400001"})));
                   }),
                   "--events-stall-ms must be from 1000 to 86400000"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_monitor_request(
                           parse_args(Subcommand::Monitor,
                                      {"--registry", "silkit://127.0.0.1:8500", "--network", "CAN1", "sim.yaml"})));
                   }),
                   "no positional arguments"));
}

TEST_CASE(cli_request_init_options_and_validation)
{
    {
        const launch::InitRequest req = build_init_request(parse_args(Subcommand::Init, {}));
        CHECK(req.kind == launch::InitKind::Simulation);
        CHECK(req.path.empty());
        CHECK(!req.force);
    }
    {
        const launch::InitRequest req =
            build_init_request(parse_args(Subcommand::Init, {"--kind", "codec", "--force", "defs/can.yaml"}));
        CHECK(req.kind == launch::InitKind::Codec);
        CHECK(req.path == "defs/can.yaml");
        CHECK(req.force);
    }
    {
        const launch::InitRequest req =
            build_init_request(parse_args(Subcommand::Init, {"--kind", "project", "--", "-weird.yaml"}));
        CHECK(req.kind == launch::InitKind::Project);
        CHECK(req.path == "-weird.yaml");
    }
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_init_request(parse_args(Subcommand::Init, {"--kind", "bogus"})));
                   }),
                   "unknown --kind"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_init_request(parse_args(Subcommand::Init, {"a.yaml", "b.yaml"})));
                   }),
                   "at most one output path"));
}

TEST_CASE(cli_request_check_scenario_only_options_and_rejections)
{
    const std::string_view check_help = help_text(Subcommand::Check, false);
    CHECK(contains(check_help, "(requires --scenario or --scenario-only)"));
    CHECK(contains(check_help, "(requires --scenario or --scenario-only; repeatable)"));

    {
        const ParsedCheck parsed = build_check_request(parse_args(
            Subcommand::Check,
            {"--scenario-only", "--text-from-stdin", "--json", "--strict", "--case", "cold",
             "--param", "rpm=800", "--param", "mode=DRIVE", "--", "scenarios/sub/new.yaml"}));
        CHECK(parsed.scenario_only);
        CHECK(!parsed.file_only);
        CHECK(parsed.json);
        CHECK(parsed.request.host.config == "scenarios/sub/new.yaml");
        CHECK(parsed.request.host.config_from_stdin);
        CHECK(parsed.request.intent.strict);
        CHECK(parsed.request.intent.scenario_case == std::optional<std::string>{"cold"});
        CHECK_EQ(parsed.request.intent.params.size(), std::size_t{2});
    }

    // Missing or extra positional files.
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(
                           build_check_request(parse_args(Subcommand::Check, {"--scenario-only"})));
                   }),
                   "needs a scenario file"));
    CHECK(contains(expect_usage_error([&] {
                       static_cast<void>(build_check_request(
                           parse_args(Subcommand::Check, {"--scenario-only", "a.yaml", "b.yaml"})));
                   }),
                   "takes one file"));

    // All simulation-only flags/options must be rejected with UsageError.
    const std::vector<std::vector<std::string>> forbidden = {
        {"--scenario-only", "--file-only", "s.yaml"},
        {"--scenario-only", "--scenario", "other.yaml", "s.yaml"},
        {"--scenario-only", "--request", "req.json", "s.yaml"},
        {"--scenario-only", "--variant", "hil", "s.yaml"},
        {"--scenario-only", "--disable", "Engine", "s.yaml"},
        {"--scenario-only", "--enable", "Engine", "s.yaml"},
        {"--scenario-only", "--manual", "Engine", "s.yaml"},
        {"--scenario-only", "--connect", "CAN1=vcan0", "s.yaml"},
        {"--scenario-only", "--connect-virtual", "ETH1=vsil0", "s.yaml"},
        {"--scenario-only", "--time-policy", "free", "s.yaml"},
        {"--scenario-only", "--speed", "2", "s.yaml"},
        {"--scenario-only", "--stop-at-ms", "100", "s.yaml"},
        {"--scenario-only", "--after-scenario", "pause", "s.yaml"},
        {"--scenario-only", "--record", "A.x", "s.yaml"},
        {"--scenario-only", "--record-after-fail-ms", "50", "s.yaml"},
        {"--scenario-only", "--record-events", "s.yaml"},
        {"--scenario-only", "--record-can", "s.yaml"},
        {"--scenario-only", "--can-max-bytes", "65536", "s.yaml"},
        {"--scenario-only", "--allow-scenarios", "s.yaml"},
        {"--scenario-only", "--descriptions", "d.json", "s.yaml"},
        {"--scenario-only", "--write-descriptions", "d.json", "s.yaml"},
        {"--scenario-only", "--compare-commands", "other.yaml", "s.yaml"},
        {"--scenario-only", "--describe-timeout-ms", "5000", "s.yaml"},
        {"--scenario-only", "--participant-start-timeout-ms", "5000", "s.yaml"},
        {"--scenario-only", "--participant-stop-timeout-ms", "5000", "s.yaml"},
    };
    for (const auto& argv : forbidden)
    {
        CHECK(contains(expect_usage_error([&] {
                           static_cast<void>(build_check_request(parse_args(Subcommand::Check, argv)));
                       }),
                       "cannot be used with --scenario-only"));
    }
}
