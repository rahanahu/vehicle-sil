// SPDX-License-Identifier: MIT
//
// Single authoritative scenario declaration / case-header grammar (scenario_declaration.hpp) and
// read_scenario_declaration().
#include "scenario_declaration.hpp"

#include "vehicle_sil/scenario/detail/read_counters.hpp"

#include <algorithm>
#include <cctype>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario::detail {

namespace {
thread_local ReadCounters* g_read_counters = nullptr;
}

ReadCounters* active_read_counters() noexcept { return g_read_counters; }

ScopedReadCounters::ScopedReadCounters(ReadCounters& counters) noexcept : previous_(g_read_counters)
{
    g_read_counters = &counters;
}

ScopedReadCounters::~ScopedReadCounters() { g_read_counters = previous_; }

} // namespace vehicle_sil::scenario::detail

namespace vehicle_sil::scenario::reader {

namespace {

std::string lower_ascii(std::string_view s)
{
    std::string out(s);
    for (char& c : out)
    {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    return out;
}

std::string join_detail_and_stack(const std::string& detail, const std::vector<SourceFrame>& call_stack)
{
    const std::string stack = format_call_stack_text(call_stack);
    if (stack.empty())
    {
        return detail;
    }
    if (detail.empty())
    {
        return stack;
    }
    return detail + "\n" + stack;
}

} // namespace

config::ConfigInputFormat scenario_input_format(const ScenarioContext& context)
{
    if (context.input_format != config::ConfigInputFormat::Auto)
    {
        return context.input_format;
    }
    if (!context.scenario_file.empty())
    {
        const auto dot = context.scenario_file.rfind('.');
        if (dot != std::string::npos)
        {
            const std::string ext = lower_ascii(std::string_view(context.scenario_file).substr(dot));
            if (ext == ".yaml" || ext == ".yml")
            {
                return config::ConfigInputFormat::Yaml;
            }
            if (ext == ".json")
            {
                return config::ConfigInputFormat::Json;
            }
        }
    }
    return config::ConfigInputFormat::Auto;
}

bool parse_contract_document(std::string_view text, config::ConfigInputFormat format, bool is_template,
                             std::unique_ptr<ParsedYamlDoc>& doc, std::vector<config::Finding>& findings,
                             const std::string& file, const std::vector<SourceFrame>& call_stack)
{
    doc.reset();
    if (text.substr(0, 2) == "\xFF\xFE" || text.substr(0, 2) == "\xFE\xFF" ||
        text.find('\0') != std::string_view::npos)
    {
        findings.push_back(config::Finding{
            config::Severity::Error, "encoding",
            "the file is not UTF-8 text (it looks like UTF-16, or has NUL bytes): save it as UTF-8", 0, "", "",
            format_call_stack_text(call_stack), file, call_stack});
        return false;
    }

    const config::detail::YamlContractMode mode = config::detail::resolve_contract_mode(text, format);
    config::detail::YamlContractResult contract =
        config::detail::parse_yaml_contract(text, config::detail::YamlContractOptions{mode});

    if (!contract.root || std::any_of(contract.errors.begin(), contract.errors.end(),
                                      config::detail::is_fatal_contract_error))
    {
        for (const config::detail::YamlContractError& err : contract.errors)
        {
            std::string message = err.message;
            if (!contract.root && err.code == "yaml-syntax")
            {
                if (message.rfind("syntax error: ", 0) != 0)
                {
                    message = "syntax error: " + message;
                }
                if (err.detail.find("${") != std::string::npos)
                {
                    message += ": inside { ... } or [ ... ], write a parameter in quotes (\"${name}\")";
                }
            }
            else if (!err.path.empty() && message.rfind(err.path, 0) != 0)
            {
                message = err.path + ": " + message;
            }
            findings.push_back(config::Finding{config::Severity::Error, err.code, std::move(message),
                                               err.location.line, "", "", join_detail_and_stack(err.detail, call_stack),
                                               file, call_stack, err.location.column, err.path});
        }
        return false;
    }

    if (contract.empty)
    {
        if (is_template)
        {
            findings.push_back(config::Finding{
                config::Severity::Error, "not-a-template",
                "the template file is empty: write vehicle_sil_scenario_template: " +
                    std::to_string(kScenarioTemplateFormat) + " and steps",
                0, "", "", format_call_stack_text(call_stack), file, call_stack});
        }
        else
        {
            findings.push_back(config::Finding{
                config::Severity::Error, "not-a-scenario",
                "the file is empty: write vehicle_sil_scenario: " + std::to_string(kScenarioFormat) + " and steps (" +
                    kDocs + ")",
                0, "", "", format_call_stack_text(call_stack), file, call_stack});
        }
        return false;
    }

    auto parsed = std::make_unique<ParsedYamlDoc>();
    parsed->json_mode = (mode == config::detail::YamlContractMode::Json);
    for (const config::detail::YamlContractError& err : contract.errors)
    {
        if (err.code == "yaml-number-spelling" || err.code == "yaml-number-range")
        {
            parsed->contract_value_errors.emplace(err.path, err.location.line, err.location.column);
        }
    }
    parsed->contract = std::move(contract);
    doc = std::move(parsed);
    return true;
}

void emit_non_fatal_contract_errors(const ParsedYamlDoc& doc, std::vector<config::Finding>& findings,
                                    const std::string& file, const std::vector<SourceFrame>& call_stack)
{
    for (const config::detail::YamlContractError& err : doc.contract.errors)
    {
        if (config::detail::is_fatal_contract_error(err))
        {
            continue;
        }
        std::string message = err.message;
        if (!err.path.empty() && message.rfind(err.path, 0) != 0)
        {
            message = err.path + ": " + message;
        }
        findings.push_back(config::Finding{config::Severity::Error, err.code, std::move(message), err.location.line,
                                           "", "", join_detail_and_stack(err.detail, call_stack), file, call_stack,
                                           err.location.column, err.path});
    }
}

void DeclarationReader::error(std::string code, std::size_t line, std::string message)
{
    findings_.push_back(config::Finding{config::Severity::Error, std::move(code), std::move(message), line, "", ""});
}

void DeclarationReader::error_at(std::string code, const config::detail::YamlNode& node, std::string message)
{
    findings_.push_back(config::Finding{config::Severity::Error, std::move(code), std::move(message),
                                        node.location.line, "", "", {}, {}, {}, node.location.column, node.path});
}

void DeclarationReader::error_at(std::string code, const config::detail::YamlMapEntry& entry, std::string message)
{
    const std::string path = entry.value ? entry.value->path : entry.key;
    findings_.push_back(config::Finding{config::Severity::Error, std::move(code), std::move(message),
                                        entry.key_location.line, "", "", {}, {}, {}, entry.key_location.column, path});
}

void DeclarationReader::unknown_key(const config::detail::YamlMapEntry& entry, const std::string& prefix,
                                    const std::vector<std::string>& known)
{
    const std::string guess = config::detail::closest(entry.key, known);
    error_at("unknown-key", entry,
             prefix + "unknown key '" + entry.key + "': " +
                 (guess.empty() ? "remove it, or use one of the keys here (" + config::detail::join(known) + ")"
                                : "did you mean '" + guess + "'? (the keys here: " + config::detail::join(known) + ")"));
}

std::optional<std::int64_t> DeclarationReader::read_header_millis(const config::detail::YamlNode& node,
                                                                  const std::string& key, std::int64_t least,
                                                                  const std::string& meaning)
{
    if (doc_.has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (!node.is_int())
    {
        error_at("value", node,
                 key + " must be a whole number (" + meaning + "), not " + config::detail::shown_yaml_value(node) +
                     (node.is_quoted() ? ": write the number without quotes" : ""));
        return std::nullopt;
    }
    const std::optional<std::int64_t> value = node.as_int64();
    if (!value || *value < least || *value > config::kMaxMillis)
    {
        error_at("value", node,
                 key + " is " + node.int_value.canonical_decimal + ", but it must be from " + std::to_string(least) +
                     " to " + std::to_string(config::kMaxMillis) + " (" + meaning + ")");
        return std::nullopt;
    }
    return *value;
}

std::optional<std::vector<std::string>> DeclarationReader::read_only_list(const config::detail::YamlNode& node,
                                                                          const std::string& prefix)
{
    if (!node.is_sequence() || node.sequence_items.empty())
    {
        error_at("value", node,
                 prefix + "only must be a list of the variants " +
                     (prefix.empty() ? "the scenario" : "the case") + " is for (only: [small, medium]), not " +
                     (node.is_sequence() ? std::string("an empty list") : config::detail::shown_yaml_value(node)) +
                     "; remove it for " + (prefix.empty() ? "a scenario for every variant" : "every variant"));
        return std::nullopt;
    }
    std::vector<std::string> names;
    for (const auto& itemPtr : node.sequence_items)
    {
        const config::detail::YamlNode& item = *itemPtr;
        if (doc_.has_contract_error_at(item))
        {
            return std::nullopt;
        }
        if (!item.is_string() || item.string_value.empty())
        {
            error_at("value", item,
                     prefix + "only must list variants by name (only: [small, medium]), not " +
                         config::detail::shown_yaml_value(item));
            return std::nullopt;
        }
        if (std::find(names.begin(), names.end(), item.string_value) == names.end())
        {
            names.push_back(item.string_value);
        }
    }
    return names;
}

std::vector<config::ParamValue> DeclarationReader::read_params_map(const config::detail::YamlNode& node,
                                                                   const std::string& prefix,
                                                                   config::ParamSource source)
{
    std::vector<config::ParamValue> out;
    if (!node.is_mapping())
    {
        error_at("value", node,
                 prefix + "params must be a mapping of parameter names to values (params: { idle_rpm: 800 }), not " +
                     config::detail::shown_yaml_value(node));
        return out;
    }
    std::set<std::string> seen;
    for (const config::detail::YamlMapEntry& entry : node.mapping_entries)
    {
        if (!seen.insert(entry.key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        if (!config::is_param_name(entry.key))
        {
            error_at("value", entry,
                     prefix + "params: '" + entry.key +
                         "' cannot be a parameter's name: use letters, digits and _ (not a digit first), as a "
                         "scenario writes it in ${...}");
            continue;
        }
        const config::detail::YamlNode& val = *entry.value;
        if (doc_.has_contract_error_at(val))
        {
            continue;
        }
        config::ParamValue param;
        std::string errCode;
        std::string errMsg;
        if (!config::detail::param_value_from_yaml(val, entry.key, source, entry.key_location.line,
                                                   /*forbid_param_refs=*/true, param, errCode, errMsg,
                                                   prefix + "params: "))
        {
            error_at(std::move(errCode), val, std::move(errMsg));
            continue;
        }
        out.push_back(std::move(param));
    }
    return out;
}

std::vector<config::ParamValue> DeclarationReader::read_root_params(const config::detail::YamlNode* params_node,
                                                                    bool& had_errors)
{
    had_errors = false;
    if (params_node == nullptr)
    {
        return {};
    }
    const std::size_t before = findings_.size();
    std::vector<config::ParamValue> params = read_params_map(*params_node, "", config::ParamSource::Scenario);
    had_errors = std::any_of(findings_.begin() + static_cast<std::ptrdiff_t>(before), findings_.end(),
                             [](const config::Finding& f) { return f.severity == config::Severity::Error; });
    if (!had_errors)
    {
        // Also mark incomplete if params had a duplicate key or contract value error.
        std::set<std::string> seen;
        for (const config::detail::YamlMapEntry& entry : params_node->mapping_entries)
        {
            if (!seen.insert(entry.key).second || doc_.has_contract_error_at(*entry.value))
            {
                had_errors = true;
                break;
            }
        }
    }
    return params;
}

void DeclarationReader::read_cases(const config::detail::YamlNode& node, ParsedDeclaration& out)
{
    if (!node.is_mapping() || node.mapping_entries.empty())
    {
        error_at("value", node,
                 "cases must be a non-empty mapping of case names to { params, only }, not " +
                     (node.is_mapping() ? std::string("an empty mapping") : config::detail::shown_yaml_value(node)));
        out.cases_incomplete = true;
        return;
    }
    std::set<std::string> seen;
    for (const config::detail::YamlMapEntry& entry : node.mapping_entries)
    {
        CaseDef def;
        def.name = entry.key;
        def.line = entry.key_location.line;
        if (!seen.insert(def.name).second)
        {
            out.cases_incomplete = true;
            continue; // yaml-duplicate-key already emitted
        }
        const auto control = std::find_if(def.name.begin(), def.name.end(), [](char c) {
            return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
        });
        if (def.name.empty() || def.name.rfind("--", 0) == 0 || control != def.name.end() ||
            !vehicle_sil::detail::is_utf8(def.name))
        {
            error_at("value", entry,
                     "cases: a case name must be non-empty UTF-8 text on one line that does not start with '--', not '" +
                         def.name + "'");
            out.cases_incomplete = true;
            continue;
        }
        const config::detail::YamlNode& child = *entry.value;
        if (!child.is_mapping())
        {
            error_at("value", child,
                     "case '" + def.name + "' must be a mapping ({ params: ..., only: ... } or {}), not " +
                         config::detail::shown_yaml_value(child));
            out.cases_incomplete = true;
        }
        else
        {
            std::set<std::string> caseSeen;
            for (const config::detail::YamlMapEntry& prop : child.mapping_entries)
            {
                const std::string& propKey = prop.key;
                const std::string prefix = "case '" + def.name + "': ";
                if (!caseSeen.insert(propKey).second)
                {
                    out.cases_incomplete = true;
                    continue; // yaml-duplicate-key already emitted
                }
                const config::detail::YamlNode& propVal = *prop.value;
                if (propKey == "params")
                {
                    const std::size_t beforeFindings = findings_.size();
                    def.params = read_params_map(propVal, prefix, config::ParamSource::Case);
                    if (std::any_of(findings_.begin() + static_cast<std::ptrdiff_t>(beforeFindings), findings_.end(),
                                    [](const config::Finding& f) { return f.severity == config::Severity::Error; }))
                    {
                        out.cases_incomplete = true;
                    }
                    else if (propVal.is_mapping())
                    {
                        std::set<std::string> pSeen;
                        for (const config::detail::YamlMapEntry& pe : propVal.mapping_entries)
                        {
                            if (!pSeen.insert(pe.key).second || doc_.has_contract_error_at(*pe.value))
                            {
                                out.cases_incomplete = true;
                                break;
                            }
                        }
                    }
                }
                else if (propKey == "only")
                {
                    def.only_line = propVal.location.line;
                    def.only = read_only_list(propVal, prefix);
                    if (!def.only)
                    {
                        out.cases_incomplete = true;
                    }
                }
                else
                {
                    unknown_key(prop, prefix, kCaseKeys);
                    out.cases_incomplete = true;
                }
            }
        }
        out.case_names.push_back(def.name);
        out.cases.push_back(std::move(def));
    }
}

ParsedDeclaration DeclarationReader::read_header()
{
    ParsedDeclaration out;
    const config::detail::YamlNode* root = doc_.root();
    if (root == nullptr || !root->is_mapping())
    {
        if (root != nullptr)
        {
            error_at("not-a-scenario", *root,
                     "the file is not a scenario: it must be a mapping with vehicle_sil_scenario: " +
                         std::to_string(kScenarioFormat) + " and steps (" + kDocs + ")");
        }
        else
        {
            error("not-a-scenario", 0,
                  "the file is not a scenario: it must be a mapping with vehicle_sil_scenario: " +
                      std::to_string(kScenarioFormat) + " and steps (" + kDocs + ")");
        }
        out.aborted = true;
        return out;
    }

    // Check format version / template-file mismatch BEFORE emitting non-fatal field contract
    // errors so a legacy v1 YAML file aborts cleanly with migration guidance.
    const config::detail::YamlMapEntry* versionEntry = root->find_entry("vehicle_sil_scenario");
    const config::detail::YamlMapEntry* templateEntry = root->find_entry("vehicle_sil_scenario_template");
    if (templateEntry != nullptr && versionEntry == nullptr)
    {
        error_at("not-a-scenario", *root,
                 "this file is a scenario template (vehicle_sil_scenario_template), not a runnable scenario: call it "
                 "from a scenario's steps with '- template: ...'");
        out.aborted = true;
        return out;
    }
    if (versionEntry != nullptr)
    {
        out.has_version = true;
        const config::detail::YamlNode& verNode = *versionEntry->value;
        const std::optional<std::int64_t> version = verNode.as_int64();
        if (!version)
        {
            // Deferred to normal loop unless it has no contract error; handled below.
        }
        else
        {
            const bool accepted =
                *version == kScenarioFormat || (doc_.json_mode && *version == kLegacyJsonScenarioFormat);
            if (!accepted)
            {
                if (!doc_.json_mode && *version == kLegacyJsonScenarioFormat)
                {
                    error_at("format-version", verNode,
                             "vehicle_sil_scenario is " + std::to_string(*version) +
                                 ", but YAML scenarios require format " + std::to_string(kScenarioFormat) +
                                 ": inspect with python3 -m vehicle_sil_control migrate-check <file> "
                                 "(set PYTHONPATH=<tools>/python with PyYAML in prebuilt tools) before updating the format "
                                 "version (legacy JSON format 1 remains supported for .json files)");
                }
                else
                {
                    error_at("format-version", verNode,
                             "vehicle_sil_scenario is " + std::to_string(*version) +
                                 ", but this vehicle_sil_launch reads format " + std::to_string(kScenarioFormat) +
                                 " only: use the vehicle-sil that the file was written for");
                }
                out.has_cases = (root->find_entry("cases") != nullptr);
                out.aborted = true;
                return out;
            }
        }
    }

    emit_non_fatal_contract_errors(doc_, findings_);

    std::set<std::string> seen;
    for (const config::detail::YamlMapEntry& entry : root->mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            if (key == "cases")
            {
                out.cases_incomplete = true;
            }
            else if (key == "params")
            {
                out.params_incomplete = true;
            }
            continue; // yaml-duplicate-key already emitted
        }
        const config::detail::YamlNode& child = *entry.value;
        if (key == "params")
        {
            out.params_node = &child;
        }
        else if (key == "only")
        {
            out.only_node = &child;
        }
        else if (key == "cases")
        {
            out.cases_node = &child;
            out.has_cases = true;
        }
        else if (key == "codecs")
        {
            out.codecs_node = &child;
        }
        else if (key == "vehicle_sil_scenario")
        {
            if (!doc_.has_contract_error_at(child) && !child.as_int64())
            {
                error_at("format-version", child,
                         "vehicle_sil_scenario must be the format version " + std::to_string(kScenarioFormat) +
                             ", not " + config::detail::shown_yaml_value(child) + ": write vehicle_sil_scenario: " +
                             std::to_string(kScenarioFormat));
            }
        }
        else if (key == "name")
        {
            if (doc_.has_contract_error_at(child))
            {
                continue;
            }
            if (!child.is_string())
            {
                error_at("value", child,
                         "name must be a text (what the scenario is about), not " +
                             config::detail::shown_yaml_value(child));
            }
            else
            {
                out.name = child.string_value;
            }
        }
        else if (key == "samples")
        {
            if (doc_.has_contract_error_at(child))
            {
                continue;
            }
            const std::string_view word = child.is_string() ? std::string_view(child.string_value) : std::string_view{};
            if (word == scenario_samples_name(ScenarioSamples::EveryStep))
            {
                out.samples = ScenarioSamples::EveryStep;
            }
            else if (word == scenario_samples_name(ScenarioSamples::AsSent))
            {
                out.samples = ScenarioSamples::AsSent;
            }
            else
            {
                error_at("value", child,
                         "samples must be every_step or as_sent, not " + config::detail::shown_yaml_value(child) +
                             ": every_step (the default) makes the ECUs whose values the scenario reads send them "
                             "after every step of theirs; as_sent takes the values as often as each ECU sends them");
            }
        }
        else if (key == "steps")
        {
            out.steps_node = &child;
        }
        else if (key == "inputs")
        {
            out.inputs_node = &child;
        }
        else if (key == "end_ms")
        {
            out.end_ms_node = &child;
            out.end_ms = read_header_millis(child, "end_ms", 0, "the virtual time when the scenario ends in milliseconds");
        }
        else if (key == "faults")
        {
            out.faults_node = &child;
            out.faults_entry = &entry;
        }
        else
        {
            unknown_key(entry, "", kTopKeys);
        }
    }
    if (!out.has_version)
    {
        error("missing-key", 0,
              "the file has no vehicle_sil_scenario (the format version): add vehicle_sil_scenario: " +
                  std::to_string(kScenarioFormat));
    }
    out.has_steps = out.steps_node != nullptr;
    if (!out.has_steps)
    {
        error("missing-key", 0,
              "the file has no steps: add steps, a list of what to do in order (set, ramp, wave, dither, wait_until, "
              "expect)");
    }
    if (out.cases_node != nullptr)
    {
        read_cases(*out.cases_node, out);
    }
    out.has_top_level_errors =
        !out.has_version || !out.has_steps ||
        std::any_of(findings_.begin(), findings_.end(),
                    [](const config::Finding& f) { return f.severity == config::Severity::Error; });
    return out;
}

CaseSelection resolve_case_selection(const ParsedDeclaration& decl, const ScenarioContext& context, ScenarioRead& out)
{
    CaseSelection result;
    if (decl.cases_node != nullptr)
    {
        if (decl.cases.empty() || (decl.cases_incomplete && !context.case_name && context.params_for_many))
        {
            result.skip_reading = true;
            out.params_incomplete = true;
            return result;
        }
        if (!context.case_name)
        {
            out.usage_errors.push_back(config::Finding{
                config::Severity::Error, "usage",
                "the scenario defines cases, and a check or a run is of one of them: give --case <name> with one of " +
                    config::detail::join(out.cases) + " (none of them is the default)",
                0, "", ""});
            result.skip_reading = true;
            out.params_incomplete = true;
            return result;
        }
        const auto it = std::find_if(decl.cases.begin(), decl.cases.end(),
                                     [&context](const CaseDef& c) { return c.name == *context.case_name; });
        if (it == decl.cases.end())
        {
            const std::string guess = config::detail::closest(*context.case_name, out.cases);
            const std::string caseRef = context.case_request_file.empty()
                                            ? "--case " + *context.case_name
                                            : "case " + *context.case_name + " in " + context.case_request_file;
            out.usage_errors.push_back(config::Finding{
                config::Severity::Error, "usage",
                caseRef + ": the scenario has no case with this name" +
                    (guess.empty() ? "" : " (did you mean '" + guess + "'?)") + "; its cases are " +
                    config::detail::join(out.cases) +
                    (decl.has_top_level_errors
                         ? "; the file has errors too, which a check with one of these cases reports"
                         : ""),
                0, "", ""});
            result.skip_reading = true;
            out.params_incomplete = true;
            return result;
        }
        out.case_name = it->name;
        result.chosen_case = &*it;
        return result;
    }
    if (context.case_name && !decl.has_top_level_errors)
    {
        const std::string caseRef = context.case_request_file.empty()
                                        ? "--case " + *context.case_name
                                        : "case " + *context.case_name + " in " + context.case_request_file;
        const std::string leaveOut = context.case_request_file.empty()
                                         ? "leave --case out"
                                         : "remove case from " + context.case_request_file;
        out.usage_errors.push_back(config::Finding{
            config::Severity::Error, "usage",
            caseRef + ": the scenario has no cases: " + leaveOut + ", or add cases to the scenario",
            0, "", ""});
        result.skip_reading = true;
        out.params_incomplete = true;
    }
    return result;
}

void resolve_only_and_case(const ParsedYamlDoc& doc, const ParsedDeclaration& decl, const CaseDef* chosen_case,
                           const ScenarioContext& context, ScenarioRead& out, bool standalone)
{
    const auto variant_error = [&out](std::size_t line, std::string message) {
        out.findings.push_back(config::Finding{config::Severity::Error, "scenario-variant", std::move(message), line, "", ""});
    };
    std::optional<std::vector<std::string>> scenarioOnly;
    const std::size_t scenarioOnlyLine = decl.only_node != nullptr ? decl.only_node->location.line : 0;
    if (decl.only_node != nullptr)
    {
        scenarioOnly = DeclarationReader(doc, out.findings).read_only_list(*decl.only_node, "");
    }
    out.case_details.clear();
    out.case_details.reserve(decl.cases.size());
    for (const CaseDef& c : decl.cases)
    {
        ScenarioCaseDetail detail;
        detail.name = c.name;
        if (scenarioOnly && c.only)
        {
            std::vector<std::string> inter;
            for (const std::string& v : *scenarioOnly)
            {
                if (std::find(c.only->begin(), c.only->end(), v) != c.only->end())
                {
                    inter.push_back(v);
                }
            }
            detail.only = std::move(inter);
        }
        else if (c.only)
        {
            detail.only = c.only;
        }
        else if (scenarioOnly)
        {
            detail.only = scenarioOnly;
        }
        out.case_details.push_back(std::move(detail));
    }
    const bool hasCaseOnly = chosen_case != nullptr && chosen_case->only.has_value();
    if (!scenarioOnly && !hasCaseOnly)
    {
        bool anyOtherOnly = false;
        for (const CaseDef& c : decl.cases)
        {
            if (c.only)
            {
                anyOtherOnly = true;
                break;
            }
        }
        if (!anyOtherOnly)
        {
            return;
        }
    }
    if (!standalone)
    {
        if (context.variants.empty())
        {
            if (scenarioOnly)
            {
                out.only = scenarioOnly;
                variant_error(scenarioOnlyLine,
                              "only names " + config::detail::join(*scenarioOnly) +
                                  ", but the configuration defines no variants: remove only, or add variants to the "
                                  "configuration (docs/simulation-config.md)");
            }
            for (const CaseDef& c : decl.cases)
            {
                if (c.only)
                {
                    if (!out.only && chosen_case == &c)
                    {
                        out.only = c.only;
                    }
                    variant_error(c.only_line,
                                  "case '" + c.name + "': only names " + config::detail::join(*c.only) +
                                      ", but the configuration defines no variants: remove only, or add variants to the "
                                      "configuration (docs/simulation-config.md)");
                }
            }
            return;
        }
        if (scenarioOnly)
        {
            for (const std::string& name : *scenarioOnly)
            {
                if (std::find(context.variants.begin(), context.variants.end(), name) == context.variants.end())
                {
                    const std::string guess = config::detail::closest(name, context.variants);
                    variant_error(scenarioOnlyLine,
                                  "only names the variant '" + name + "', which the configuration does not define" +
                                      (guess.empty() ? "" : " (did you mean '" + guess + "'?)") + "; its variants are " +
                                      config::detail::join(context.variants));
                }
            }
        }
        for (const CaseDef& c : decl.cases)
        {
            if (c.only)
            {
                for (const std::string& name : *c.only)
                {
                    if (std::find(context.variants.begin(), context.variants.end(), name) == context.variants.end())
                    {
                        const std::string guess = config::detail::closest(name, context.variants);
                        variant_error(c.only_line,
                                      "case '" + c.name + "': only names the variant '" + name +
                                          "', which the configuration does not define" +
                                          (guess.empty() ? "" : " (did you mean '" + guess + "'?)") + "; its variants are " +
                                          config::detail::join(context.variants));
                    }
                }
            }
        }
    }
    std::optional<std::vector<std::string>> effectiveOnly;
    std::size_t effectiveLine = scenarioOnlyLine;
    if (scenarioOnly && hasCaseOnly)
    {
        std::vector<std::string> inter;
        for (const std::string& v : *scenarioOnly)
        {
            if (std::find(chosen_case->only->begin(), chosen_case->only->end(), v) != chosen_case->only->end())
            {
                inter.push_back(v);
            }
        }
        if (inter.empty())
        {
            out.only = std::vector<std::string>{};
            variant_error(chosen_case->only_line,
                          "case '" + chosen_case->name + "': its only (" + config::detail::join(*chosen_case->only) +
                              ") and the scenario's only (" + config::detail::join(*scenarioOnly) +
                              ") have no variant in common: add a shared variant or widen one of them");
            return;
        }
        effectiveOnly = std::move(inter);
        effectiveLine = chosen_case->only_line;
    }
    else if (hasCaseOnly)
    {
        effectiveOnly = chosen_case->only;
        effectiveLine = chosen_case->only_line;
    }
    else if (scenarioOnly)
    {
        effectiveOnly = scenarioOnly;
        effectiveLine = scenarioOnlyLine;
    }
    if (!effectiveOnly)
    {
        return;
    }
    out.only = effectiveOnly;
    if (!context.variant.empty() &&
        std::find(effectiveOnly->begin(), effectiveOnly->end(), context.variant) == effectiveOnly->end())
    {
        std::vector<std::string> options;
        for (const std::string& name : *effectiveOnly)
        {
            options.push_back("--variant " + name);
        }
        if (hasCaseOnly)
        {
            variant_error(effectiveLine,
                          (scenarioOnly ? "case '" + chosen_case->name + "' with the scenario's only"
                                        : "case '" + chosen_case->name + "'") +
                              " is only for the variant" + std::string(effectiveOnly->size() == 1 ? " " : "s ") +
                              config::detail::join(*effectiveOnly) + " (its only), not for " + context.variant +
                              ": run it with " + config::detail::or_list(options) + ", or add " + context.variant +
                              " to only");
        }
        else
        {
            variant_error(effectiveLine,
                          "the scenario is only for the variant" + std::string(effectiveOnly->size() == 1 ? " " : "s ") +
                              config::detail::join(*effectiveOnly) + " (its only), not for " + context.variant +
                              ": run it with " + config::detail::or_list(options) + ", or add " + context.variant +
                              " to only");
        }
        out.not_for_variant = true;
    }
}

} // namespace vehicle_sil::scenario::reader

namespace vehicle_sil::scenario {

ScenarioDeclaration read_scenario_declaration(std::string_view text, config::ConfigInputFormat format)
{
    if (auto* counters = detail::active_read_counters())
    {
        ++counters->declaration_reads;
    }
    ScenarioDeclaration out;
    std::unique_ptr<reader::ParsedYamlDoc> doc;
    if (!reader::parse_contract_document(text, format, /*is_template=*/false, doc, out.findings))
    {
        out.incomplete = true;
        return out;
    }
    reader::DeclarationReader declReader(*doc, out.findings);
    reader::ParsedDeclaration decl = declReader.read_header();
    out.name = std::move(decl.name);
    out.has_cases = decl.has_cases;
    out.cases = std::move(decl.case_names);
    out.cases_incomplete = decl.cases_incomplete;
    out.params_incomplete = decl.params_incomplete;
    if (!decl.aborted && decl.params_node != nullptr)
    {
        bool paramsError = false;
        out.root_params = declReader.read_root_params(decl.params_node, paramsError);
        out.params_incomplete = out.params_incomplete || paramsError;
    }
    out.incomplete = decl.aborted || out.cases_incomplete || out.params_incomplete;
    return out;
}

} // namespace vehicle_sil::scenario
