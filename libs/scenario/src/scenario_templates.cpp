// SPDX-License-Identifier: MIT
//
// The scenario's reader (scenario_reader.hpp): parameterized step templates, scoped path
// resolution, lexical parameter binding, and unified step-AST / metadata traversal.
#include "scenario_reader.hpp"

#include <algorithm>
#include <cctype>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario::reader {

namespace {

std::string summarize_template_error(const std::vector<config::Finding>& findings, std::size_t from)
{
    for (std::size_t i = from; i < findings.size(); ++i)
    {
        if (findings[i].severity == config::Severity::Error)
        {
            const config::Finding& f = findings[i];
            std::string out = "is invalid (";
            if (!f.code.empty())
            {
                out += f.code;
                if (f.line > 0)
                {
                    out += " at line " + std::to_string(f.line);
                }
                out += ": ";
            }
            out += f.message + ")";
            return out;
        }
    }
    return "is invalid";
}

config::ConfigInputFormat template_input_format(std::string_view normalized_rel)
{
    const auto dot = normalized_rel.rfind('.');
    if (dot != std::string_view::npos)
    {
        std::string ext(normalized_rel.substr(dot));
        for (char& c : ext)
        {
            c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        }
        if (ext == ".yaml" || ext == ".yml")
        {
            return config::ConfigInputFormat::Yaml;
        }
        if (ext == ".json")
        {
            return config::ConfigInputFormat::Json;
        }
    }
    return config::ConfigInputFormat::Auto;
}

} // namespace

std::optional<std::string> resolve_scoped_path(const std::string& dir_rel, const std::string& raw,
                                               std::string& normalized_out, bool is_template)
{
    static const std::string kOnlyBelow = "a scenario reads only files in its own directory and below it";
    const std::string example = is_template ? "templates/power_on.yaml" : "traces/drive.csv";
    const std::string what = is_template ? "the template file" : "the CSV file";
    if (raw.empty())
    {
        return "is empty: give the path of " + what + " from the scenario file's directory (" + example + ")";
    }
    for (const char c : raw)
    {
        const auto uc = static_cast<unsigned char>(c);
        if (uc < 0x20 || uc == 0x7F)
        {
            return "has a control character: write a valid file path (" + example + ")";
        }
    }
    if (raw.find('\\') != std::string::npos)
    {
        return "has '\\': write '/' between directories (" + example + "), which every OS reads";
    }
    if (raw.front() == '/' ||
        (raw.size() >= 2 && raw[1] == ':' && std::isalpha(static_cast<unsigned char>(raw[0])) != 0))
    {
        return "is an absolute path: give the path from the scenario file's directory (" + example + "); " + kOnlyBelow;
    }

    std::vector<std::string> parts;
    if (!dir_rel.empty())
    {
        for (std::size_t at = 0; at <= dir_rel.size();)
        {
            const std::size_t end = std::min(dir_rel.find('/', at), dir_rel.size());
            if (end > at)
            {
                parts.push_back(dir_rel.substr(at, end - at));
            }
            at = end + 1;
        }
    }

    bool lastWasDir = false;
    for (std::size_t at = 0; at <= raw.size();)
    {
        const std::size_t end = std::min(raw.find('/', at), raw.size());
        const std::string_view seg(raw.data() + at, end - at);
        if (seg.empty())
        {
            return "is not a valid file path: write '/' between directory names without '//' or trailing '/'";
        }
        if (seg == ".")
        {
            lastWasDir = true;
        }
        else if (seg == "..")
        {
            if (dir_rel.empty() || parts.empty())
            {
                return "goes up a directory (..): " + kOnlyBelow + "; put the file there";
            }
            parts.pop_back();
            lastWasDir = true;
        }
        else
        {
            parts.emplace_back(seg);
            lastWasDir = false;
        }
        at = end + 1;
    }
    if (parts.empty() || lastWasDir)
    {
        return "must name a file, not a directory (" + example + ")";
    }

    normalized_out.clear();
    for (std::size_t i = 0; i < parts.size(); ++i)
    {
        if (i > 0)
        {
            normalized_out += '/';
        }
        normalized_out += parts[i];
    }
    return std::nullopt;
}

std::string Reader::shown_path_for(const std::string& normalized_rel) const
{
    if (scenario_dir_prefix_.empty())
    {
        return normalized_rel;
    }
    if (scenario_dir_prefix_ == "/")
    {
        return "/" + normalized_rel;
    }
    return scenario_dir_prefix_ + "/" + normalized_rel;
}

bool Reader::validate_and_report_param(config::ParamValue& val, ParamType type, std::size_t line,
                                       std::string_view label)
{
    std::string message;
    if (!validate_param_value(val, type, label, message))
    {
        error("scenario-param", line, std::move(message));
        return false;
    }
    return true;
}

bool Reader::parse_template_parameters(const YamlNode& node, std::vector<ParameterDef>& out)
{
    if (!node.is_mapping())
    {
        error_at("value", node,
                 "parameters must be a mapping of parameter names to definitions ({ timeout_ms: { type: integer, "
                 "default: 1000 } }), not " +
                     shown_value(node));
        return false;
    }
    bool ok = true;
    std::set<std::string> seenParams;
    for (const YamlMapEntry& paramEntry : node.mapping_entries)
    {
        const std::string& paramName = paramEntry.key;
        const std::size_t line = paramEntry.key_location.line;
        if (!seenParams.insert(paramName).second)
        {
            ok = false;
            continue; // yaml-duplicate-key already emitted
        }
        if (!config::is_param_name(paramName))
        {
            error_at("value", paramEntry,
                     "parameters: '" + paramName +
                         "' cannot be a parameter's name: use letters, digits and _ (not a digit first), as a "
                         "scenario writes it in ${...}");
            ok = false;
            continue;
        }
        const YamlNode& child = *paramEntry.value;
        if (!child.is_mapping() || child.mapping_entries.empty())
        {
            error_at("value", child,
                     "parameter '" + paramName + "' must be a mapping with type (" +
                         config::detail::join(kParameterTypes) + "), not " +
                         (child.is_mapping() ? std::string("an empty mapping") : shown_value(child)));
            ok = false;
            continue;
        }
        ParameterDef def;
        def.name = paramName;
        def.line = line;
        bool hasType = false;
        bool typeOk = false;
        const YamlNode* defaultNode = nullptr;
        const YamlNode* valuesNode = nullptr;
        std::set<std::string> seenKeys;
        for (const YamlMapEntry& partEntry : child.mapping_entries)
        {
            const std::string& key = partEntry.key;
            if (!seenKeys.insert(key).second)
            {
                ok = false;
                continue; // yaml-duplicate-key already emitted
            }
            const YamlNode& part = *partEntry.value;
            if (key == "type")
            {
                hasType = true;
                if (has_contract_error_at(part))
                {
                    ok = false;
                    continue;
                }
                if (!part.is_string())
                {
                    error_at("value", part,
                             "type of parameter '" + paramName + "' must be one of " +
                                 config::detail::join(kParameterTypes) + ", not " + shown_value(part));
                    ok = false;
                }
                else
                {
                    const std::string& t = part.string_value;
                    if (t == "integer")
                    {
                        def.type = ParamType::Integer;
                        typeOk = true;
                    }
                    else if (t == "number")
                    {
                        def.type = ParamType::Number;
                        typeOk = true;
                    }
                    else if (t == "boolean")
                    {
                        def.type = ParamType::Boolean;
                        typeOk = true;
                    }
                    else if (t == "string")
                    {
                        def.type = ParamType::String;
                        typeOk = true;
                    }
                    else
                    {
                        error_at("value", part,
                                 "type of parameter '" + paramName + "' must be one of " +
                                     config::detail::join(kParameterTypes) + ", not " + shown_value(part));
                        ok = false;
                    }
                }
            }
            else if (key == "default")
            {
                defaultNode = &part;
            }
            else if (key == "values")
            {
                valuesNode = &part;
            }
            else if (key == "description")
            {
                if (has_contract_error_at(part))
                {
                    ok = false;
                    continue;
                }
                if (!part.is_string())
                {
                    const bool scalarNonNull = !part.is_null() && !part.is_sequence() && !part.is_mapping();
                    error_at("value", part,
                             "description of parameter '" + paramName + "' must be a text, not " + shown_value(part) +
                                 (scalarNonNull ? ": put numbers, booleans, and null in quotes (\"" +
                                                      (part.raw.empty() ? text_of(part) : part.raw) + "\")"
                                                : ""));
                    ok = false;
                }
                else
                {
                    def.description = part.string_value;
                }
            }
            else
            {
                unknown_key(partEntry, "parameter '" + paramName + "': ", kParameterDefKeys);
                ok = false;
            }
        }
        if (!hasType)
        {
            error("missing-key", line,
                  "parameter '" + paramName + "' needs type (" + config::detail::join(kParameterTypes) + ")");
            ok = false;
        }
        if (!typeOk)
        {
            continue;
        }
        bool valuesOk = true;
        if (valuesNode != nullptr)
        {
            if (!valuesNode->is_sequence() || valuesNode->sequence_items.empty())
            {
                error_at("value", *valuesNode,
                         "values of parameter '" + paramName + "' must be a non-empty list, not " +
                             (valuesNode->is_sequence() ? std::string("an empty list") : shown_value(*valuesNode)));
                valuesOk = false;
                ok = false;
            }
            else
            {
                for (const auto& itemPtr : valuesNode->sequence_items)
                {
                    const YamlNode& item = *itemPtr;
                    const std::size_t itemLine = item.location.line;
                    if (has_contract_error_at(item))
                    {
                        valuesOk = false;
                        ok = false;
                        continue;
                    }
                    if (item.is_null() || item.is_sequence() || item.is_mapping())
                    {
                        error_at("value", item,
                                 "each item in values of parameter '" + paramName + "' must be a scalar, not " +
                                     shown_value(item));
                        valuesOk = false;
                        ok = false;
                        continue;
                    }
                    if (item.is_string() && item.string_value.find("${") != std::string::npos)
                    {
                        error_at("scenario-param", item,
                                 "values of parameter '" + paramName +
                                     "' cannot use another parameter (${...}): write the value out");
                        valuesOk = false;
                        ok = false;
                        continue;
                    }
                    config::ParamValue pv;
                    std::string errCode;
                    std::string errMsg;
                    if (!config::detail::param_value_from_yaml(item, paramName, config::ParamSource::TemplateDefault,
                                                               itemLine, /*forbid_param_refs=*/false, pv, errCode,
                                                               errMsg, "values of parameter "))
                    {
                        error_at(std::move(errCode), item, std::move(errMsg));
                        valuesOk = false;
                        ok = false;
                        continue;
                    }
                    if (!validate_and_report_param(pv, def.type, itemLine,
                                                   "item in values of parameter '" + paramName + "'"))
                    {
                        valuesOk = false;
                        ok = false;
                        continue;
                    }
                    def.allowed_values.push_back(std::move(pv));
                }
            }
        }
        if (defaultNode != nullptr)
        {
            const std::size_t defLine = defaultNode->location.line;
            if (has_contract_error_at(*defaultNode))
            {
                ok = false;
            }
            else if (defaultNode->is_null() || defaultNode->is_sequence() || defaultNode->is_mapping())
            {
                error_at("value", *defaultNode,
                         "default of parameter '" + paramName + "' must be a scalar, not " + shown_value(*defaultNode));
                ok = false;
            }
            else if (defaultNode->is_string() && defaultNode->string_value.find("${") != std::string::npos)
            {
                error_at("scenario-param", *defaultNode,
                         "default of parameter '" + paramName +
                             "' cannot use another parameter (${...}): write the value out");
                ok = false;
            }
            else
            {
                config::ParamValue pv;
                std::string errCode;
                std::string errMsg;
                if (!config::detail::param_value_from_yaml(*defaultNode, paramName, config::ParamSource::TemplateDefault,
                                                           defLine, /*forbid_param_refs=*/false, pv, errCode, errMsg,
                                                           "default of parameter "))
                {
                    error_at(std::move(errCode), *defaultNode, std::move(errMsg));
                    ok = false;
                }
                else if (!validate_and_report_param(pv, def.type, defLine, "default of parameter '" + paramName + "'"))
                {
                    ok = false;
                }
                else if (valuesOk && !def.allowed_values.empty() &&
                         std::none_of(def.allowed_values.begin(), def.allowed_values.end(),
                                      [&](const config::ParamValue& allowed) {
                                          return param_values_equal(def.type, pv, allowed);
                                      }))
                {
                    error_at("scenario-param", *defaultNode,
                             "default of parameter '" + paramName + "' is not one of its allowed values");
                    ok = false;
                }
                else
                {
                    def.default_value = std::move(pv);
                }
            }
        }
        out.push_back(std::move(def));
    }
    return ok;
}

const CachedTemplate* Reader::load_template(const std::string& normalized_rel, std::size_t call_line,
                                            const SourceFrame* call_frame)
{
    if (const auto it = cache_.templates.find(normalized_rel); it != cache_.templates.end())
    {
        if (!it->second.read_error.empty())
        {
            error("scenario-template-file", call_line, "template '" + normalized_rel + "' " + it->second.read_error);
            return nullptr;
        }
        if (!it->second.valid)
        {
            const std::string summary =
                it->second.invalid_summary.empty() ? std::string("is invalid") : it->second.invalid_summary;
            error("scenario-template-file", call_line, "template '" + normalized_rel + "' " + summary);
            return nullptr;
        }
        return &it->second;
    }

    CachedTemplate& tpl = cache_.templates[normalized_rel];
    tpl.shown_file = shown_path_for(normalized_rel);
    const auto slash = normalized_rel.rfind('/');
    tpl.dir_rel = slash == std::string::npos ? std::string{} : normalized_rel.substr(0, slash);

    const auto& readerFn = context_.read_template ? context_.read_template : context_.read_file;
    if (!readerFn)
    {
        tpl.read_error =
            "cannot be read here: templates are read with the scenario file (check --scenario, run --scenario)";
        error("scenario-template-file", call_line, "template '" + normalized_rel + "' " + tpl.read_error);
        return nullptr;
    }
    if (auto* counters = detail::active_read_counters())
    {
        ++counters->template_reads;
    }
    const auto bytes = readerFn(normalized_rel, tpl.read_error);
    if (!bytes)
    {
        if (tpl.read_error.empty())
        {
            tpl.read_error = "could not be read";
        }
        error("scenario-template-file", call_line, "template '" + normalized_rel + "' " + tpl.read_error);
        return nullptr;
    }
    const bool pushedCallFrame = call_frame != nullptr;
    if (pushedCallFrame)
    {
        scopes_.active_templates.push_back(*call_frame);
    }
    ScopeGuard popCallFrame([this, pushedCallFrame]() {
        if (pushedCallFrame)
        {
            scopes_.active_templates.pop_back();
        }
    });
    const std::size_t loadFindingsStart = findings_.size();
    if (!parse_contract_document(*bytes, template_input_format(normalized_rel), /*is_template=*/true, tpl.doc,
                                 findings_, tpl.shown_file, scopes_.active_templates))
    {
        tpl.invalid_summary = summarize_template_error(findings_, loadFindingsStart);
        return nullptr;
    }

    const std::size_t findingsBefore = findings_.size();
    scopes_.frames.push_back(EvalScope{tpl.doc.get(), tpl.shown_file, tpl.dir_rel});
    ScopeGuard popValidationScope([this]() { scopes_.frames.pop_back(); });

    const YamlNode* root = doc().root();
    if (root == nullptr || !root->is_mapping())
    {
        if (root != nullptr)
        {
            error_at("not-a-template", *root,
                     "the file is not a scenario template: it must be a mapping with vehicle_sil_scenario_template: " +
                         std::to_string(kScenarioTemplateFormat) + " and steps");
        }
        else
        {
            error("not-a-template", 0,
                  "the file is not a scenario template: it must be a mapping with vehicle_sil_scenario_template: " +
                      std::to_string(kScenarioTemplateFormat) + " and steps");
        }
        tpl.invalid_summary = summarize_template_error(findings_, findingsBefore);
        return nullptr;
    }

    // Check format version / runnable-scenario mismatch BEFORE emitting non-fatal field contract
    // errors so a legacy v1 YAML template aborts cleanly with migration guidance.
    const YamlMapEntry* versionEntry = root->find_entry("vehicle_sil_scenario_template");
    const YamlMapEntry* scenarioEntry = root->find_entry("vehicle_sil_scenario");
    if (scenarioEntry != nullptr && versionEntry == nullptr)
    {
        error_at("not-a-template", *root,
                 "this file is a runnable scenario (vehicle_sil_scenario), not a scenario template: put shared steps "
                 "in a file with vehicle_sil_scenario_template: " +
                     std::to_string(kScenarioTemplateFormat));
        tpl.invalid_summary = summarize_template_error(findings_, findingsBefore);
        return nullptr;
    }
    bool hasVersion = false;
    if (versionEntry != nullptr)
    {
        hasVersion = true;
        const YamlNode& verNode = *versionEntry->value;
        if (const std::optional<std::int64_t> version = verNode.as_int64())
        {
            const bool accepted =
                *version == kScenarioTemplateFormat || (doc().json_mode && *version == kLegacyJsonScenarioTemplateFormat);
            if (!accepted)
            {
                if (!doc().json_mode && *version == kLegacyJsonScenarioTemplateFormat)
                {
                    error_at("format-version", verNode,
                             "vehicle_sil_scenario_template is " + std::to_string(*version) +
                                 ", but YAML scenario templates require format " +
                                 std::to_string(kScenarioTemplateFormat) +
                                 ": inspect with python3 -m vehicle_sil_control migrate-check <file> "
                                 "(set PYTHONPATH=<tools>/python with PyYAML in prebuilt tools) before updating the format "
                                 "version (legacy JSON format 1 remains supported for .json files)");
                }
                else
                {
                    error_at("format-version", verNode,
                             "vehicle_sil_scenario_template is " + std::to_string(*version) +
                                 ", but this vehicle_sil_launch reads format " +
                                 std::to_string(kScenarioTemplateFormat) +
                                 " only: use the vehicle-sil that the file was written for");
                }
                tpl.invalid_summary = summarize_template_error(findings_, findingsBefore);
                return nullptr;
            }
        }
    }

    emit_non_fatal_contract_errors(doc(), findings_, tpl.shown_file, scopes_.active_templates);

    const YamlNode* paramsNode = nullptr;
    const YamlNode* stepsNode = nullptr;
    std::set<std::string> seen;
    for (const YamlMapEntry& entry : root->mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const YamlNode& child = *entry.value;
        if (key == "vehicle_sil_scenario_template")
        {
            if (!has_contract_error_at(child) && !child.as_int64())
            {
                error_at("format-version", child,
                         "vehicle_sil_scenario_template must be the format version " +
                             std::to_string(kScenarioTemplateFormat) + ", not " + shown_value(child) +
                             ": write vehicle_sil_scenario_template: " + std::to_string(kScenarioTemplateFormat));
            }
        }
        else if (key == "name")
        {
            if (!has_contract_error_at(child) && !child.is_string())
            {
                error_at("value", child,
                         "name must be a text (what the template is about), not " + shown_value(child));
            }
        }
        else if (key == "parameters")
        {
            paramsNode = &child;
        }
        else if (key == "steps")
        {
            stepsNode = &child;
        }
        else
        {
            unknown_key(entry, "", kTemplateTopKeys);
        }
    }

    if (!hasVersion)
    {
        error("missing-key", 0,
              "the template file has no vehicle_sil_scenario_template (the format version): add "
              "vehicle_sil_scenario_template: " +
                  std::to_string(kScenarioTemplateFormat));
    }
    if (paramsNode != nullptr)
    {
        parse_template_parameters(*paramsNode, tpl.parameters);
    }
    if (stepsNode == nullptr)
    {
        error("missing-key", 0, "the template file has no steps: add steps, a list of what to do in order");
    }
    else if (!stepsNode->is_sequence() || stepsNode->sequence_items.empty())
    {
        error_at("value", *stepsNode,
                 "steps must be a list with at least one step (- set: ..., - expect: ...), not " +
                     (stepsNode->is_sequence() ? std::string("an empty list") : shown_value(*stepsNode)));
    }
    else
    {
        tpl.steps_node = stepsNode;
    }

    const bool hasErrors = std::any_of(findings_.begin() + static_cast<std::ptrdiff_t>(findingsBefore), findings_.end(),
                                       [](const config::Finding& f) { return f.severity == config::Severity::Error; });
    tpl.valid = !hasErrors;
    if (!tpl.valid)
    {
        tpl.invalid_summary = summarize_template_error(findings_, findingsBefore);
    }
    return tpl.valid ? &tpl : nullptr;
}

bool Reader::read_template_call_params(const YamlNode* params_node, const CachedTemplate& tpl, std::size_t call_line,
                                       std::vector<Known>& callee_params, std::vector<SourceParam>& frame_params)
{
    bool ok = true;
    struct PassedArg
    {
        config::ParamValue value;
        std::optional<std::string> root_param{};
    };
    std::map<std::string, PassedArg> passed;
    std::set<std::string> mentioned;
    if (params_node != nullptr)
    {
        if (!params_node->is_mapping())
        {
            error_at("value", *params_node,
                     "params must be a mapping of parameter names to values, not " + shown_value(*params_node));
            return false;
        }
        std::vector<std::string> declaredNames;
        declaredNames.reserve(tpl.parameters.size());
        for (const ParameterDef& def : tpl.parameters)
        {
            declaredNames.push_back(def.name);
        }
        std::set<std::string> seen;
        for (const YamlMapEntry& entry : params_node->mapping_entries)
        {
            const std::string& argName = entry.key;
            const std::size_t line = entry.key_location.line;
            if (!seen.insert(argName).second)
            {
                ok = false;
                continue; // yaml-duplicate-key already emitted
            }
            if (!config::is_param_name(argName))
            {
                error_at("value", entry,
                         "params: '" + argName +
                             "' cannot be a parameter's name: use letters, digits and _ (not a digit first), as a "
                             "scenario writes it in ${...}");
                ok = false;
                continue;
            }
            const auto defIt = std::find_if(tpl.parameters.begin(), tpl.parameters.end(),
                                            [&](const ParameterDef& d) { return d.name == argName; });
            if (defIt == tpl.parameters.end())
            {
                const std::string guess = config::detail::closest(argName, declaredNames);
                error_at("scenario-param", entry,
                         "unknown template parameter '" + argName + "'" +
                             (guess.empty() ? "" : " (did you mean '" + guess + "'?)") +
                             (declaredNames.empty() ? ": the template declares no parameters"
                                                    : ": its parameters are " + config::detail::join(declaredNames)));
                ok = false;
                continue;
            }
            mentioned.insert(argName);
            const YamlNode& child = *entry.value;
            if (has_contract_error_at(child))
            {
                ok = false;
                continue;
            }
            if (child.is_null() || child.is_sequence() || child.is_mapping())
            {
                error_at("value", child,
                         "params: " + argName + " must be one value (a number, true or false, or a text), not " +
                             shown_value(child));
                ok = false;
                continue;
            }

            config::ParamValue val;
            val.name = argName;
            val.source = config::ParamSource::TemplateCall;
            val.line = line;
            std::optional<std::string> forwardedRoot;

            if (child.is_string() && child.string_value.find("${") != std::string::npos)
            {
                const std::string& rawText = child.string_value;
                std::string refName;
                if (is_whole_param_ref(rawText, refName))
                {
                    const auto known = std::find_if(scope().params.begin(), scope().params.end(),
                                                    [&](const Known& k) { return k.value.name == refName; });
                    if (known == scope().params.end())
                    {
                        report_undefined_param(refName, line);
                        if (scopes_.is_root())
                        {
                            record_template_param_constraint(refName, *defIt, line, true);
                        }
                        ok = false;
                        continue;
                    }
                    known->used = true;
                    forwardedRoot = known->root_param;
                    if (forwardedRoot)
                    {
                        record_template_param_constraint(*forwardedRoot, *defIt, line, true);
                    }
                    // Forward the resolved typed value directly without re-parsing text as YAML.
                    val = known->value;
                    val.name = argName;
                    val.source = config::ParamSource::TemplateCall;
                    val.line = line;
                }
                else if (defIt->type != ParamType::String)
                {
                    error_at("scenario-param", child,
                             "'" + rawText + "': parameter '" + argName + "' has type " +
                                 param_type_name(defIt->type) +
                                 ", so a parameter reference must be the whole value (${name}), not part of a text");
                    ok = false;
                    continue;
                }
                else
                {
                    std::string interpolated;
                    if (!resolve_interpolated_string_text(rawText, line, interpolated))
                    {
                        ok = false;
                        continue;
                    }
                    val.kind = config::ParamValueKind::String;
                    val.text = std::move(interpolated);
                    val.quoted = true;
                    val.from_cli = false;
                }
            }
            else
            {
                std::string errCode;
                std::string errMsg;
                if (!config::detail::param_value_from_yaml(child, argName, config::ParamSource::TemplateCall, line,
                                                           /*forbid_param_refs=*/false, val, errCode, errMsg,
                                                           "params: "))
                {
                    error_at(std::move(errCode), child, std::move(errMsg));
                    ok = false;
                    continue;
                }
            }

            if (!validate_and_report_param(val, defIt->type, line, "parameter '" + argName + "'"))
            {
                ok = false;
                continue;
            }
            if (!defIt->allowed_values.empty() &&
                std::none_of(defIt->allowed_values.begin(), defIt->allowed_values.end(),
                             [&](const config::ParamValue& allowed) {
                                 return param_values_equal(defIt->type, val, allowed);
                             }))
            {
                std::vector<std::string> shownAllowed;
                shownAllowed.reserve(defIt->allowed_values.size());
                for (const config::ParamValue& allowed : defIt->allowed_values)
                {
                    shownAllowed.push_back(allowed.quoted ? "\"" + allowed.text + "\"" : allowed.text);
                }
                error_at("scenario-param", child,
                         "parameter '" + argName + "' must be one of " + config::detail::join(shownAllowed) +
                             ", not " + (val.quoted ? "\"" + val.text + "\"" : val.text));
                ok = false;
                continue;
            }
            passed.emplace(argName, PassedArg{std::move(val), std::move(forwardedRoot)});
        }
    }

    for (const ParameterDef& def : tpl.parameters)
    {
        if (const auto it = passed.find(def.name); it != passed.end())
        {
            callee_params.push_back(Known{it->second.value, true, false, it->second.root_param});
            frame_params.push_back(SourceParam{it->second.value.name, it->second.value.text, it->second.value.quoted,
                                               it->second.value.source});
        }
        else if (def.default_value)
        {
            callee_params.push_back(Known{*def.default_value, true, false, std::nullopt});
            frame_params.push_back(SourceParam{def.default_value->name, def.default_value->text,
                                               def.default_value->quoted, def.default_value->source});
        }
        else if (mentioned.count(def.name) == 0)
        {
            if (scopes_.is_root())
            {
                add_missing_param(def.name);
            }
            if (ok)
            {
                error("scenario-param", call_line,
                      "missing required template parameter '" + def.name + "' (type: " + param_type_name(def.type) +
                          "): pass it under params: { " + def.name + ": <value> }");
                ok = false;
            }
        }
    }
    return ok;
}

void Reader::read_template_step(const std::map<std::string, const YamlNode*>& nodes, const std::string& step_name,
                                std::optional<InheritedTiming> inherited, bool valid_call_time, std::size_t step_line)
{
    const YamlNode& tplNode = *nodes.at("template");
    const std::size_t tplLine = tplNode.location.line;
    if (has_contract_error_at(tplNode))
    {
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }
    if (!tplNode.is_string())
    {
        error_at("value", tplNode,
                 "template must be a template file path (templates/power_on.yaml), not " + shown_value(tplNode));
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }
    const std::string& rawPath = tplNode.string_value;
    if (rawPath.find("${") != std::string::npos)
    {
        error_at("scenario-param", tplNode,
                 "template path '" + rawPath + "' cannot use a parameter (${...}): write the template file path out");
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }
    std::string normalizedRel;
    if (const auto wrong = resolve_scoped_path(scope().dir_rel, rawPath, normalizedRel, true))
    {
        error_at("scenario-template-file", tplNode, "template '" + rawPath + "' " + *wrong);
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }
    if (const auto cycleIt = std::find(scopes_.active_rel_paths.begin(), scopes_.active_rel_paths.end(), normalizedRel);
        cycleIt != scopes_.active_rel_paths.end())
    {
        std::string chain;
        const std::size_t startIdx = static_cast<std::size_t>(cycleIt - scopes_.active_rel_paths.begin());
        for (std::size_t i = startIdx; i < scopes_.active_templates.size(); ++i)
        {
            if (!chain.empty())
            {
                chain += " -> ";
            }
            chain += loc_text(scopes_.active_templates[i].file, scopes_.active_templates[i].line);
        }
        if (!chain.empty())
        {
            chain += " -> ";
        }
        chain += loc_text(scope().file, step_line) + " (" + shown_path_for(normalizedRel) + ")";
        error_at("scenario-template-cycle", tplNode,
                 "template call forms a cycle: " + chain + ": remove the recursive template call");
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }
    if (scopes_.expansion_depth() >= kMaxTemplateDepth)
    {
        error_at("scenario-template-depth", tplNode,
                 "template/repeat nesting exceeds the maximum depth of " + std::to_string(kMaxTemplateDepth) +
                     ": flatten nested template or repeat blocks");
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }

    SourceFrame frame;
    frame.file = scope().file;
    frame.line = step_line;
    frame.name = step_name;

    const CachedTemplate* tpl = load_template(normalizedRel, tplLine, &frame);
    if (tpl == nullptr)
    {
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }

    const YamlNode* paramsNode = nodes.count("params") > 0 ? nodes.at("params") : nullptr;
    std::vector<Known> calleeParams;
    std::vector<SourceParam> frameParams;
    if (!read_template_call_params(paramsNode, *tpl, step_line, calleeParams, frameParams))
    {
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }

    if (!valid_call_time)
    {
        mark_timeline_unknown();
    }

    frame.params = std::move(frameParams);

    scopes_.active_templates.push_back(std::move(frame));
    scopes_.active_rel_paths.push_back(normalizedRel);
    EvalScope calleeScope;
    calleeScope.doc = tpl->doc.get();
    calleeScope.file = tpl->shown_file;
    calleeScope.dir_rel = tpl->dir_rel;
    calleeScope.params = std::move(calleeParams);
    scopes_.frames.push_back(std::move(calleeScope));
    ScopeGuard popTemplate([this]() {
        scopes_.frames.pop_back();
        scopes_.active_rel_paths.pop_back();
        scopes_.active_templates.pop_back();
    });

    if (!resolve_step_params(*tpl->steps_node))
    {
        mark_timeline_unknown();
        return;
    }
    bool aborted = false;
    read_steps(*tpl->steps_node, inherited, &aborted);
    if (aborted)
    {
        mark_timeline_unknown();
    }
}

void Reader::read_repeat_step(const std::map<std::string, const YamlNode*>& nodes,
                              std::optional<InheritedTiming> inherited, bool valid_call_time, std::size_t step_line)
{
    const YamlNode& repeatNode = *nodes.at("repeat");
    record_direct_param_usage(repeatNode, ParamType::Integer);

    std::int64_t count = 0;
    bool countOk = false;
    if (!has_contract_error_at(repeatNode))
    {
        if (!plain_integer(repeatNode, count))
        {
            error_at("value", repeatNode,
                     "repeat must be a positive whole number (1 or more), not " + shown_value(repeatNode) +
                         (quoted(repeatNode) ? ": write the number without quotes" : overflow_hint(repeatNode)));
        }
        else if (count <= 0)
        {
            error_at("value", repeatNode,
                     "repeat is " + std::to_string(count) + ", but it must be a positive whole number (1 or more)");
        }
        else
        {
            countOk = true;
        }
    }

    const YamlNode* stepsNode = nullptr;
    bool stepsOk = false;
    if (const auto it = nodes.find("steps"); it == nodes.end())
    {
        error("missing-key", step_line, "repeat needs steps: a non-empty list of relative-time steps to repeat");
    }
    else
    {
        stepsNode = it->second;
        if (!stepsNode->is_sequence() || stepsNode->sequence_items.empty())
        {
            error_at("value", *stepsNode,
                     "repeat steps must be a non-empty list of steps (- set: ..., - expect: ...), not " +
                         (stepsNode->is_sequence() ? std::string("an empty list") : shown_value(*stepsNode)));
        }
        else
        {
            stepsOk = true;
        }
    }

    if (scopes_.expansion_depth() >= kMaxTemplateDepth)
    {
        error_at("scenario-template-depth", repeatNode,
                 "template/repeat nesting exceeds the maximum depth of " + std::to_string(kMaxTemplateDepth) +
                     ": flatten nested template or repeat blocks");
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }

    if (countOk)
    {
        const std::size_t remaining =
            scopes_.expanded_steps >= kMaxExpandedSteps ? 0 : (kMaxExpandedSteps - scopes_.expanded_steps);
        const std::size_t bodySteps = stepsOk ? stepsNode->sequence_items.size() : std::size_t{1};
        if (static_cast<std::uint64_t>(count) > static_cast<std::uint64_t>(remaining / bodySteps))
        {
            if (!scopes_.too_many_expanded_steps)
            {
                scopes_.too_many_expanded_steps = true;
                error_at("scenario-template-steps", repeatNode,
                         "template/repeat expansion exceeded the maximum of " + std::to_string(kMaxExpandedSteps) +
                             " steps: reduce repeat counts or nesting");
            }
            scopes_.caller_template_params_incomplete = true;
            mark_timeline_unknown();
            return;
        }
    }

    if (!countOk || !stepsOk)
    {
        scopes_.caller_template_params_incomplete = true;
        mark_timeline_unknown();
        return;
    }

    if (!valid_call_time)
    {
        mark_timeline_unknown();
    }

    ++scopes_.repeat_depth;
    ScopeGuard popRepeat([this]() { --scopes_.repeat_depth; });

    for (std::int64_t iter = 0; iter < count; ++iter)
    {
        const std::size_t findingsBefore = findings_.size();
        bool aborted = false;
        read_steps(*stepsNode, iter == 0 ? inherited : std::nullopt, &aborted);
        const bool hasNewError =
            std::any_of(findings_.begin() + static_cast<std::ptrdiff_t>(findingsBefore), findings_.end(),
                        [](const config::Finding& f) { return f.severity == config::Severity::Error; });
        if (aborted || scopes_.too_many_expanded_steps || hasNewError || !valid_call_time)
        {
            if (aborted || scopes_.too_many_expanded_steps)
            {
                scopes_.caller_template_params_incomplete = true;
            }
            mark_timeline_unknown();
            break;
        }
    }
}

void Reader::add_missing_param(const std::string& name)
{
    if (std::find(out_.missing_params.begin(), out_.missing_params.end(), name) == out_.missing_params.end())
    {
        out_.missing_params.push_back(name);
    }
}

void Reader::record_template_param_constraint(const std::string& root_name, const ParameterDef& def, std::size_t line,
                                              bool emit_errors)
{
    param_constraints_.record_template_constraint(
        root_name, def, loc_text(current_file(), line), emit_errors,
        [this, line](std::string msg) { error("scenario-param", line, std::move(msg)); });
}

void Reader::record_direct_param_usage(const YamlNode& node, ParamType usage_type)
{
    const auto it = scope().substituted.find(&node);
    if (it == scope().substituted.end())
    {
        return;
    }
    const Known& k = scope().params[it->second];
    if (!k.root_param)
    {
        return;
    }
    const std::size_t line = node.location.line;
    param_constraints_.record_direct_usage(
        *k.root_param, usage_type, loc_text(current_file(), line),
        [this, line](std::string msg) { error("scenario-param", line, std::move(msg)); });
}

void Reader::walk_steps_ast(const YamlNode& steps_node, const StepAstVisitor& visitor)
{
    if (!steps_node.is_sequence())
    {
        return;
    }
    for (const auto& stepPtr : steps_node.sequence_items)
    {
        const YamlNode& step = *stepPtr;
        if (!step.is_mapping())
        {
            if (visitor.on_non_map_step)
            {
                visitor.on_non_map_step(step);
            }
            continue;
        }
        const YamlNode* templateNode = nullptr;
        const YamlNode* paramsNode = nullptr;
        for (const YamlMapEntry& fieldEntry : step.mapping_entries)
        {
            const std::string& fieldKey = fieldEntry.key;
            const YamlNode& field = *fieldEntry.value;
            if (fieldKey == "template")
            {
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
                templateNode = &field;
            }
            else if (fieldKey == "params")
            {
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
                paramsNode = &field;
            }
            else if (fieldKey == "start" || fieldKey == "stop")
            {
                // Literal ECU names only: never resolve or count parameters in start/stop targets.
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
            }
            else if (fieldKey == "name" && field.is_string())
            {
                if (visitor.on_value_node)
                {
                    visitor.on_value_node(field, /*allow_interpolation=*/true);
                }
            }
            else if (fieldKey == "wave" && field.is_mapping())
            {
                if (!visitor.on_key_entry && !visitor.on_value_node)
                {
                    continue;
                }
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
                for (const YamlMapEntry& varEntry : field.mapping_entries)
                {
                    const YamlNode& varNode = *varEntry.value;
                    if (!varNode.is_mapping())
                    {
                        if (visitor.on_key_entry)
                        {
                            visitor.on_key_entry(varEntry);
                        }
                        if (visitor.on_value_node)
                        {
                            visitor.on_value_node(varNode, /*allow_interpolation=*/false);
                        }
                        continue;
                    }
                    if (visitor.on_key_entry)
                    {
                        visitor.on_key_entry(varEntry);
                    }
                    for (const YamlMapEntry& partEntry : varNode.mapping_entries)
                    {
                        const YamlNode& part = *partEntry.value;
                        if (partEntry.key == "points" && part.is_mapping())
                        {
                            if (visitor.on_key_entry)
                            {
                                visitor.on_key_entry(partEntry);
                            }
                            for (const YamlMapEntry& pfEntry : part.mapping_entries)
                            {
                                const YamlNode& pf = *pfEntry.value;
                                const bool interp =
                                    (pfEntry.key == "file" || pfEntry.key == "value" || pfEntry.key == "time") &&
                                    pf.is_string();
                                if (visitor.on_key_entry)
                                {
                                    visitor.on_key_entry(pfEntry);
                                }
                                if (visitor.on_value_node)
                                {
                                    visitor.on_value_node(pf, interp);
                                }
                            }
                        }
                        else
                        {
                            if (visitor.on_key_entry)
                            {
                                visitor.on_key_entry(partEntry);
                            }
                            if (visitor.on_value_node)
                            {
                                visitor.on_value_node(part, /*allow_interpolation=*/false);
                            }
                        }
                    }
                }
            }
            else if ((fieldKey == "expect" || fieldKey == "wait_until" || fieldKey == "if") && field.is_mapping())
            {
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
                if (visitor.on_key_entry || visitor.on_variable_ref_entry || visitor.on_value_node)
                {
                    walk_condition_param_nodes(
                        field, visitor.on_key_entry, visitor.on_variable_ref_entry,
                        visitor.on_value_node
                            ? std::function<void(const YamlNode&)>(
                                  [&](const YamlNode& valNode) { visitor.on_value_node(valNode, false); })
                            : std::function<void(const YamlNode&)>{});
                }
            }
            else if (fieldKey == "expect_can" && field.is_mapping())
            {
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
                walk_expect_can_ast(field, visitor);
            }
            else if (fieldKey == "steps" && field.is_sequence())
            {
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
                walk_steps_ast(field, visitor);
            }
            else if (fieldKey == "parallel" && field.is_mapping())
            {
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
                for (const YamlMapEntry& parEntry : field.mapping_entries)
                {
                    if (visitor.on_key_entry)
                    {
                        visitor.on_key_entry(parEntry);
                    }
                    const YamlNode& parVal = *parEntry.value;
                    if (parEntry.key == "branches" && parVal.is_sequence())
                    {
                        for (const auto& branchPtr : parVal.sequence_items)
                        {
                            const YamlNode& branch = *branchPtr;
                            if (!branch.is_mapping())
                            {
                                if (visitor.on_value_node)
                                {
                                    visitor.on_value_node(branch, /*allow_interpolation=*/false);
                                }
                                continue;
                            }
                            for (const YamlMapEntry& brEntry : branch.mapping_entries)
                            {
                                if (visitor.on_key_entry)
                                {
                                    visitor.on_key_entry(brEntry);
                                }
                                const YamlNode& brVal = *brEntry.value;
                                if (brEntry.key == "steps" && brVal.is_sequence())
                                {
                                    walk_steps_ast(brVal, visitor);
                                }
                                else if (visitor.on_value_node)
                                {
                                    visitor.on_value_node(brVal, /*allow_interpolation=*/false);
                                }
                            }
                        }
                    }
                    else if (visitor.on_value_node)
                    {
                        visitor.on_value_node(parVal, /*allow_interpolation=*/false);
                    }
                }
            }
            else
            {
                if (visitor.on_key_entry)
                {
                    visitor.on_key_entry(fieldEntry);
                }
                if (visitor.on_value_node)
                {
                    visitor.on_value_node(field, /*allow_interpolation=*/false);
                }
            }
        }
        if (templateNode != nullptr && visitor.on_template_call)
        {
            visitor.on_template_call(step, templateNode, paramsNode);
        }
    }
}

const CachedTemplate* Reader::try_load_template_quiet(const std::string& normalized_rel, std::size_t call_line)
{
    if (const auto it = cache_.templates.find(normalized_rel); it != cache_.templates.end())
    {
        return it->second.valid ? &it->second : nullptr;
    }
    const std::size_t findingsBefore = findings_.size();
    const CachedTemplate* tpl = load_template(normalized_rel, call_line);
    findings_.resize(findingsBefore);
    if (tpl == nullptr)
    {
        // Do not poison a shared cache with silently discarded errors.
        cache_.templates.erase(normalized_rel);
    }
    return tpl;
}

void Reader::visit_silent_template_call(const YamlNode& step_node, const YamlNode* template_node,
                                        const YamlNode* params_node, const TemplateCallScanHooks& hooks)
{
    if (template_node == nullptr || !template_node->is_string())
    {
        return;
    }
    const std::string& rawPath = template_node->string_value;
    if (rawPath.find("${") != std::string::npos)
    {
        return;
    }
    std::string normalizedRel;
    if (resolve_scoped_path(scope().dir_rel, rawPath, normalizedRel, true))
    {
        return;
    }
    if (std::find(scopes_.active_rel_paths.begin(), scopes_.active_rel_paths.end(), normalizedRel) !=
            scopes_.active_rel_paths.end() ||
        scopes_.active_templates.size() >= kMaxTemplateDepth)
    {
        return;
    }
    const CachedTemplate* tpl = try_load_template_quiet(normalizedRel, template_node->location.line);
    if (tpl == nullptr)
    {
        return;
    }
    std::vector<Known> calleeParams;
    std::set<std::string> passedNames;
    if (params_node != nullptr && params_node->is_mapping())
    {
        for (const YamlMapEntry& entry : params_node->mapping_entries)
        {
            const std::string& argName = entry.key;
            const auto defIt = std::find_if(tpl->parameters.begin(), tpl->parameters.end(),
                                            [&](const ParameterDef& d) { return d.name == argName; });
            if (defIt == tpl->parameters.end())
            {
                continue;
            }
            passedNames.insert(argName);
            const YamlNode& child = *entry.value;
            if (child.is_null() || child.is_sequence() || child.is_mapping())
            {
                continue;
            }
            std::optional<std::string> forwardedRoot;
            config::ParamValue pv;
            if (child.is_string() && child.string_value.find("${") != std::string::npos)
            {
                const std::string& rawText = child.string_value;
                std::string refName;
                if (is_whole_param_ref(rawText, refName))
                {
                    const auto known = std::find_if(scope().params.begin(), scope().params.end(),
                                                    [&](const Known& k) { return k.value.name == refName; });
                    if (known != scope().params.end())
                    {
                        if (hooks.mark_root_used_and_missing)
                        {
                            known->used = true;
                        }
                        forwardedRoot = known->root_param;
                        pv = known->value;
                        pv.name = argName;
                        pv.source = config::ParamSource::TemplateCall;
                        pv.line = entry.key_location.line;
                    }
                    else if (hooks.mark_root_used_and_missing && scopes_.is_root())
                    {
                        add_missing_param(refName);
                        forwardedRoot = refName;
                        pv = config::ParamValue{argName, rawText, child.is_quoted(), config::ParamSource::TemplateCall,
                                                entry.key_location.line, false};
                    }
                    else
                    {
                        pv = config::ParamValue{argName, rawText, child.is_quoted(), config::ParamSource::TemplateCall,
                                                entry.key_location.line, false};
                    }
                    if (forwardedRoot && hooks.on_forwarded_param)
                    {
                        hooks.on_forwarded_param(*defIt, child, *forwardedRoot);
                    }
                }
                else
                {
                    if (defIt->type == ParamType::String && hooks.on_interpolated_string_arg)
                    {
                        hooks.on_interpolated_string_arg(rawText);
                    }
                    pv = config::ParamValue{argName, rawText, true, config::ParamSource::TemplateCall,
                                            entry.key_location.line, false, config::ParamValueKind::String};
                }
            }
            else
            {
                std::string errCode;
                std::string errMsg;
                if (!config::detail::param_value_from_yaml(child, argName, config::ParamSource::TemplateCall,
                                                           entry.key_location.line, false, pv, errCode, errMsg))
                {
                    continue;
                }
            }
            calleeParams.push_back(Known{std::move(pv), true, false, std::move(forwardedRoot)});
        }
    }
    for (const ParameterDef& def : tpl->parameters)
    {
        if (passedNames.count(def.name) == 0)
        {
            if (def.default_value)
            {
                calleeParams.push_back(Known{*def.default_value, true, false, std::nullopt});
            }
            else if (hooks.on_missing_required)
            {
                hooks.on_missing_required(def);
            }
        }
    }
    SourceFrame frame;
    frame.file = scope().file;
    frame.line = step_node.location.line;
    scopes_.active_templates.push_back(std::move(frame));
    scopes_.active_rel_paths.push_back(normalizedRel);
    EvalScope calleeScope;
    calleeScope.doc = tpl->doc.get();
    calleeScope.file = tpl->shown_file;
    calleeScope.dir_rel = tpl->dir_rel;
    calleeScope.params = std::move(calleeParams);
    scopes_.frames.push_back(std::move(calleeScope));
    ScopeGuard popScan([this]() {
        scopes_.frames.pop_back();
        scopes_.active_rel_paths.pop_back();
        scopes_.active_templates.pop_back();
    });
    if (hooks.on_enter_callee && tpl->steps_node != nullptr)
    {
        hooks.on_enter_callee(*tpl->steps_node);
    }
}

void Reader::collect_cli_string_params(const YamlNode* steps_node)
{
    param_constraints_.clear_cli_string_params();
    if (steps_node == nullptr)
    {
        return;
    }
    const bool hasCliParam = std::any_of(scope().params.begin(), scope().params.end(),
                                         [](const Known& k) { return k.value.from_cli; });
    if (!hasCliParam)
    {
        return;
    }
    std::set<std::string> hasString;
    std::set<std::string> hasNonString;
    scan_cli_string_bindings(*steps_node, hasString, hasNonString);
    std::set<std::string> cliStringParams;
    for (const std::string& name : hasString)
    {
        if (hasNonString.count(name) == 0)
        {
            cliStringParams.insert(name);
        }
    }
    param_constraints_.set_cli_string_params(std::move(cliStringParams));
}

void Reader::scan_cli_string_bindings(const YamlNode& steps_node, std::set<std::string>& has_string,
                                      std::set<std::string>& has_non_string)
{
    StepAstVisitor visitor;
    visitor.on_template_call = [&](const YamlNode& stepNode, const YamlNode* templateNode, const YamlNode* paramsNode) {
        TemplateCallScanHooks hooks;
        hooks.mark_root_used_and_missing = false;
        hooks.on_forwarded_param = [&](const ParameterDef& def, const YamlNode&, const std::string& forwardedRoot) {
            if (def.type == ParamType::String)
            {
                has_string.insert(forwardedRoot);
            }
            else
            {
                has_non_string.insert(forwardedRoot);
            }
        };
        hooks.on_enter_callee = [&](const YamlNode& calleeSteps) {
            scan_cli_string_bindings(calleeSteps, has_string, has_non_string);
        };
        visit_silent_template_call(stepNode, templateNode, paramsNode, hooks);
    };
    walk_steps_ast(steps_node, visitor);
}

bool Reader::is_cli_string_param(const YamlNode& node) const
{
    const auto it = scope().substituted.find(&node);
    if (it == scope().substituted.end())
    {
        return false;
    }
    const Known& k = scope().params[it->second];
    return k.value.from_cli && k.root_param && param_constraints_.is_cli_string_param(*k.root_param);
}

void Reader::note_param_ref_metadata(const std::string& name)
{
    const auto known = std::find_if(scope().params.begin(), scope().params.end(),
                                    [&name](const Known& k) { return k.value.name == name; });
    if (known != scope().params.end())
    {
        known->used = true;
    }
    else if (scopes_.is_root())
    {
        add_missing_param(name);
    }
}

void Reader::scan_interpolated_text_refs(const std::string& text)
{
    std::size_t pos = 0;
    while (pos < text.size())
    {
        const std::size_t open = text.find("${", pos);
        if (open == std::string::npos)
        {
            break;
        }
        const std::size_t close = text.find('}', open + 2);
        if (close == std::string::npos)
        {
            break;
        }
        const std::string name = text.substr(open + 2, close - (open + 2));
        if (config::is_param_name(name))
        {
            note_param_ref_metadata(name);
        }
        pos = close + 1;
    }
}

void Reader::scan_scalar_param_refs(const YamlNode& node, bool allow_interpolation)
{
    if (node.is_mapping())
    {
        for (const YamlMapEntry& entry : node.mapping_entries)
        {
            scan_scalar_param_refs(*entry.value, allow_interpolation);
        }
        return;
    }
    if (node.is_sequence())
    {
        for (const auto& item : node.sequence_items)
        {
            scan_scalar_param_refs(*item, allow_interpolation);
        }
        return;
    }
    if (!node.is_string())
    {
        return;
    }
    const std::string& text = node.string_value;
    if (text.find("${") == std::string::npos)
    {
        return;
    }
    if (allow_interpolation)
    {
        scan_interpolated_text_refs(text);
    }
    else
    {
        std::string name;
        if (is_whole_param_ref(text, name))
        {
            note_param_ref_metadata(name);
        }
    }
}

void Reader::scan_steps_metadata(const YamlNode& steps_node)
{
    StepAstVisitor visitor;
    visitor.on_non_map_step = [this](const YamlNode& step) { scan_scalar_param_refs(step, false); };
    visitor.on_value_node = [this](const YamlNode& node, bool allowInterpolation) {
        scan_scalar_param_refs(node, allowInterpolation);
    };
    visitor.on_template_call = [this](const YamlNode& stepNode, const YamlNode* templateNode,
                                      const YamlNode* paramsNode) {
        TemplateCallScanHooks hooks;
        hooks.mark_root_used_and_missing = true;
        hooks.on_forwarded_param = [this](const ParameterDef& def, const YamlNode& argNode,
                                          const std::string& forwardedRoot) {
            record_template_param_constraint(forwardedRoot, def, argNode.location.line, false);
        };
        hooks.on_interpolated_string_arg = [this](const std::string& rawText) { scan_interpolated_text_refs(rawText); };
        hooks.on_missing_required = [this](const ParameterDef& def) {
            if (scopes_.is_root())
            {
                add_missing_param(def.name);
            }
        };
        hooks.on_enter_callee = [this](const YamlNode& calleeSteps) { scan_steps_metadata(calleeSteps); };
        visit_silent_template_call(stepNode, templateNode, paramsNode, hooks);
    };
    walk_steps_ast(steps_node, visitor);
}

void Reader::scan_metadata_only(const YamlNode* inputs_node, const YamlNode* steps_node)
{
    if (inputs_node != nullptr)
    {
        scan_scalar_param_refs(*inputs_node, false);
    }
    if (steps_node != nullptr)
    {
        scan_steps_metadata(*steps_node);
    }
}

} // namespace vehicle_sil::scenario::reader
