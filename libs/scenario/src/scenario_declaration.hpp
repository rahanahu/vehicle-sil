// SPDX-License-Identifier: MIT
//
// Single authoritative scenario declaration / case-header grammar shared by
// read_scenario_declaration(), inspect_scenario(), and Reader::read(). Internal.
#pragma once

#include "vehicle_sil/scenario/scenario.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/yaml_contract.hpp"
#include "vehicle_sil/config/detail/yaml_contract_config.hpp"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <tuple>
#include <vector>

namespace vehicle_sil::scenario::reader {

inline constexpr const char* kDocs = "docs/scenario.md";

// kTopKeys is what the message of an unknown key shows; the declaration reader takes each key in a
// branch of its own. A key with a new branch must be added here too, or the JSON Schema (schema/)
// and its test (tests/schema), which compare with the list in the message, pass without the key.
inline const std::vector<std::string> kTopKeys = {
    "vehicle_sil_scenario", "name", "samples", "only", "params", "cases", "codecs", "inputs", "end_ms", "faults", "steps"};
inline const std::vector<std::string> kCaseKeys = {"params", "only"};

/// Parsed YAML 1.2 Core (or JSON) document with indexed value-level contract errors.
struct ParsedYamlDoc
{
    using ValueErrorKey = std::tuple<std::string, std::size_t, std::size_t>;

    config::detail::YamlContractResult contract{};
    bool json_mode = false;
    std::set<ValueErrorKey> contract_value_errors{};

    [[nodiscard]] const config::detail::YamlNode* root() const noexcept { return contract.root.get(); }
    [[nodiscard]] bool has_contract_error_at(const config::detail::YamlNode& node) const
    {
        return contract_value_errors.count({node.path, node.location.line, node.location.column}) > 0;
    }
};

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
    bool aborted = false; ///< root not a mapping, wrong version, or template file
    bool has_version = false;
    bool has_steps = false;
    bool has_cases = false;
    bool cases_incomplete = false;
    bool params_incomplete = false;
    bool has_top_level_errors = false;

    std::string name{};
    ScenarioSamples samples = ScenarioSamples::EveryStep;
    std::optional<std::int64_t> end_ms{};

    const config::detail::YamlNode* params_node = nullptr;
    const config::detail::YamlNode* only_node = nullptr;
    const config::detail::YamlNode* cases_node = nullptr;
    const config::detail::YamlNode* codecs_node = nullptr;
    const config::detail::YamlNode* steps_node = nullptr;
    const config::detail::YamlNode* inputs_node = nullptr;
    const config::detail::YamlNode* end_ms_node = nullptr;
    const config::detail::YamlNode* faults_node = nullptr;
    const config::detail::YamlMapEntry* faults_entry = nullptr;

    std::vector<CaseDef> cases{};
    std::vector<std::string> case_names{};
};

/// Resolves ConfigInputFormat for a ScenarioContext (explicit input_format takes precedence over
/// scenario_file extension).
[[nodiscard]] config::ConfigInputFormat scenario_input_format(const ScenarioContext& context);

/// Shared UTF-16/NUL check, YAML 1.2 Core (or JSON) contract parse, and empty-file check used by
/// read_scenario_declaration(), inspect_scenario(), read_scenario(), and template loading.
[[nodiscard]] bool parse_contract_document(std::string_view text, config::ConfigInputFormat format, bool is_template,
                                           std::unique_ptr<ParsedYamlDoc>& doc,
                                           std::vector<config::Finding>& findings,
                                           const std::string& file = {},
                                           const std::vector<SourceFrame>& call_stack = {});

/// Emits non-fatal contract errors (yaml-number-spelling, yaml-number-range, yaml-duplicate-key,
/// yaml-type) from `doc` into `findings`.
void emit_non_fatal_contract_errors(const ParsedYamlDoc& doc, std::vector<config::Finding>& findings,
                                    const std::string& file = {}, const std::vector<SourceFrame>& call_stack = {});

/// Reads the top-level scenario header, `cases:` declarations (with partial recovery), `only:`
/// lists, and root `params:` without reading steps, templates, CSV files, or the ECU catalog.
class DeclarationReader
{
public:
    DeclarationReader(const ParsedYamlDoc& doc, std::vector<config::Finding>& findings) :
      doc_(doc), findings_(findings)
    {
    }

    [[nodiscard]] ParsedDeclaration read_header();

    [[nodiscard]] std::optional<std::vector<std::string>> read_only_list(const config::detail::YamlNode& node,
                                                                         const std::string& prefix);

    [[nodiscard]] std::vector<config::ParamValue> read_root_params(const config::detail::YamlNode* params_node,
                                                                   bool& had_errors);

    [[nodiscard]] std::vector<config::ParamValue> read_params_map(const config::detail::YamlNode& node,
                                                                  const std::string& prefix,
                                                                  config::ParamSource source);

private:
    void error(std::string code, std::size_t line, std::string message);
    void error_at(std::string code, const config::detail::YamlNode& node, std::string message);
    void error_at(std::string code, const config::detail::YamlMapEntry& entry, std::string message);
    void unknown_key(const config::detail::YamlMapEntry& entry, const std::string& prefix,
                     const std::vector<std::string>& known);

    std::optional<std::int64_t> read_header_millis(const config::detail::YamlNode& node, const std::string& key,
                                                   std::int64_t least, const std::string& meaning);
    void read_cases(const config::detail::YamlNode& node, ParsedDeclaration& out);

    const ParsedYamlDoc& doc_;
    std::vector<config::Finding>& findings_;
};

struct CaseSelection
{
    const CaseDef* chosen_case = nullptr;
    bool skip_reading = false;
};

/// Resolves `--case` against the declared `cases:` map, reporting usage errors when required or unknown.
[[nodiscard]] CaseSelection resolve_case_selection(const ParsedDeclaration& decl, const ScenarioContext& context,
                                                   ScenarioRead& out);

/// Validates scenario-level and case-level `only:` variant lists against `context.variants` (or
/// checks top-level vs case `only:` intersection in `standalone` mode without a configuration) and
/// determines `out.case_details`, `out.only`, and `out.not_for_variant`.
void resolve_only_and_case(const ParsedYamlDoc& doc, const ParsedDeclaration& decl, const CaseDef* chosen_case,
                           const ScenarioContext& context, ScenarioRead& out, bool standalone = false);

} // namespace vehicle_sil::scenario::reader
