// SPDX-License-Identifier: MIT
//
// In-process unit tests for vehicle_sil_launch pure CLI schema, help text, pre-parse option
// scanning, version argument parsing, and usage diagnostic formatting (tools/launch/cli_spec.*).
// No child processes.

#include "cli_spec.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/launch/events.hpp"

#include <chrono>
#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

namespace {

using namespace vehicle_sil;
using namespace vehicle_sil::launch_cli;
using vehicle_sil::config::test::check_text;

bool contains(std::string_view text, std::string_view needle)
{
    return text.find(needle) != std::string_view::npos;
}

} // namespace

TEST_CASE(cli_spec_parses_subcommands_kinds_and_hints)
{
    CHECK(parse_subcommand("check") == Subcommand::Check);
    CHECK(parse_subcommand("run") == Subcommand::Run);
    CHECK(parse_subcommand("serve") == Subcommand::Serve);
    CHECK(parse_subcommand("test") == Subcommand::Test);
    CHECK(parse_subcommand("connections") == Subcommand::Connections);
    CHECK(parse_subcommand("monitor") == Subcommand::Monitor);
    CHECK(parse_subcommand("version") == Subcommand::Version);
    CHECK(!parse_subcommand("").has_value());
    CHECK(!parse_subcommand("CHECK").has_value());
    CHECK(!parse_subcommand("--help").has_value());
    CHECK(!parse_subcommand("unknown").has_value());

    CHECK(command_kind(Subcommand::None) == launch::CommandKind::Check);
    CHECK(command_kind(Subcommand::Check) == launch::CommandKind::Check);
    CHECK(command_kind(Subcommand::Version) == launch::CommandKind::Check);
    CHECK(command_kind(Subcommand::Run) == launch::CommandKind::Run);
    CHECK(command_kind(Subcommand::Serve) == launch::CommandKind::Run);
    CHECK(command_kind(Subcommand::Test) == launch::CommandKind::Test);
    CHECK(command_kind(Subcommand::Connections) == launch::CommandKind::Connections);
    CHECK(command_kind(Subcommand::Monitor) == launch::CommandKind::Monitor);

    CHECK(contains(usage_hint(Subcommand::None), "vehicle_sil_launch <command>"));
    CHECK(contains(usage_hint(Subcommand::Check), "vehicle_sil_launch check"));
    CHECK(contains(usage_hint(Subcommand::Run), "vehicle_sil_launch run"));
    CHECK(contains(usage_hint(Subcommand::Serve), "vehicle_sil_launch serve"));
    CHECK(contains(usage_hint(Subcommand::Test), "vehicle_sil_launch test"));
    CHECK(contains(usage_hint(Subcommand::Connections), "vehicle_sil_launch connections"));
    CHECK(contains(usage_hint(Subcommand::Monitor), "vehicle_sil_launch monitor"));
    CHECK(contains(usage_hint(Subcommand::Version), "vehicle_sil_launch version"));
}

TEST_CASE(cli_spec_help_text_and_features_reflect_control_server_flag)
{
    constexpr std::string_view kControlNote = "(only in builds with VEHICLE_SIL_BUILD_CONTROL_SERVER=ON)";

    CHECK(!contains(help_text(Subcommand::Run, true), kControlNote));
    CHECK(contains(help_text(Subcommand::Run, false), kControlNote));
    CHECK(contains(help_text(Subcommand::Run, true), "--control <address>"));
    CHECK(contains(help_text(Subcommand::Run, false), "--control <address>"));

    CHECK(!contains(help_text(Subcommand::Serve, true), kControlNote));
    CHECK(contains(help_text(Subcommand::Serve, false), kControlNote));
    CHECK(contains(help_text(Subcommand::Serve, true), "--control <address>"));
    CHECK(contains(help_text(Subcommand::Serve, false), "--control <address>"));

    // Non-control subcommands have identical help regardless of control server build flag.
    for (const Subcommand sub :
         {Subcommand::None, Subcommand::Check, Subcommand::Test, Subcommand::Connections, Subcommand::Monitor,
          Subcommand::Version})
    {
        check_text(help_text(sub, true), help_text(sub, false), "help_text");
    }
    CHECK(contains(help_text(Subcommand::Monitor, true), "--registry <uri>"));
    CHECK(contains(help_text(Subcommand::Monitor, true), "--network <name>"));
    CHECK(contains(help_text(Subcommand::Monitor, true), "--stdin-commands"));

    CHECK(build_features(false).empty());
    const auto features = build_features(true);
    CHECK_EQ(features.size(), std::size_t{3});
    CHECK(features[0] == launch::kControlServerFeature);
    CHECK(features[1] == launch::kScenarioControlFeature);
    CHECK(features[2] == launch::kScenarioTimeFeature);
}

TEST_CASE(cli_spec_scan_command_args_tracks_flags_values_and_positionals)
{
    const CommandSpec run_spec = command_spec(Subcommand::Run);
    {
        const CommandScan scan = scan_command_args(run_spec, {"--scenario", "scen.yaml", "--json", "sim.yaml"});
        CHECK(!scan.help);
        CHECK(scan.json);
        check_text(scan.file, "sim.yaml");
    }
    // Value option with missing value followed by another --option must not swallow the next option.
    {
        const CommandScan scan = scan_command_args(run_spec, {"--scenario", "--json", "sim.yaml"});
        CHECK(scan.json);
        check_text(scan.file, "sim.yaml");
    }
    // Inline --option=value leaves the next argument as a positional.
    {
        const CommandScan scan = scan_command_args(run_spec, {"--scenario=scen.yaml", "--json=true", "sim.yaml"});
        CHECK(scan.json);
        check_text(scan.file, "sim.yaml");
    }
    // Last valid --json=true|false wins; invalid --json=<other> preserves previous state.
    {
        const CommandScan scan1 = scan_command_args(run_spec, {"--json", "--json=false", "sim.yaml"});
        CHECK(!scan1.json);
        const CommandScan scan2 = scan_command_args(run_spec, {"--json=false", "--json=true", "--json=maybe", "sim.yaml"});
        CHECK(scan2.json);
    }
    // Repeatable value options consume their values without colliding with the target file.
    {
        const CommandScan scan =
            scan_command_args(run_spec, {"--param", "rpm=650", "--connect", "CAN1=can0", "sim.yaml"});
        check_text(scan.file, "sim.yaml");
    }
    // -- ends option scanning so --help, -h, and --json after -- become positional file names.
    {
        const CommandScan scan = scan_command_args(run_spec, {"--", "--help"});
        CHECK(!scan.help);
        CHECK(!scan.json);
        check_text(scan.file, "--help");
    }
    {
        const CommandScan scan = scan_command_args(run_spec, {"-h", "--json"});
        CHECK(scan.help);
        CHECK(scan.json);
        CHECK(scan.file.empty());
    }
    // Multiple positionals: empty file unless allow_extra_positionals is true (test subcommand).
    {
        const CommandScan scan_single = scan_command_args(run_spec, {"a.yaml", "b.yaml"}, false);
        CHECK(scan_single.file.empty());

        const CommandSpec test_spec = command_spec(Subcommand::Test);
        const CommandScan scan_multi =
            scan_command_args(test_spec, {"--variant", "v1", "sim.yaml", "s1.yaml", "s2.yaml"}, true);
        check_text(scan_multi.file, "sim.yaml");
    }
    // serve has no --json flag, so --json does not flip scan.json.
    {
        const CommandSpec serve_spec = command_spec(Subcommand::Serve);
        const CommandScan scan = scan_command_args(serve_spec, {"--json", "sim.yaml"});
        CHECK(!scan.json);
        check_text(scan.file, "sim.yaml");
    }
}

TEST_CASE(cli_spec_events_stall_timeout_and_version_args)
{
    const auto default_timeout = launch::EventStreamOptions{}.stall_timeout;
    CHECK(events_stall_timeout({"serve", "sim.yaml"}) == default_timeout);
    CHECK(events_stall_timeout({"serve", "--events-stall-ms", "5000", "sim.yaml"}) == std::chrono::milliseconds(5000));
    CHECK(events_stall_timeout({"serve", "--events-stall-ms=1000", "sim.yaml"}) ==
          std::chrono::milliseconds(kMinEventsStallMs));
    CHECK(events_stall_timeout({"serve", "--events-stall-ms=86400000", "sim.yaml"}) ==
          std::chrono::milliseconds(kMaxEventsStallMs));
    // Out-of-range, malformed, or post-'--' values keep the default timeout.
    CHECK(events_stall_timeout({"serve", "--events-stall-ms", "999", "sim.yaml"}) == default_timeout);
    CHECK(events_stall_timeout({"serve", "--events-stall-ms=86400001", "sim.yaml"}) == default_timeout);
    CHECK(events_stall_timeout({"serve", "--events-stall-ms=abc", "sim.yaml"}) == default_timeout);
    CHECK(events_stall_timeout({"serve", "--events-stall-ms=", "sim.yaml"}) == default_timeout);
    CHECK(events_stall_timeout({"serve", "--", "--events-stall-ms", "5000"}) == default_timeout);

    CHECK(!scan_version_help({}));
    CHECK(!scan_version_help({"--json"}));
    CHECK(scan_version_help({"--help"}));
    CHECK(scan_version_help({"-h"}));
    CHECK(!scan_version_help({"--version"}));
    CHECK(!scan_version_help({"--", "--help"}));

    {
        const VersionArgs v = parse_version_args({});
        CHECK(v.error.empty());
        CHECK(!v.json);
    }
    {
        const VersionArgs v = parse_version_args({"--json"});
        CHECK(v.error.empty());
        CHECK(v.json);
    }
    {
        const VersionArgs v = parse_version_args({"--json=true"});
        CHECK(v.error.empty());
        CHECK(v.json);
    }
    {
        const VersionArgs v = parse_version_args({"--json=false"});
        CHECK(v.error.empty());
        CHECK(!v.json);
    }
    {
        const VersionArgs v = parse_version_args({"--json", "--json=false"});
        check_text(v.error, "--json is given twice");
    }
    {
        const VersionArgs v = parse_version_args({"--json=yes"});
        check_text(v.error, "invalid value for --json: yes (expected true or false)");
    }
    {
        const VersionArgs v = parse_version_args({"--strict"});
        check_text(v.error, "version takes only --json, not --strict");
    }
}

TEST_CASE(cli_spec_format_usage_stderr_lines_formats_usage_and_structured_findings)
{
    const auto make_finding = [](config::Severity sev, std::string code, std::string message, std::size_t line = 0,
                                 std::string file = {}, std::string detail = {}) {
        config::Finding f;
        f.severity = sev;
        f.code = std::move(code);
        f.message = std::move(message);
        f.line = line;
        f.file = std::move(file);
        f.detail = std::move(detail);
        return f;
    };

    std::vector<config::Finding> findings;
    findings.push_back(make_finding(config::Severity::Error, "usage", "bad option", 0, "", "first detail\nsecond detail"));
    findings.push_back(make_finding(config::Severity::Error, "req-bad", "wrong key", 7, "bench.json"));
    findings.push_back(make_finding(config::Severity::Warning, "warn-code", "fallback file"));
    findings.push_back(make_finding(config::Severity::Note, "", "line only note", 12, "", "extra"));

    const std::vector<std::string> lines = format_usage_stderr_lines(findings, Subcommand::Check, "sim.yaml");
    CHECK_EQ(lines.size(), std::size_t{8});
    check_text(lines[0], "error: bad option");
    check_text(lines[1], "    first detail");
    check_text(lines[2], "    second detail");
    check_text(lines[3], "error: bench.json:7: wrong key [req-bad]");
    check_text(lines[4], "warning: sim.yaml: fallback file [warn-code]");
    check_text(lines[5], "note: sim.yaml:12: line only note");
    check_text(lines[6], "    extra");
    check_text(lines[7], std::string(usage_hint(Subcommand::Check)));

    // Without fallback file, line > 0 renders as "line <n>: ".
    const std::vector<std::string> no_file =
        format_usage_stderr_lines({make_finding(config::Severity::Error, "bad", "oops", 3)}, Subcommand::Run);
    CHECK_EQ(no_file.size(), std::size_t{2});
    check_text(no_file[0], "error: line 3: oops [bad]");
    check_text(no_file[1], std::string(usage_hint(Subcommand::Run)));
}

TEST_CASE(cli_spec_rejects_run_only_options_on_test_with_clear_guidance)
{
    // Help text includes a concise note directing run-only options to 'run'.
    CHECK(contains(help_text(Subcommand::Test, true), "Timeline recording (--timeline, --record*)"));
    CHECK(contains(help_text(Subcommand::Test, true), "are for 'run', not 'test'"));

    // All run-only options return a clear reason and point to vehicle_sil_launch run.
    for (const std::string_view opt :
         {"timeline", "record", "record-events", "record-can", "can-max-bytes", "record-after-fail-ms", "scenario", "manual",
          "start-paused", "after-scenario", "stdin-commands", "log-dir", "control", "control-credentials",
          "control-tls-cert", "control-tls-key", "control-audit-log", "control-metrics", "speed", "connect"})
    {
        const auto err = test_run_only_option_error(opt);
        CHECK(err.has_value());
        CHECK(contains(*err, "test does not accept --" + std::string(opt)));
        CHECK(contains(*err, "vehicle_sil_launch run"));
    }

    // Valid test options and unknown/removed options return nullopt.
    for (const std::string_view opt : {"variant", "case", "param", "strict", "fail-fast", "json", "scenarios", "bogus"})
    {
        CHECK(!test_run_only_option_error(opt).has_value());
    }

    // Scanning respects valid test option values, inline =values, '--', and left-to-right precedence.
    {
        const auto err = find_test_run_only_option_error({"sim.yaml", "--timeline", "out.json"});
        CHECK(err.has_value());
        CHECK(contains(*err, "test does not accept --timeline: test does not write --timeline files"));
    }
    {
        const auto err = find_test_run_only_option_error({"--variant", "small", "--record=Engine.rpm", "sim.yaml"});
        CHECK(err.has_value());
        CHECK(contains(*err, "test does not accept --record: test does not write --timeline files"));
    }
    // After '--', '--timeline' is a positional path, not an option.
    CHECK(!find_test_run_only_option_error({"sim.yaml", "--", "--timeline"}).has_value());
    // Unknown option before a run-only option defers to cli::Args ("unknown option --bogus").
    CHECK(!find_test_run_only_option_error({"sim.yaml", "--bogus", "--timeline", "out.json"}).has_value());
    // Malformed valid test option before a run-only option defers to cli::Args in left-to-right order.
    CHECK(!find_test_run_only_option_error({"--variant", "--timeline", "out.json", "sim.yaml"}).has_value());
    CHECK(!find_test_run_only_option_error({"--json=bad", "--timeline", "out.json", "sim.yaml"}).has_value());
    CHECK(!find_test_run_only_option_error({"--strict", "--strict", "--timeline", "out.json", "sim.yaml"}).has_value());
    // Value of a valid test option is not misread as a flag.
    CHECK(!find_test_run_only_option_error({"--param", "x=1", "sim.yaml"}).has_value());
}
