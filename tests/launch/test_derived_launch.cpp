// SPDX-License-Identifier: MIT
//
// CLI, request validation, and check_file() zero-load tests for `--derived` and
// `--allow-derived-plugin`. Proves check_file() never loads native shared libraries (sentinel
// DllMain/constructor marker stays absent), request files cannot authorize plugins, and
// unsupported subcommands (check --allow-derived-plugin, serve, test, --scenario-only) reject.
#include "cli_request.hpp"
#include "cli_spec.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/request.hpp"

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <map>
#include <string>
#include <vector>

namespace {

using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::launch_cli;

cli::Args parse_args(Subcommand subcommand, const std::vector<std::string>& rest)
{
    const CommandSpec spec = command_spec(subcommand);
    return cli::Args(rest, spec.value_options, spec.flags, spec.repeatable);
}

RequestEnv fake_env(std::map<std::string, std::string> request_files = {})
{
    RequestEnv env;
    env.control_server_enabled = true;
    env.tool_directory = [] { return std::filesystem::path("/fake/bin"); };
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
    CHECK(false);
    return {};
}

std::string sample_abs_lib_path()
{
#ifdef _WIN32
    return "C:\\plugins\\libeff.dll";
#else
    return "/opt/plugins/libeff.so";
#endif
}

std::string sample_abs_lib_path2()
{
#ifdef _WIN32
    return "C:\\plugins\\libeff2.dll";
#else
    return "/opt/plugins/libeff2.so";
#endif
}

void test_cli_derived_options_and_rejections()
{
    const RequestEnv env = fake_env({
        {"req_with_sc.json", R"({"vehicle_sil_run_request": 1, "scenario": "sc.yaml"})"},
        {"req_bad_key.json", R"({"vehicle_sil_run_request": 1, "derived": "m.json"})"},
        {"req_bad_allow.json", R"({"vehicle_sil_run_request": 1, "allowed_derived_plugins": {"a": "/a.so"}})"},
    });

    // check accepts --derived with --scenario
    {
        const auto args = parse_args(Subcommand::Check, {"sim.yaml", "--scenario", "sc.yaml", "--derived", "m.json"});
        const ParsedCheck parsed = build_check_request(args, env);
        CHECK(parsed.request.host.derived_manifest == "m.json");
        CHECK(parsed.request.host.allowed_derived_plugins.empty());
    }

    // check rejects --allow-derived-plugin as unknown option
    {
        const std::string err = expect_usage_error([&] {
            (void)parse_args(Subcommand::Check,
                             {"sim.yaml", "--scenario", "sc.yaml", "--derived", "m.json", "--allow-derived-plugin",
                              "eff=" + sample_abs_lib_path()});
        });
        CHECK(err.find("allow-derived-plugin") != std::string::npos);
    }

    // check --scenario-only rejects --derived
    {
        const auto args = parse_args(Subcommand::Check, {"--scenario-only", "sc.yaml", "--derived", "m.json"});
        const std::string err = expect_usage_error([&] { (void)build_check_request(args, env); });
        CHECK(err.find("--derived") != std::string::npos);
    }

    // run accepts --derived + repeatable --allow-derived-plugin with --scenario (direct or via --request)
    {
        const auto args = parse_args(
            Subcommand::Run,
            {"sim.yaml", "--scenario", "sc.yaml", "--derived", "m.json", "--allow-derived-plugin",
             "eff=" + sample_abs_lib_path(), "--allow-derived-plugin", "slow=" + sample_abs_lib_path2()});
        const ParsedRun parsed = build_run_request(args, env);
        CHECK(parsed.request.host.derived_manifest == "m.json");
        CHECK(parsed.request.host.allowed_derived_plugins.size() == 2);
        CHECK(parsed.request.host.allowed_derived_plugins[0].name == "eff");
        CHECK(parsed.request.host.allowed_derived_plugins[1].name == "slow");
    }
    {
        const auto args = parse_args(
            Subcommand::Run,
            {"sim.yaml", "--request", "req_with_sc.json", "--derived", "m.json", "--allow-derived-plugin",
             "eff=" + sample_abs_lib_path()});
        const ParsedRun parsed = build_run_request(args, env);
        CHECK(parsed.request.host.derived_manifest == "m.json");
        CHECK(parsed.request.host.allowed_derived_plugins.size() == 1);
    }

    // run rejects --derived without --scenario
    {
        const auto args = parse_args(Subcommand::Run, {"sim.yaml", "--derived", "m.json"});
        const std::string err = expect_usage_error([&] { (void)build_run_request(args, env); });
        CHECK(err.find("--scenario") != std::string::npos);
    }

    // run rejects --allow-derived-plugin without --derived
    {
        const auto args = parse_args(
            Subcommand::Run,
            {"sim.yaml", "--scenario", "sc.yaml", "--allow-derived-plugin", "eff=" + sample_abs_lib_path()});
        const std::string err = expect_usage_error([&] { (void)build_run_request(args, env); });
        CHECK(err.find("--derived") != std::string::npos);
    }

    // run rejects relative library path
    {
        const auto args = parse_args(
            Subcommand::Run,
            {"sim.yaml", "--scenario", "sc.yaml", "--derived", "m.json", "--allow-derived-plugin", "eff=rel/libeff.so"});
        const std::string err = expect_usage_error([&] { (void)build_run_request(args, env); });
        CHECK(err.find("absolute") != std::string::npos);
    }

    // run rejects duplicate --allow-derived-plugin name
    {
        const auto args = parse_args(
            Subcommand::Run,
            {"sim.yaml", "--scenario", "sc.yaml", "--derived", "m.json", "--allow-derived-plugin",
             "eff=" + sample_abs_lib_path(), "--allow-derived-plugin", "eff=" + sample_abs_lib_path2()});
        const std::string err = expect_usage_error([&] { (void)build_run_request(args, env); });
        CHECK(err.find("twice") != std::string::npos);
    }

    // request file cannot declare derived or allowed_derived_plugins
    {
        const RequestFileRead r1 = read_request_file(R"({"vehicle_sil_run_request": 1, "derived": "m.json"})", "r1.json");
        CHECK(!r1.file.has_value());
        const RequestFileRead r2 =
            read_request_file(R"({"vehicle_sil_run_request": 1, "allowed_derived_plugins": {"a": "/a.so"}})", "r2.json");
        CHECK(!r2.file.has_value());
    }

    // serve and test reject --derived and --allow-derived-plugin
    {
        (void)expect_usage_error([&] { (void)parse_args(Subcommand::Serve, {"sim.yaml", "--derived", "m.json"}); });
        (void)expect_usage_error([&] {
            (void)parse_args(Subcommand::Serve, {"sim.yaml", "--allow-derived-plugin", "a=" + sample_abs_lib_path()});
        });
        (void)expect_usage_error([&] { (void)parse_args(Subcommand::Test, {"sim.yaml", "--derived", "m.json"}); });
        (void)expect_usage_error([&] {
            (void)parse_args(Subcommand::Test, {"sim.yaml", "--allow-derived-plugin", "a=" + sample_abs_lib_path()});
        });
    }
}

void test_check_file_zero_load_and_readonly_diagnostics()
{
    static std::atomic<std::uint64_t> seq{0};
    const auto stamp = static_cast<std::uint64_t>(
        std::chrono::steady_clock::now().time_since_epoch().count());
    const std::filesystem::path dir =
        std::filesystem::temp_directory_path() /
        ("vsil_derived_check_" + std::to_string(stamp) + "_" + std::to_string(++seq));
    std::filesystem::create_directories(dir);
    struct Guard
    {
        std::filesystem::path p;
        ~Guard()
        {
            std::error_code ec;
            std::filesystem::remove_all(p, ec);
        }
    } guard{dir};

    const std::filesystem::path sim_path = dir / "simulation.yaml";
    const std::filesystem::path desc_path = dir / "descriptions.json";
    const std::filesystem::path manifest_path = dir / "derived.json";
    const std::filesystem::path sc_ok_path = dir / "ok.yaml";
    const std::filesystem::path sc_write_path = dir / "bad_write.yaml";
    const std::filesystem::path sentinel_marker = dir / "sentinel_loaded.txt";

    const std::filesystem::path dummy_exe = dir / "dummy_ecu";
    {
        std::ofstream f(dummy_exe, std::ios::binary);
        f << "dummy";
    }
#ifndef _WIN32
    std::filesystem::permissions(dummy_exe, std::filesystem::perms::owner_exec, std::filesystem::perm_options::add);
#endif
    const std::optional<ExecutableStamp> exe_stamp = executable_stamp(dummy_exe);
    CHECK(exe_stamp.has_value());
    {
        std::ofstream f(sim_path);
        f << "vehicle_sil_simulation: 3\n"
             "time_step_ms: 1\n"
             "networks: []\n"
             "participants:\n"
             "  - name: PressureEcu\n"
             "    command: [./dummy_ecu]\n";
    }
    {
        std::vector<SavedDescription> saved(1);
        saved[0].name = "PressureEcu";
        saved[0].command = {"./dummy_ecu"};
        saved[0].executable = *exe_stamp;
        saved[0].working_directory = canonical_directory_utf8(dir);
        saved[0].output =
            "{\n"
            "  \"vehicle_sil_ecu\": 1,\n"
            "  \"vehicle_sil\": \"" + std::string(version()) + "\",\n"
            "  \"name\": \"PressureEcu\",\n"
            "  \"step_ns\": 1000000,\n"
            "  \"networks\": [],\n"
            "  \"features\": [\"sample-every-step\"],\n"
            "  \"control\": {\"transport\": \"silkit\", \"wire_version\": 2, \"wire_revision\": 1, \"sample_period_ns\": 1000000},\n"
            "  \"variables\": [\n"
            "    {\"name\": \"probe.cmd\", \"type\": \"real\", \"causality\": \"input\", \"unit\": \"\", \"min\": null, \"max\": null, \"step\": null, \"description\": \"\", \"initial\": 0.0, \"items\": []},\n"
            "    {\"name\": \"probe.echo\", \"type\": \"real\", \"causality\": \"output\", \"unit\": \"\", \"min\": null, \"max\": null, \"step\": null, \"description\": \"\", \"initial\": 0.0, \"items\": []}\n"
            "  ]\n"
            "}";
        CHECK(write_saved_descriptions(desc_path, saved).empty());
    }
    {
        std::ofstream f(manifest_path);
        f << R"({
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "sent_1",
      "plugin": "sentinel_plugin",
      "participant": "Derived",
      "step_ms": 1,
      "trigger": "PressureEcu.probe.echo",
      "inputs": ["PressureEcu.probe.echo"],
      "outputs": ["flag"]
    }
  ]
})";
    }
    {
        std::ofstream f(sc_ok_path);
        f << "vehicle_sil_scenario: 2\n"
             "steps:\n"
             "  - at_ms: 0\n"
             "    wait_until: { Derived.flag: { ge: 1 } }\n"
             "    timeout_ms: 10\n";
    }
    {
        std::ofstream f(sc_write_path);
        f << "vehicle_sil_scenario: 2\n"
             "steps:\n"
             "  - at_ms: 0\n"
             "    set: { Derived.flag: 1 }\n";
    }

    // 1. check_file with --derived + --record Derived.flag passes and NEVER loads any library.
    {
        RunRequest req;
        req.host.config = sim_path.string();
        req.host.descriptions = desc_path.string();
        req.host.derived_manifest = manifest_path.string();
        req.intent.scenario = sc_ok_path.string();
        req.intent.record = {"Derived.flag"};
        const Checked checked = check_file(req);
        if (!checked.passed())
        {
            std::string detail;
            for (const auto& f : checked.findings)
            {
                detail += "[" + f.code + "] " + f.message + "\n";
            }
            throw std::runtime_error("unexpected check_file failure:\n" + detail);
        }
        CHECK(checked.passed());
        CHECK(checked.derived_manifest.has_value());
        CHECK(checked.recorded_variables.size() == 1);
        CHECK(checked.recorded_variables[0].text == "Derived.flag");
        CHECK(!std::filesystem::exists(sentinel_marker));
    }

    // 2. check_file rejects writing to Derived.flag (read-only Real).
    {
        RunRequest req;
        req.host.config = sim_path.string();
        req.host.descriptions = desc_path.string();
        req.host.derived_manifest = manifest_path.string();
        req.intent.scenario = sc_write_path.string();
        const Checked checked = check_file(req);
        CHECK(!checked.passed());
        CHECK(std::any_of(checked.findings.begin(), checked.findings.end(),
                          [](const config::Finding& f) { return f.code == "scenario-not-writable"; }));
    }

    // 3. check_file with --derived + single-layer `any:` passes with zero library loading,
    //    and rejects `any:` inside conditional `set` `if:` and with `samples: as_sent`.
    {
        const auto sc_any_ok = dir / "scenario_derived_any_ok.yaml";
        const auto sc_any_if = dir / "scenario_derived_any_if.yaml";
        const auto sc_any_as_sent = dir / "scenario_derived_any_as_sent.yaml";
        {
            std::ofstream f(sc_any_ok);
            f << "vehicle_sil_scenario: 2\n"
                 "steps:\n"
                 "  - at_ms: 10\n"
                 "    expect:\n"
                 "      any:\n"
                 "        - PressureEcu.probe.echo: { gt: 10 }\n"
                 "        - Derived.flag: { ge: 1 }\n";
        }
        {
            std::ofstream f(sc_any_if);
            f << "vehicle_sil_scenario: 2\n"
                 "steps:\n"
                 "  - at_ms: 10\n"
                 "    if:\n"
                 "      any:\n"
                 "        - Derived.flag: { ge: 1 }\n"
                 "    set: { PressureEcu.probe.cmd: 1 }\n";
        }
        {
            std::ofstream f(sc_any_as_sent);
            f << "vehicle_sil_scenario: 2\n"
                 "samples: as_sent\n"
                 "steps:\n"
                 "  - at_ms: 10\n"
                 "    expect:\n"
                 "      any:\n"
                 "        - Derived.flag: { ge: 1 }\n";
        }

        RunRequest req;
        req.host.config = sim_path.string();
        req.host.descriptions = desc_path.string();
        req.host.derived_manifest = manifest_path.string();
        req.intent.scenario = sc_any_ok.string();
        const Checked ok_checked = check_file(req);
        CHECK(ok_checked.passed());
        CHECK(!std::filesystem::exists(sentinel_marker));

        req.intent.scenario = sc_any_if.string();
        const Checked if_checked = check_file(req);
        CHECK(!if_checked.passed());
        CHECK(std::any_of(if_checked.findings.begin(), if_checked.findings.end(),
                          [](const config::Finding& f) { return f.code == "scenario-any"; }));
        CHECK(!std::filesystem::exists(sentinel_marker));

        req.intent.scenario = sc_any_as_sent.string();
        const Checked as_sent_checked = check_file(req);
        CHECK(!as_sent_checked.passed());
        CHECK(std::any_of(as_sent_checked.findings.begin(), as_sent_checked.findings.end(),
                          [](const config::Finding& f) { return f.code == "scenario-any"; }));
        CHECK(!std::filesystem::exists(sentinel_marker));
    }
}

} // namespace

TEST_CASE(derived_cli_options_and_rejections) { test_cli_derived_options_and_rejections(); }
TEST_CASE(derived_check_file_zero_load_and_readonly) { test_check_file_zero_load_and_readonly_diagnostics(); }
