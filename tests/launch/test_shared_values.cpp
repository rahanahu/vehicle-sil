// SPDX-License-Identifier: MIT
//
// Cross-layer shared numeric bounds, exit codes, and protocol strings: C++ constants are verified
// directly against the JSON Schemas (schema/simulation.schema.json, schema/run-request.schema.json,
// schema/scenario.schema.json) and the schema-external manifest (schema/shared-constants.json).
// Python and TypeScript unit tests independently verify their own constants against the same files.
#include "launch_test_util.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/detail/yaml_tree.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/launch/execution_runtime.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/runner/run_events.hpp"

#include <charconv>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <string_view>

using namespace vehicle_sil;

// The tools take the same exit codes and longest duration as ecu_main and the launcher.
static_assert(cli::kExitOk == ecu_executable::kExitOk && cli::kExitFailed == ecu_executable::kExitFailed &&
              cli::kExitSetupFailed == ecu_executable::kExitSetupFailed && cli::kExitUsage == ecu_executable::kExitUsage);
static_assert(launch::kExitInterrupted == ecu_executable::kExitInterrupted);
static_assert(cli::Args::kMaxMillis == static_cast<std::uint64_t>(config::kMaxMillis));
static_assert(config::kMaxMillis == ecu_executable::kMaxMillis);
static_assert(launch::kMaxRecordAfterFailMs == config::kMaxRecordAfterFailMs);

namespace {

const std::filesystem::path kSource = VEHICLE_SIL_SOURCE_DIR;

std::string read_file(const std::string& relative)
{
    std::ifstream in(kSource / relative, std::ios::binary);
    if (!in)
    {
        throw unit::Failure("cannot read " + relative + " (the source tree: " + kSource.string() + ")");
    }
    return std::string(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
}

ryml::id_type root_map(const config::detail::YamlDocument& doc, const std::string& relative)
{
    if (doc.empty() || doc.root() == ryml::NONE || !doc.tree().is_map(doc.root()))
    {
        throw unit::Failure(relative + ": expected a JSON object at the root");
    }
    return doc.root();
}

void check_string_eq(std::string_view actual, std::string_view expected, const std::string& what)
{
    if (actual != expected)
    {
        throw unit::Failure(what + ": expected \"" + std::string(expected) + "\", got \"" + std::string(actual) + "\"");
    }
}

ryml::id_type map_child(const ryml::Tree& tree, ryml::id_type node, std::string_view key, const std::string& where)
{
    if (node == ryml::NONE || !tree.is_map(node))
    {
        throw unit::Failure(where + ": expected a JSON object");
    }
    const ryml::id_type child = tree.find_child(node, ryml::csubstr(key.data(), key.size()));
    if (child == ryml::NONE)
    {
        throw unit::Failure(where + ": missing key \"" + std::string(key) + "\"");
    }
    return child;
}

ryml::id_type seq_index(const ryml::Tree& tree, ryml::id_type node, std::size_t index, const std::string& where)
{
    if (node == ryml::NONE || !tree.is_seq(node))
    {
        throw unit::Failure(where + ": expected a JSON array");
    }
    std::size_t current = 0;
    for (ryml::id_type item = tree.first_child(node); item != ryml::NONE; item = tree.next_sibling(item), ++current)
    {
        if (current == index)
        {
            return item;
        }
    }
    throw unit::Failure(where + ": missing index " + std::to_string(index));
}

std::int64_t read_int64(const ryml::Tree& tree, ryml::id_type node, const std::string& where)
{
    if (node == ryml::NONE || !tree.has_val(node) || tree.is_container(node) || tree.is_val_quoted(node) ||
        tree.val_is_null(node))
    {
        throw unit::Failure(where + ": expected an integer");
    }
    const std::string text = config::detail::to_string(tree.val(node));
    std::int64_t out = 0;
    const char* end = text.data() + text.size();
    const auto [ptr, ec] = std::from_chars(text.data(), end, out);
    if (ec != std::errc{} || ptr != end)
    {
        throw unit::Failure(where + ": expected an integer, got \"" + text + "\"");
    }
    return out;
}

double read_double(const ryml::Tree& tree, ryml::id_type node, const std::string& where)
{
    if (node == ryml::NONE || !tree.has_val(node) || tree.is_container(node) || tree.is_val_quoted(node) ||
        tree.val_is_null(node))
    {
        throw unit::Failure(where + ": expected a number");
    }
    const std::string text = config::detail::to_string(tree.val(node));
    double out = 0;
    const char* end = text.data() + text.size();
    const auto [ptr, ec] = std::from_chars(text.data(), end, out);
    if (ec != std::errc{} || ptr != end)
    {
        throw unit::Failure(where + ": expected a number, got \"" + text + "\"");
    }
    return out;
}

std::string read_string(const ryml::Tree& tree, ryml::id_type node, const std::string& where)
{
    if (node == ryml::NONE || !tree.has_val(node) || tree.is_container(node) || !tree.is_val_quoted(node) ||
        tree.val_is_null(node))
    {
        throw unit::Failure(where + ": expected a string");
    }
    return config::detail::to_string(tree.val(node));
}

} // namespace

TEST_CASE(shared_values_numeric_bounds_match_schemas)
{
    const config::detail::YamlDocument sim_doc(read_file("schema/simulation.schema.json"));
    const config::detail::YamlDocument req_doc(read_file("schema/run-request.schema.json"));
    const config::detail::YamlDocument scn_doc(read_file("schema/scenario.schema.json"));

    const ryml::Tree& sim_t = sim_doc.tree();
    const ryml::id_type sim_root = root_map(sim_doc, "schema/simulation.schema.json");
    const ryml::id_type sim_millis = map_child(
        sim_t, map_child(sim_t, sim_root, "definitions", "simulation.schema.json"), "millis",
        "simulation.schema.json#/definitions");
    const std::int64_t max_millis =
        read_int64(sim_t, map_child(sim_t, sim_millis, "maximum", "simulation.schema.json#/definitions/millis"),
                   "simulation.schema.json#/definitions/millis/maximum");

    const ryml::Tree& req_t = req_doc.tree();
    const ryml::id_type req_root = root_map(req_doc, "schema/run-request.schema.json");
    const ryml::id_type req_props = map_child(req_t, req_root, "properties", "run-request.schema.json");
    const std::int64_t stop_at_max = read_int64(
        req_t,
        map_child(req_t, map_child(req_t, req_props, "stop_at_ms", "run-request.schema.json#/properties"), "maximum",
                  "run-request.schema.json#/properties/stop_at_ms"),
        "run-request.schema.json#/properties/stop_at_ms/maximum");
    const std::int64_t late_tol_max = read_int64(
        req_t,
        map_child(req_t, map_child(req_t, req_props, "late_tolerance_ms", "run-request.schema.json#/properties"),
                  "maximum", "run-request.schema.json#/properties/late_tolerance_ms"),
        "run-request.schema.json#/properties/late_tolerance_ms/maximum");

    const ryml::Tree& scn_t = scn_doc.tree();
    const ryml::id_type scn_root = root_map(scn_doc, "schema/scenario.schema.json");
    const ryml::id_type scn_props = map_child(scn_t, scn_root, "properties", "scenario.schema.json");
    const std::int64_t scenario_end_max = read_int64(
        scn_t,
        map_child(scn_t, map_child(scn_t, scn_props, "end_ms", "scenario.schema.json#/properties"), "maximum",
                  "scenario.schema.json#/properties/end_ms"),
        "scenario.schema.json#/properties/end_ms/maximum");

    // Cross-schema parity for MAX_MILLIS.
    CHECK_EQ(stop_at_max, max_millis);
    CHECK_EQ(late_tol_max, max_millis);
    CHECK_EQ(scenario_end_max, max_millis);

    // C++ MAX_MILLIS constants.
    CHECK_EQ(ecu_executable::kMaxMillis, max_millis);
    CHECK_EQ(config::kMaxMillis, max_millis);
    CHECK_EQ(cli::Args::kMaxMillis, static_cast<std::uint64_t>(max_millis));

    // Speed bounds.
    const ryml::id_type speed_branch = seq_index(
        req_t,
        map_child(req_t, map_child(req_t, req_props, "speed", "run-request.schema.json#/properties"), "oneOf",
                  "run-request.schema.json#/properties/speed"),
        0, "run-request.schema.json#/properties/speed/oneOf");
    const double speed_min = read_double(
        req_t, map_child(req_t, speed_branch, "minimum", "run-request.schema.json#/properties/speed/oneOf/0"),
        "run-request.schema.json#/properties/speed/oneOf/0/minimum");
    const double speed_max = read_double(
        req_t, map_child(req_t, speed_branch, "maximum", "run-request.schema.json#/properties/speed/oneOf/0"),
        "run-request.schema.json#/properties/speed/oneOf/0/maximum");
    CHECK_EQ(config::kMinSpeed, speed_min);
    CHECK_EQ(config::kMaxSpeed, speed_max);

    // record_after_fail_ms bounds.
    const ryml::id_type raf = map_child(req_t, req_props, "record_after_fail_ms", "run-request.schema.json#/properties");
    const std::int64_t raf_min = read_int64(
        req_t, map_child(req_t, raf, "minimum", "run-request.schema.json#/properties/record_after_fail_ms"),
        "run-request.schema.json#/properties/record_after_fail_ms/minimum");
    const std::int64_t raf_max = read_int64(
        req_t, map_child(req_t, raf, "maximum", "run-request.schema.json#/properties/record_after_fail_ms"),
        "run-request.schema.json#/properties/record_after_fail_ms/maximum");
    CHECK_EQ(raf_min, std::int64_t{1});
    CHECK_EQ(config::kMaxRecordAfterFailMs, raf_max);
    CHECK_EQ(launch::kMaxRecordAfterFailMs, raf_max);
}

TEST_CASE(shared_values_exit_codes_and_strings_match_manifest)
{
    const config::detail::YamlDocument doc(read_file("schema/shared-constants.json"));
    const ryml::Tree& t = doc.tree();
    const ryml::id_type root = root_map(doc, "schema/shared-constants.json");
    const ryml::id_type exit_codes = map_child(t, root, "exit_codes", "schema/shared-constants.json");

    const auto exit_code = [&](std::string_view key) {
        const std::string where = "schema/shared-constants.json#/exit_codes/" + std::string(key);
        return static_cast<int>(read_int64(t, map_child(t, exit_codes, key, "schema/shared-constants.json#/exit_codes"), where));
    };

    const int ok = exit_code("ok");
    const int failed = exit_code("failed");
    const int setup_failed = exit_code("setup_failed");
    const int usage = exit_code("usage");
    const int incomplete = exit_code("incomplete");
    const int contaminated = exit_code("contaminated");
    const int interrupted = exit_code("interrupted");

    CHECK_EQ(static_cast<int>(cli::kExitOk), ok);
    CHECK_EQ(static_cast<int>(cli::kExitFailed), failed);
    CHECK_EQ(static_cast<int>(cli::kExitSetupFailed), setup_failed);
    CHECK_EQ(static_cast<int>(cli::kExitUsage), usage);

    CHECK_EQ(ecu_executable::kExitOk, ok);
    CHECK_EQ(ecu_executable::kExitFailed, failed);
    CHECK_EQ(ecu_executable::kExitSetupFailed, setup_failed);
    CHECK_EQ(ecu_executable::kExitUsage, usage);
    CHECK_EQ(ecu_executable::kExitInterrupted, interrupted);

    CHECK_EQ(launch::kExitIncomplete, incomplete);
    CHECK_EQ(launch::kExitContaminated, contaminated);
    CHECK_EQ(launch::kExitInterrupted, interrupted);

    const std::string manual_stays_line = read_string(
        t, map_child(t, root, "manual_stays_line", "schema/shared-constants.json"),
        "schema/shared-constants.json#/manual_stays_line");
    const std::string scenario_client = read_string(
        t, map_child(t, root, "scenario_client", "schema/shared-constants.json"),
        "schema/shared-constants.json#/scenario_client");

    check_string_eq(runner::kManualStaysLine, manual_stays_line, "runner::kManualStaysLine");
    check_string_eq(runner::kScenarioClient, scenario_client, "runner::kScenarioClient");
}
