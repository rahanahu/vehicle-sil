// SPDX-License-Identifier: MIT
//
// End-to-end real-Runner integration tests for native derived variable plugins (`--derived` +
// `--allow-derived-plugin`): nominal multi-period evaluation + timeline recording independence,
// reverse-period slow-trigger no-reconsumption across non-trigger dependency stop/restart,
// unpermitted setup rejection (0 child processes), and runtime plugin error fail-closed.
#include "vehicle_sil/json/json_reader.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

using namespace vehicle_sil;
using namespace vehicle_sil::launch;

namespace {

int g_failures = 0;

void check_impl(bool ok, const char* expr, int line)
{
    if (!ok)
    {
        std::cerr << "FAIL line " << line << ": " << expr << "\n";
        ++g_failures;
    }
}

#define CHECK(expr) check_impl(static_cast<bool>(expr), #expr, __LINE__)

std::string to_utf8(const std::filesystem::path& p)
{
    const std::u8string u8 = p.u8string();
    return std::string(reinterpret_cast<const char*>(u8.data()), u8.size());
}

std::string read_text(const std::filesystem::path& p)
{
    std::ifstream in(p, std::ios::binary);
    std::ostringstream ss;
    ss << in.rdbuf();
    return ss.str();
}

void write_text(const std::filesystem::path& p, const std::string& text)
{
    std::ofstream out(p, std::ios::binary);
    out << text;
}

std::string yaml_quote(std::string_view s)
{
    std::string out = "'";
    for (const char c : s)
    {
        if (c == '\'')
        {
            out += "''";
        }
        else
        {
            out += c;
        }
    }
    out += "'";
    return out;
}

void dump_report_if_failed(const char* label, const RunReport& report, int expected_code)
{
    if (report.exit_code() != expected_code)
    {
        std::cerr << "[" << label << "] exit_code=" << report.exit_code() << " expected=" << expected_code << "\n";
        for (const auto& f : report.check.findings)
        {
            std::cerr << "  check[" << f.code << "]: " << f.message << "\n";
        }
        for (const auto& f : report.findings)
        {
            std::cerr << "  run[" << f.code << "]: " << f.message << "\n";
        }
    }
}

void run_nominal_and_recording_independence(const std::filesystem::path& base_dir,
                                            const std::string& ecu_exe,
                                            const std::string& eff_plugin)
{
    const std::filesystem::path dir = base_dir / "nominal";
    std::filesystem::create_directories(dir);
    const std::filesystem::path sim = dir / "sim_nominal.yaml";
    const std::filesystem::path manifest = dir / "derived_nominal.json";
    const std::filesystem::path scenario = dir / "sc_nominal.yaml";
    const std::filesystem::path timeline = dir / "tl_nominal.json";

    write_text(dir / "PressureEcu.behaviour", "step-ms 5\nstep-variables\n");
    write_text(dir / "CurrentEcu.behaviour", "step-ms 10\nstep-variables\n");
    write_text(sim,
               "vehicle_sil_simulation: 3\n"
               "time_step_ms: 5\n"
               "networks: []\n"
               "participants:\n"
               "  - name: PressureEcu\n"
               "    command: [" + yaml_quote(ecu_exe) + "]\n"
               "  - name: CurrentEcu\n"
               "    command: [" + yaml_quote(ecu_exe) + "]\n");

    // ratio = PressureEcu.step_count / CurrentEcu.step_count (both >= 1 after step 0, ratio >= 1.0 -> outside [0.4, 0.6]).
    // Trigger on PressureEcu.step_count (5 ms); CurrentEcu updates every 10 ms.
    write_text(manifest, R"({
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "eff_fast",
      "plugin": "eff_monitor",
      "participant": "Derived",
      "step_ms": 5,
      "trigger": "PressureEcu.step_count",
      "inputs": ["PressureEcu.step_count", "CurrentEcu.step_count"],
      "outputs": ["eff.ratio", "eff.consec"]
    }
  ]
})");

    // Scenario reads ONLY Derived.eff.consec — neither PressureEcu.step_count nor CurrentEcu.step_count!
    write_text(scenario,
               "vehicle_sil_scenario: 2\n"
               "steps:\n"
               "  - at_ms: 0\n"
               "    wait_until: { Derived.eff.consec: { ge: 4 } }\n"
               "    timeout_ms: 100\n");

    RunRequest req;
    req.host.config = to_utf8(sim);
    req.host.derived_manifest = to_utf8(manifest);
    req.host.allowed_derived_plugins = {AllowedDerivedPlugin{"eff_monitor", eff_plugin}};
    req.host.timeline = to_utf8(timeline);
    req.intent.scenario = to_utf8(scenario);

    const RunReport report = run_file(req);
    dump_report_if_failed("nominal", report, 0);
    CHECK(report.exit_code() == 0);
    CHECK(std::filesystem::exists(timeline));

    const auto parsed = json::parse_json(read_text(timeline));
    CHECK(parsed.ok());
    if (parsed.ok() && parsed.value->as_object() != nullptr)
    {
        const json::JsonValue* series_v = parsed.value->as_object()->find("series");
        CHECK(series_v != nullptr && series_v->as_array() != nullptr);
        if (series_v != nullptr && series_v->as_array() != nullptr)
        {
            std::vector<std::string> vars;
            for (const json::JsonValue& item : *series_v->as_array())
            {
                if (const auto* obj = item.as_object())
                {
                    if (const auto* v = obj->find("variable"); v != nullptr && v->as_string() != nullptr)
                    {
                        vars.push_back(*v->as_string());
                    }
                }
            }
            // Recording independence: ONLY Derived.eff.consec recorded; zero leaked source inputs!
            CHECK(vars == std::vector<std::string>{"Derived.eff.consec"});
        }
    }
}

void run_reverse_period_no_reconsumption(const std::filesystem::path& base_dir,
                                         const std::string& ecu_exe,
                                         const std::string& eff_plugin)
{
    // Part A (rev_early): prove FastDepEcu restarting before SlowTriggerEcu's next tick CANNOT
    // retroactively re-consume t=0ms. Use a 60s slow period at 1x real-time pacing so FastDepEcu's
    // process-spawn wall latency under heavy CI load can never advance virtual time past 60s, while
    // the scenario itself completes in <0.5s wall time.
    {
        const std::filesystem::path dir = base_dir / "reverse_early";
        std::filesystem::create_directories(dir);
        const std::filesystem::path sim = dir / "sim_rev_early.yaml";
        const std::filesystem::path manifest = dir / "derived_rev_early.json";
        const std::filesystem::path sc_early = dir / "sc_rev_early.yaml";

        write_text(dir / "SlowTriggerEcu.behaviour", "step-ms 60000\nstep-variables\n");
        write_text(dir / "FastDepEcu.behaviour", "step-ms 10\nstep-variables\n");
        write_text(sim,
                   "vehicle_sil_simulation: 3\n"
                   "time_step_ms: 10\n"
                   "networks: []\n"
                   "participants:\n"
                   "  - name: SlowTriggerEcu\n"
                   "    command: [" + yaml_quote(ecu_exe) + "]\n"
                   "  - name: FastDepEcu\n"
                   "    command: [" + yaml_quote(ecu_exe) + "]\n");

        write_text(manifest, R"({
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "eff_rev",
      "plugin": "eff_monitor",
      "participant": "Derived",
      "step_ms": 60000,
      "trigger": "SlowTriggerEcu.step_count",
      "inputs": ["SlowTriggerEcu.step_count", "FastDepEcu.step_count"],
      "outputs": ["eff.ratio", "eff.consec", "eff.resets"],
      "config": {"ratio_min": 100.0, "ratio_max": 200.0}
    }
  ]
})");

        write_text(sc_early,
                   "vehicle_sil_scenario: 2\n"
                   "steps:\n"
                   "  - at_ms: 20\n"
                   "    stop: FastDepEcu\n"
                   "  - after_ms: 20\n"
                   "    start: FastDepEcu\n"
                   "  - after_ms: 50\n"
                   "    expect: { Derived.eff.consec: { ge: 1 } }\n");

        RunRequest req;
        req.host.config = to_utf8(sim);
        req.host.derived_manifest = to_utf8(manifest);
        req.host.allowed_derived_plugins = {AllowedDerivedPlugin{"eff_monitor", eff_plugin}};
        req.intent.scenario = to_utf8(sc_early);
        req.intent.speed = 1.0;
        const RunReport report = run_file(req);
        dump_report_if_failed("rev_early", report, 1);
        CHECK(report.exit_code() == 1);
        CHECK(report.run.has_value() && report.run->scenario.result.has_value());
        CHECK(report.run->scenario.result->steps.size() >= 3);
        const std::string& early_msg = report.run->scenario.result->steps[2].message;
        CHECK(early_msg.find("derived variable invalid at ") != std::string::npos);
        CHECK(early_msg.find("disconnected") == std::string::npos);
    }

    // Part B (rev_full): prove that once SlowTriggerEcu emits genuinely new samples strictly after
    // FastDepEcu restarts (after_ms: 250 spans >= 2 ticks of 100ms regardless of start latency),
    // reset() ran once (eff.resets == 1) and history resumes cleanly from 1 -> 2.
    {
        const std::filesystem::path dir = base_dir / "reverse_full";
        std::filesystem::create_directories(dir);
        const std::filesystem::path sim = dir / "sim_rev.yaml";
        const std::filesystem::path manifest = dir / "derived_rev.json";
        const std::filesystem::path sc_full = dir / "sc_rev_full.yaml";
        const std::filesystem::path timeline = dir / "tl_rev.json";

        write_text(dir / "SlowTriggerEcu.behaviour", "step-ms 100\nstep-variables\n");
        write_text(dir / "FastDepEcu.behaviour", "step-ms 5\nstep-variables\n");
        write_text(sim,
                   "vehicle_sil_simulation: 3\n"
                   "time_step_ms: 5\n"
                   "networks: []\n"
                   "participants:\n"
                   "  - name: SlowTriggerEcu\n"
                   "    command: [" + yaml_quote(ecu_exe) + "]\n"
                   "  - name: FastDepEcu\n"
                   "    command: [" + yaml_quote(ecu_exe) + "]\n");

        write_text(manifest, R"({
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "eff_rev",
      "plugin": "eff_monitor",
      "participant": "Derived",
      "step_ms": 100,
      "trigger": "SlowTriggerEcu.step_count",
      "inputs": ["SlowTriggerEcu.step_count", "FastDepEcu.step_count"],
      "outputs": ["eff.ratio", "eff.consec", "eff.resets"],
      "config": {"ratio_min": 100.0, "ratio_max": 200.0}
    }
  ]
})");

        write_text(sc_full,
                   "vehicle_sil_scenario: 2\n"
                   "steps:\n"
                   "  - at_ms: 15\n"
                   "    stop: FastDepEcu\n"
                   "  - after_ms: 10\n"
                   "    start: FastDepEcu\n"
                   "  - after_ms: 250\n"
                   "    expect:\n"
                   "      Derived.eff.consec: { ge: 2 }\n"
                   "      Derived.eff.resets: { eq: 1 }\n");

        RunRequest req;
        req.host.config = to_utf8(sim);
        req.host.derived_manifest = to_utf8(manifest);
        req.host.allowed_derived_plugins = {AllowedDerivedPlugin{"eff_monitor", eff_plugin}};
        req.host.timeline = to_utf8(timeline);
        req.intent.scenario = to_utf8(sc_full);
        const RunReport report = run_file(req);
        dump_report_if_failed("rev_full", report, 0);
        CHECK(report.exit_code() == 0);
    }
}

void run_unpermitted_and_runtime_error(const std::filesystem::path& base_dir,
                                       const std::string& ecu_exe,
                                       const std::string& eff_plugin)
{
    const std::filesystem::path dir = base_dir / "errors";
    std::filesystem::create_directories(dir);
    const std::filesystem::path sim = dir / "sim_err.yaml";
    const std::filesystem::path manifest = dir / "derived_err.json";
    const std::filesystem::path scenario = dir / "sc_err.yaml";

    write_text(dir / "PressureEcu.behaviour", "step-ms 5\nparallel-variables\n");
    write_text(dir / "CurrentEcu.behaviour", "step-ms 5\nparallel-variables\n");
    write_text(sim,
               "vehicle_sil_simulation: 3\n"
               "time_step_ms: 5\n"
               "networks: []\n"
               "participants:\n"
               "  - name: PressureEcu\n"
               "    command: [" + yaml_quote(ecu_exe) + "]\n"
               "  - name: CurrentEcu\n"
               "    command: [" + yaml_quote(ecu_exe) + "]\n");

    write_text(manifest, R"({
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "eff_err",
      "plugin": "eff_monitor",
      "participant": "Derived",
      "step_ms": 5,
      "trigger": "PressureEcu.X",
      "inputs": ["PressureEcu.X", "CurrentEcu.X"],
      "outputs": ["eff.ratio", "eff.consec"]
    }
  ]
})");

    write_text(scenario,
               "vehicle_sil_scenario: 2\n"
               "steps:\n"
               "  - at_ms: 0\n"
               "    set: { PressureEcu.X: 5.0, CurrentEcu.X: 0.0 }\n"
               "  - at_ms: 20\n"
               "    expect: { Derived.eff.consec: { ge: 0 } }\n");

    // 1. Missing --allow-derived-plugin -> SetupFailed (exit 3, code "derived-unpermitted").
    {
        RunRequest req;
        req.host.config = to_utf8(sim);
        req.host.derived_manifest = to_utf8(manifest);
        req.intent.scenario = to_utf8(scenario);
        const RunReport report = run_file(req);
        dump_report_if_failed("unpermitted", report, 3);
        CHECK(report.exit_code() == 3);
        CHECK(std::any_of(report.findings.begin(), report.findings.end(),
                          [](const config::Finding& f) { return f.code == "derived-unpermitted"; }));
    }

    // 2. Authorized run with CurrentEcu.X == 0.0 -> div-by-zero fail-closed (exit 1, code "derived-error").
    {
        RunRequest req;
        req.host.config = to_utf8(sim);
        req.host.derived_manifest = to_utf8(manifest);
        req.host.allowed_derived_plugins = {AllowedDerivedPlugin{"eff_monitor", eff_plugin}};
        req.intent.scenario = to_utf8(scenario);
        const RunReport report = run_file(req);
        dump_report_if_failed("div0", report, 1);
        CHECK(report.exit_code() == 1);
        CHECK(report.run.has_value() && report.run->scenario.result.has_value());
        if (report.run.has_value() && report.run->scenario.result.has_value())
        {
            CHECK(report.run->scenario.result->code == "derived-error");
        }
    }
}

} // namespace

int main(int argc, char** argv)
{
    if (argc < 4)
    {
        std::cerr << "usage: " << argv[0] << " <test_ecu_exe> <work_dir> <eff_plugin_lib>\n";
        return 2;
    }
    const std::string ecu_exe = argv[1];
    const std::filesystem::path work_dir = process::path_from_utf8(argv[2]);
    const std::string eff_plugin = argv[3];

    static std::atomic<std::uint64_t> seq{0};
    const auto stamp = static_cast<std::uint64_t>(
        std::chrono::steady_clock::now().time_since_epoch().count());
    const std::filesystem::path dir =
        work_dir / ("run_" + std::to_string(stamp) + "_" + std::to_string(++seq));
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

    run_nominal_and_recording_independence(dir, ecu_exe, eff_plugin);
    run_reverse_period_no_reconsumption(dir, ecu_exe, eff_plugin);
    run_unpermitted_and_runtime_error(dir, ecu_exe, eff_plugin);

    if (g_failures > 0)
    {
        std::cerr << g_failures << " failure(s)\n";
        return 1;
    }
    return 0;
}
