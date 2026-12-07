// SPDX-License-Identifier: MIT
//
// Single authoritative scenario declaration / case-header grammar shared by
// read_scenario_declaration(), inspect_scenario(), and Reader::read(). Internal.
#pragma once

#include "vehicle_sil/scenario/scenario.hpp"

#include "vehicle_sil/config/detail/yaml_reader.hpp"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::scenario::reader {

inline constexpr const char* kDocs = "docs/scenario.md";

// kTopKeys is what the message of an unknown key shows; the declaration reader takes each key in a
// branch of its own. A key with a new branch must be added here too, or the JSON Schema (schema/)
// and its test (tests/schema), which compare with the list in the message, pass without the key.
inline const std::vector<std::string> kTopKeys = {
    "vehicle_sil_scenario", "name", "samples", "only", "params", "cases", "codecs", "inputs", "end_ms", "faults", "steps"};
inline const std::vector<std::string> kCaseKeys = {"params", "only"};

struct CaseDef
{
    std::string name;
    std::size_t line = 0;
    std::vector<config::ParamValue> params{};
    std::optional<std::vector<std::string>> only{};
    std::size_t only_line = 0;
};

struct ParsedDeclaration
{
    bool aborted = false; ///< root not a mapping, anchors/aliases, wrong version, or template file
    bool has_version = false;
    bool has_steps = false;
    bool has_cases = false;
    bool cases_incomplete = false;
    bool params_incomplete = false;
    bool has_top_level_errors = false;

    std::string name{};
    ScenarioSamples samples = ScenarioSamples::EveryStep;
    std::optional<std::int64_t> end_ms{};

    ryml::id_type params_node = ryml::NONE;
    ryml::id_type only_node = ryml::NONE;
    ryml::id_type cases_node = ryml::NONE;
    ryml::id_type codecs_node = ryml::NONE;
    ryml::id_type steps_node = ryml::NONE;
    ryml::id_type inputs_node = ryml::NONE;
    ryml::id_type end_ms_node = ryml::NONE;
    ryml::id_type faults_node = ryml::NONE;

    std::vector<CaseDef> cases{};
    std::vector<std::string> case_names{};
};

/// Shared UTF-16/NUL check, YAML parse, and empty-file check used by read_scenario_declaration(),
/// inspect_scenario(), and read_scenario().
[[nodiscard]] bool parse_scenario_document(std::string_view text,
                                           std::unique_ptr<config::detail::YamlDocument>& doc,
                                           std::vector<config::Finding>& findings);

/// Reads the top-level scenario header, `cases:` declarations (with partial recovery), `only:`
/// lists, and root `params:` without reading steps, templates, CSV files, or the ECU catalog.
class DeclarationReader : config::detail::YamlReader
{
public:
    DeclarationReader(const config::detail::YamlDocument& doc, std::vector<config::Finding>& findings) :
      config::detail::YamlReader(doc, findings)
    {
    }

    [[nodiscard]] ParsedDeclaration read_header();

    [[nodiscard]] std::optional<std::vector<std::string>> read_only_list(ryml::id_type node,
                                                                         const std::string& prefix);

    [[nodiscard]] std::vector<config::ParamValue> read_root_params(ryml::id_type params_node, bool& had_errors);

private:
    std::optional<std::int64_t> read_header_millis(ryml::id_type node, const std::string& key, std::int64_t least,
                                                   const std::string& meaning);
    void read_cases(ryml::id_type node, ParsedDeclaration& out);
};

struct CaseSelection
{
    const CaseDef* chosen_case = nullptr;
    bool skip_reading = false;
};

/// Resolves `--case` against the declared `cases:` map, reporting usage errors when required or unknown.
[[nodiscard]] CaseSelection resolve_case_selection(const ParsedDeclaration& decl, const ScenarioContext& context,
                                                   ScenarioRead& out);

/// Validates scenario-level and case-level `only:` variant lists against `context.variants` and determines
/// `out.case_details`, `out.only`, and `out.not_for_variant`.
void resolve_only_and_case(const config::detail::YamlDocument& doc, const ParsedDeclaration& decl,
                           const CaseDef* chosen_case, const ScenarioContext& context, ScenarioRead& out);

} // namespace vehicle_sil::scenario::reader
