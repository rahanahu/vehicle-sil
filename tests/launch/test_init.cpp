// SPDX-License-Identifier: MIT
//
// Tests for vehicle_sil_launch init (libs/launch/include/vehicle_sil/launch/init.hpp):
// all 6 starter YAML 1.2 formats, schema references, parser/contract validation, overwrite
// protection (--force), and strict CWD / symlink confinement.
#include "test_harness.hpp"

#include "vehicle_sil/config/codec_loader.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/detail/yaml_contract.hpp"
#include "vehicle_sil/launch/init.hpp"
#include "vehicle_sil/scenario/scenario.hpp"

#include <chrono>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <string_view>
#include <system_error>
#include <vector>

namespace {

namespace fs = std::filesystem;
namespace launch = vehicle_sil::launch;
namespace config = vehicle_sil::config;
namespace scenario = vehicle_sil::scenario;

struct TempDir
{
    fs::path path;
    explicit TempDir(std::string_view tag)
    {
        const auto nonce = static_cast<unsigned long long>(
            std::chrono::steady_clock::now().time_since_epoch().count());
        path = fs::temp_directory_path() / ("vehicle_sil_test_init_" + std::string(tag) + "_" + std::to_string(nonce));
        fs::create_directories(path);
    }
    ~TempDir()
    {
        std::error_code ec;
        fs::remove_all(path, ec);
    }
};

std::string read_text(const fs::path& p)
{
    std::ifstream in(p, std::ios::binary);
    CHECK(in.is_open());
    std::ostringstream ss;
    ss << in.rdbuf();
    return ss.str();
}

void write_text(const fs::path& p, std::string_view text)
{
    std::ofstream out(p, std::ios::binary | std::ios::trunc);
    CHECK(out.is_open());
    out.write(text.data(), static_cast<std::streamsize>(text.size()));
    CHECK(out.good());
}

} // namespace

TEST_CASE(init_generates_valid_yaml_1_2_for_all_six_kinds)
{
    TempDir work("all_kinds");

    struct Case
    {
        launch::InitKind kind;
        const char* cli_name;
        const char* default_name;
        const char* header;
        const char* schema_suffix;
    };
    const std::vector<Case> cases{
        {launch::InitKind::Simulation, "simulation", "simulation.yaml", "vehicle_sil_simulation: 3\n",
         "schema/simulation.schema.json"},
        {launch::InitKind::Scenario, "scenario", "scenario.yaml", "vehicle_sil_scenario: 2\n",
         "schema/scenario.schema.json"},
        {launch::InitKind::Template, "template", "template.yaml", "vehicle_sil_scenario_template: 2\n",
         "schema/scenario-template.schema.json"},
        {launch::InitKind::Codec, "codec", "codec.yaml", "vehicle_sil_codec: 1\n",
         "schema/codec.schema.json"},
        {launch::InitKind::Dashboard, "dashboard", "simulation.dashboard.yaml", "vehicle_sil_dashboard: 2\n",
         "schema/dashboard.schema.json"},
        {launch::InitKind::Project, "project", "vehicle-sil.yaml", "vehicle_sil_project: 2\n",
         "schema/project.schema.json"},
    };

    for (const Case& c : cases)
    {
        CHECK(launch::parse_init_kind(c.cli_name) == c.kind);
        CHECK(std::string_view(launch::to_string(c.kind)) == c.cli_name);
        CHECK(launch::default_init_filename(c.kind) == c.default_name);
        CHECK(launch::init_schema_path(c.kind) == c.schema_suffix);

        launch::InitRequest req;
        req.kind = c.kind;
        req.working_directory = work.path;
        const launch::InitResult res = launch::run_init(req);
        CHECK(res.ok());
        CHECK(res.status == launch::InitStatus::Created);
        CHECK(res.path == c.default_name);

        const fs::path created = work.path / c.default_name;
        CHECK(fs::is_regular_file(created));
        const std::string text = read_text(created);
        const std::string expected_schema_line = std::string("# yaml-language-server: $schema=") + c.schema_suffix + "\n";
        CHECK(text.rfind(expected_schema_line, 0) == 0);
        CHECK(text.find(c.header) != std::string::npos);

        // Every generated template must satisfy the strict vehicle-sil YAML 1.2 Core contract.
        const auto contract = config::detail::parse_yaml_contract_yaml(text);
        CHECK(contract.ok());
        CHECK(!contract.empty);

        // Domain parser validation for simulation, scenario, and codec formats.
        if (c.kind == launch::InitKind::Simulation)
        {
            const config::ConfigRead cfg = config::read_config(text);
            CHECK(cfg.config.has_value());
            CHECK(cfg.findings.empty());
        }
        else if (c.kind == launch::InitKind::Scenario)
        {
            scenario::ScenarioCatalog catalog;
            scenario::CatalogParticipant eng;
            eng.name = "Engine";
            vehicle_sil::control::VariableInfo throttle;
            throttle.name = "engine.throttle";
            throttle.type = vehicle_sil::control::ValueType::Real;
            throttle.causality = vehicle_sil::control::Causality::Input;
            vehicle_sil::control::VariableInfo speed;
            speed.name = "engine.speed";
            speed.type = vehicle_sil::control::ValueType::Real;
            speed.causality = vehicle_sil::control::Causality::Output;
            eng.variables = {throttle, speed};
            catalog.push_back(std::move(eng));
            const scenario::ScenarioRead scn = scenario::read_scenario(text, catalog);
            CHECK(scn.scenario.has_value());
            CHECK(scn.findings.empty());
        }
        else if (c.kind == launch::InitKind::Codec)
        {
            CHECK(text.find("# namespace: my_ecu::messages  # optional: C++ namespace for j1939_codegen\n") !=
                  std::string::npos);
            const auto doc = config::parse_codec_yaml_to_document(text, c.default_name);
            CHECK(doc.ok());
            CHECK(doc.document.has_value());
        }
    }

    CHECK(!launch::parse_init_kind("").has_value());
    CHECK(!launch::parse_init_kind("SIMULATION").has_value());
    CHECK(!launch::parse_init_kind("bogus").has_value());
}

TEST_CASE(init_creates_nested_directories_adjusts_schema_depth_and_guards_overwrite)
{
    TempDir work("nested_force");

    launch::InitRequest req;
    req.kind = launch::InitKind::Scenario;
    req.path = "configs/bench/throttle.yaml";
    req.working_directory = work.path;

    const launch::InitResult created = launch::run_init(req);
    CHECK(created.ok());
    CHECK(created.path == "configs/bench/throttle.yaml");
    const fs::path target = work.path / "configs" / "bench" / "throttle.yaml";
    CHECK(fs::is_regular_file(target));
    const std::string text = read_text(target);
    CHECK(text.rfind("# yaml-language-server: $schema=../../schema/scenario.schema.json\n", 0) == 0);

    // Overwrite without --force must fail and leave existing contents intact.
    write_text(target, "# sentinel\n");
    const launch::InitResult denied = launch::run_init(req);
    CHECK(!denied.ok());
    CHECK(denied.status == launch::InitStatus::AlreadyExists);
    CHECK(read_text(target) == "# sentinel\n");

    // Overwrite with --force succeeds and replaces the file atomically.
    req.force = true;
    const launch::InitResult replaced = launch::run_init(req);
    CHECK(replaced.ok());
    CHECK(replaced.status == launch::InitStatus::Created);
    CHECK(read_text(target).find("vehicle_sil_scenario: 2\n") != std::string::npos);
}

TEST_CASE(init_dashboard_subdirectory_uses_relative_schema_path)
{
    TempDir work("dashboard_subdir");

    launch::InitRequest req;
    req.kind = launch::InitKind::Dashboard;
    req.path = "dashboards/main.dashboard.yaml";
    req.working_directory = work.path;

    const launch::InitResult created = launch::run_init(req);
    CHECK(created.ok());
    CHECK(created.path == "dashboards/main.dashboard.yaml");
    const std::string text = read_text(work.path / "dashboards" / "main.dashboard.yaml");
    CHECK(text.rfind("# yaml-language-server: $schema=../schema/dashboard.schema.json\n", 0) == 0);
    CHECK(text.find("vehicle_sil_dashboard: 2\n") != std::string::npos);
    const auto contract = config::detail::parse_yaml_contract_yaml(text);
    CHECK(contract.ok());
}

TEST_CASE(init_confines_output_strictly_under_working_directory)
{
    TempDir outer("confinement_outer");
    const fs::path work = outer.path / "work";
    const fs::path outside = outer.path / "outside";
    fs::create_directories(work);
    fs::create_directories(outside);
    const fs::path outside_target = outside / "secret.yaml";
    write_text(outside_target, "do-not-touch\n");

    const auto run = [&](std::string path, bool force = false) {
        launch::InitRequest req;
        req.kind = launch::InitKind::Simulation;
        req.path = std::move(path);
        req.force = force;
        req.working_directory = work;
        return launch::run_init(req);
    };

    // Relative escapes, lexical ".." bounces back into CWD, absolute paths outside CWD, directory paths, and control chars.
    CHECK(run("../escape.yaml").status == launch::InitStatus::InvalidPath);
    CHECK(run("../" + work.filename().string() + "/bounce.yaml", false).status == launch::InitStatus::InvalidPath);
    CHECK(run("../" + work.filename().string() + "/bounce.yaml", true).status == launch::InitStatus::InvalidPath);
    CHECK(!fs::exists(work / "bounce.yaml"));
    CHECK(run("sub/../ok.yaml", false).status == launch::InitStatus::InvalidPath);
    CHECK(run("sub/../../escape.yaml").status == launch::InitStatus::InvalidPath);
    CHECK(run((outside / "abs_escape.yaml").string()).status == launch::InitStatus::InvalidPath);
    CHECK(run(".").status == launch::InitStatus::InvalidPath);
    CHECK(run("sub/").status == launch::InitStatus::InvalidPath);
    CHECK(run("bad\nname.yaml").status == launch::InitStatus::InvalidPath);

    // Existing directory as leaf is rejected (with and without --force).
    fs::create_directories(work / "existing_dir");
    CHECK(run("existing_dir", false).status == launch::InitStatus::InvalidPath);
    CHECK(run("existing_dir", true).status == launch::InitStatus::InvalidPath);

#ifndef _WIN32
    // Parent symlink escaping CWD.
    fs::create_directory_symlink(outside, work / "escape_dir_link");
    CHECK(run("escape_dir_link/pwn.yaml", false).status == launch::InitStatus::InvalidPath);
    CHECK(run("escape_dir_link/pwn.yaml", true).status == launch::InitStatus::InvalidPath);
    CHECK(!fs::exists(outside / "pwn.yaml"));

    // In-CWD directory symlinks (nested target and self-link '.') must also be refused so symlinks
    // are never crossed and $schema= relative depth is never skewed.
    fs::create_directories(work / "real_dir" / "deep");
    fs::create_directory_symlink(work / "real_dir" / "deep", work / "dir_link_inside");
    CHECK(run("dir_link_inside/via_link.yaml", false).status == launch::InitStatus::InvalidPath);
    CHECK(run("dir_link_inside/via_link.yaml", true).status == launch::InitStatus::InvalidPath);
    CHECK(!fs::exists(work / "real_dir" / "deep" / "via_link.yaml"));

    fs::create_directory_symlink(".", work / "dir_link_self");
    CHECK(run("dir_link_self/via_self.yaml", false).status == launch::InitStatus::InvalidPath);
    CHECK(run("dir_link_self/via_self.yaml", true).status == launch::InitStatus::InvalidPath);
    CHECK(!fs::exists(work / "via_self.yaml"));

    // Symlink + ".." traversal.
    fs::create_directories(work / "inner");
    fs::create_directory_symlink(work / "inner", work / "inner_link");
    CHECK(run("inner_link/../sim.yaml", false).status == launch::InitStatus::InvalidPath);

    // Existing leaf symlink pointing outside CWD: refused both with and without --force, target untouched.
    fs::create_symlink(outside_target, work / "leaf_link.yaml");
    CHECK(run("leaf_link.yaml", false).status == launch::InitStatus::InvalidPath);
    CHECK(run("leaf_link.yaml", true).status == launch::InitStatus::InvalidPath);
    CHECK(read_text(outside_target) == "do-not-touch\n");

    // Dangling leaf symlink pointing outside CWD: refused both with and without --force, nothing created outside.
    const fs::path dangling_outside = outside / "dangling_target.yaml";
    fs::create_symlink(dangling_outside, work / "dangling_link.yaml");
    CHECK(run("dangling_link.yaml", false).status == launch::InitStatus::InvalidPath);
    CHECK(run("dangling_link.yaml", true).status == launch::InitStatus::InvalidPath);
    CHECK(!fs::exists(dangling_outside));
#endif

    // An absolute path that stays strictly inside CWD is accepted.
    const launch::InitResult inside_abs = run((work / "inside_abs.yaml").string(), false);
    CHECK(inside_abs.ok());
    CHECK(inside_abs.path == "inside_abs.yaml");
    CHECK(fs::is_regular_file(work / "inside_abs.yaml"));
}
