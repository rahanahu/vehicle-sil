// SPDX-License-Identifier: MIT
#include "vehicle_sil/scenario/scenario.hpp"

#include "scenario_reader.hpp"
#include "vehicle_sil/config/detail/yaml_reader.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <cfloat>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <functional>
#include <limits>
#include <map>
#include <numeric>
#include <set>
#include <string_view>
#include <system_error>
#include <utility>

namespace vehicle_sil::scenario::reader {

namespace {

struct UnresolvedCliParsers : private config::detail::YamlReader
{
public:
    using YamlReader::Hex;
    using YamlReader::read_hex;
    using YamlReader::read_integer;
    using YamlReader::read_number;
};

bool is_unicode_whitespace(std::uint32_t cp) noexcept
{
    // Matches Python 3 re \s (all codepoints rejected by \S).
    return cp == 0x0020 || (cp >= 0x0009 && cp <= 0x000D) || (cp >= 0x001C && cp <= 0x001F) || cp == 0x0085 ||
           cp == 0x00A0 || cp == 0x1680 || (cp >= 0x2000 && cp <= 0x200A) || cp == 0x2028 || cp == 0x2029 ||
           cp == 0x202F || cp == 0x205F || cp == 0x3000;
}

bool has_non_whitespace_utf8(std::string_view text) noexcept
{
    for (std::size_t i = 0; i < text.size();)
    {
        const auto b0 = static_cast<unsigned char>(text[i]);
        std::uint32_t cp = 0;
        std::size_t len = 1;
        if (b0 < 0x80)
        {
            cp = b0;
        }
        else if ((b0 & 0xE0) == 0xC0 && i + 1 < text.size())
        {
            cp = (static_cast<std::uint32_t>(b0 & 0x1F) << 6) |
                 static_cast<std::uint32_t>(static_cast<unsigned char>(text[i + 1]) & 0x3F);
            len = 2;
        }
        else if ((b0 & 0xF0) == 0xE0 && i + 2 < text.size())
        {
            cp = (static_cast<std::uint32_t>(b0 & 0x0F) << 12) |
                 (static_cast<std::uint32_t>(static_cast<unsigned char>(text[i + 1]) & 0x3F) << 6) |
                 static_cast<std::uint32_t>(static_cast<unsigned char>(text[i + 2]) & 0x3F);
            len = 3;
        }
        else if ((b0 & 0xF8) == 0xF0 && i + 3 < text.size())
        {
            cp = (static_cast<std::uint32_t>(b0 & 0x07) << 18) |
                 (static_cast<std::uint32_t>(static_cast<unsigned char>(text[i + 1]) & 0x3F) << 12) |
                 (static_cast<std::uint32_t>(static_cast<unsigned char>(text[i + 2]) & 0x3F) << 6) |
                 static_cast<std::uint32_t>(static_cast<unsigned char>(text[i + 3]) & 0x3F);
            len = 4;
        }
        else
        {
            return false;
        }
        if (!is_unicode_whitespace(cp))
        {
            return true;
        }
        i += len;
    }
    return false;
}

int param_source_rank(config::ParamSource source) noexcept
{
    switch (source)
    {
    case config::ParamSource::Scenario: return 0;
    case config::ParamSource::Configuration: return 1;
    case config::ParamSource::Variant: return 2;
    case config::ParamSource::Case: return 3;
    case config::ParamSource::RequestFile: return 4;
    case config::ParamSource::CommandLine: return 5;
    case config::ParamSource::TemplateDefault: return 6;
    case config::ParamSource::TemplateCall: return 7;
    }
    return 0;
}

/// Saturating addition for non-negative millisecond totals (prevents signed int64 overflow UB).
std::int64_t saturating_add_i64(std::int64_t a, std::int64_t b) noexcept
{
    if (a <= 0)
    {
        return b;
    }
    if (b <= 0)
    {
        return a;
    }
    const std::int64_t maxVal = std::numeric_limits<std::int64_t>::max();
    return a > maxVal - b ? maxVal : a + b;
}

} // namespace

FixedDelayResult convert_after_steps_to_delay_ms(std::int64_t count, SimDuration period) noexcept
{
    if (period <= SimDuration::zero())
    {
        return FixedDelayResult{FixedDelayError::UnknownPeriod, 0, {}};
    }
    if (count < 0)
    {
        return FixedDelayResult{FixedDelayError::MultiplicationOverflow, 0, {}};
    }
    if (count == 0)
    {
        return FixedDelayResult{FixedDelayError::None, 0, SimDuration::zero()};
    }
    constexpr std::int64_t kNanosPerMilli = 1'000'000LL;
    constexpr std::int64_t kMaxDelayNs = config::kMaxMillis * kNanosPerMilli;
    const std::int64_t periodNs = period.count();
    if (count > kMaxDelayNs / periodNs)
    {
        return FixedDelayResult{FixedDelayError::MultiplicationOverflow, 0, {}};
    }
    const std::int64_t totalNs = count * periodNs;
    if (totalNs % kNanosPerMilli != 0)
    {
        return FixedDelayResult{FixedDelayError::SubMillisecondUnit, 0, SimDuration{totalNs}};
    }
    return FixedDelayResult{FixedDelayError::None, totalNs / kNanosPerMilli, SimDuration{totalNs}};
}

void Reader::read()
{
    if (auto* counters = detail::active_read_counters())
    {
        ++counters->reader_runs;
    }
    ParsedDeclaration decl = DeclarationReader(doc(), out_.findings).read_header();
    scenario_.name = decl.name;
    out_.name = std::move(decl.name);
    scenario_.samples = decl.samples;
    scenario_.end_ms = decl.end_ms;
    out_.end_ms = decl.end_ms;
    if (decl.aborted)
    {
        out_.params_incomplete = true;
        return;
    }
    if (decl.faults_node != nullptr)
    {
        if (context_.dynamic)
        {
            if (decl.faults_entry != nullptr)
            {
                error_at("scenario-faults-dynamic", *decl.faults_entry,
                         "faults cannot be declared in a dynamic scenario (run_scenario): declare CAN fault rules before "
                         "the run starts in simulation.yaml, a static scenario, or the run request");
            }
            else
            {
                error_at("scenario-faults-dynamic", *decl.faults_node,
                         "faults cannot be declared in a dynamic scenario (run_scenario): declare CAN fault rules before "
                         "the run starts in simulation.yaml, a static scenario, or the run request");
            }
        }
        else
        {
            scenario_.faults = config::detail::read_faults_from_yaml(
                *decl.faults_node, "", [this](const YamlNode& n) { return has_contract_error_at(n); },
                [this](std::string code, const YamlNode* value_node, const YamlMapEntry* key_entry,
                       std::size_t fallback_line, std::string message) {
                    if (value_node != nullptr)
                    {
                        error_at(std::move(code), *value_node, std::move(message));
                    }
                    else if (key_entry != nullptr)
                    {
                        error_at(std::move(code), *key_entry, std::move(message));
                    }
                    else
                    {
                        error(std::move(code), fallback_line, std::move(message));
                    }
                });
        }
    }
    out_.cases = decl.case_names;
    scenario_.cases = decl.case_names;
    bool rootParamsIncomplete = decl.params_incomplete;
    if (decl.cases_incomplete || rootParamsIncomplete)
    {
        out_.params_incomplete = true;
    }
    const CaseSelection selection = resolve_case_selection(decl, context_, out_);
    if (selection.chosen_case != nullptr)
    {
        scenario_.case_name = selection.chosen_case->name;
    }
    // The steps last, wherever the file has them: they use the parameters, and are read only
    // for a variant the scenario is for.
    take_params(decl.params_node, selection.chosen_case != nullptr ? &selection.chosen_case->params : nullptr,
                rootParamsIncomplete);
    if (rootParamsIncomplete)
    {
        out_.params_incomplete = true;
    }
    resolve_only_and_case(doc(), decl, selection.chosen_case, context_, out_, is_standalone());
    // The inputs before the steps, wherever the file has them: what they declare is there
    // from the start. (Both are looked through for parameters before either is read.)
    const bool inputsOk = decl.inputs_node == nullptr || out_.not_for_variant || selection.skip_reading ||
                          resolve_params(*decl.inputs_node);
    if (decl.has_steps && !selection.skip_reading && !out_.not_for_variant && resolve_step_params(*decl.steps_node) &&
        inputsOk)
    {
        load_codecs(decl.codecs_node);
        if (decl.inputs_node != nullptr)
        {
            input_flow_.inputs_written = true;
            read_inputs(*decl.inputs_node);
        }
        input_flow_.declared = input_flow_.dithers.size(); // (the steps' dithers come after those of "inputs")
        collect_cli_string_params(decl.steps_node);
        read_steps(*decl.steps_node);
        if (scenario_.end_ms && *scenario_.end_ms < timeline_.min_end_ms)
        {
            error_at("scenario-time", *decl.end_ms_node,
                     "end_ms is " + std::to_string(*scenario_.end_ms) + ", before " +
                         (timeline_.end_known ? "the end of the last step ("
                                              : "the earliest possible end of the steps (") +
                         std::to_string(timeline_.min_end_ms) + " ms): raise end_ms or shorten the steps");
        }
        check_wide_set_inheritance();
        check_dithers();
        if (scopes_.caller_template_params_incomplete || rootParamsIncomplete || decl.cases_incomplete)
        {
            out_.params_incomplete = true;
        }
        else
        {
            check_given_params(decl.cases);
        }
        check_something_is_checked();
    }
    else
    {
        out_.params_incomplete = true;
        if (decl.has_steps && decl.steps_node->is_sequence())
        {
            out_.steps = decl.steps_node->sequence_items.size();
        }
        if (decl.has_steps && !out_.not_for_variant && (!selection.skip_reading || !decl.cases.empty()))
        {
            scan_metadata_only(decl.inputs_node, decl.steps_node);
        }
    }
    std::vector<std::string> paramNames;
    for (Known& known : scope().params)
    {
        if (known.declared || known.used)
        {
            if (known.value.from_cli && param_constraints_.is_unconflicted_string_constraint(known.value.name))
            {
                known.value.quoted = true;
                known.value.kind = config::ParamValueKind::String;
            }
            paramNames.push_back(known.value.name);
            out_.params.push_back(known.value);
        }
    }
    param_constraints_.emit_metadata(paramNames, out_.param_meta);
    if (!selection.skip_reading &&
        std::none_of(out_.findings.begin(), out_.findings.end(),
                     [](const config::Finding& f) { return f.severity == config::Severity::Error; }))
    {
        scenario_.params = out_.params;
        if (codec_registry_)
        {
            scenario_.codecs = codec_registry_;
        }
        out_.scenario = std::move(scenario_);
    }
}

void Reader::take_params(const YamlNode* node, const std::vector<config::ParamValue>* case_params,
                         bool& root_params_incomplete)
{
    if (node != nullptr)
    {
        bool hadErrors = false;
        for (config::ParamValue& param : DeclarationReader(doc(), out_.findings).read_root_params(node, hadErrors))
        {
            const std::string rootName = param.name;
            scope().params.push_back(Known{std::move(param), true, false, rootName});
        }
        if (hadErrors)
        {
            root_params_incomplete = true;
        }
    }
    const auto merge_param = [this](const config::ParamValue& param) {
        const auto same = std::find_if(scope().params.begin(), scope().params.end(),
                                       [&param](const Known& k) { return k.value.name == param.name; });
        if (same == scope().params.end())
        {
            scope().params.push_back(Known{param, false, false, param.name});
        }
        else if (param_source_rank(param.source) >= param_source_rank(same->value.source))
        {
            same->value = param;
        }
    };
    for (const config::ParamValue& param : context_.params)
    {
        merge_param(param);
    }
    if (case_params != nullptr)
    {
        for (const config::ParamValue& param : *case_params)
        {
            merge_param(param);
        }
    }
}

void Reader::report_undefined_param(const std::string& name, std::size_t line)
{
    if (scopes_.is_root())
    {
        add_missing_param(name);
    }
    if (!scope().undefined.insert(name).second)
    {
        return; // said once
    }
    std::vector<std::string> names;
    for (const Known& k : scope().params)
    {
        names.push_back(k.value.name);
    }
    const std::string guess = config::detail::closest(name, names);
    const std::string how =
        scopes_.is_root()
            ? ": give it a default in the scenario (params: { " + name + ": <value> }), or a value in the "
              "configuration's params, in a variant's params or with --param " + name + "=<value>"
            : ": declare it in the template's parameters (" + name + ": { type: ... }) and pass it from the caller's params";
    error("scenario-param", line,
          "${" + name + "} has no value" + (guess.empty() ? "" : " (did you mean ${" + guess + "}?)") + how);
}

bool Reader::check_key_no_param_ref(const YamlMapEntry& entry)
{
    if (entry.key.find("${") != std::string::npos)
    {
        error_at("scenario-param", entry,
                 "'" + entry.key +
                     "': a parameter (${...}) stands for a value, not for a key or for a variable's name: write the "
                     "name out");
        return false;
    }
    return true;
}

bool Reader::resolve_params(const YamlNode& node)
{
    if (node.is_mapping())
    {
        bool ok = true;
        for (const YamlMapEntry& entry : node.mapping_entries)
        {
            ok = check_key_no_param_ref(entry) && ok;
            ok = resolve_params(*entry.value) && ok;
        }
        return ok;
    }
    if (node.is_sequence())
    {
        bool ok = true;
        for (const auto& item : node.sequence_items)
        {
            ok = resolve_params(*item) && ok;
        }
        return ok;
    }
    if (!node.is_string())
    {
        return true;
    }
    const std::string& text = node.string_value;
    if (text.find("${") == std::string::npos)
    {
        return true;
    }
    std::string name;
    if (!is_whole_param_ref(text, name))
    {
        error_at("scenario-param", node,
                 "'" + text +
                     "': a parameter is written ${name} (letters, digits and _) and is the whole value: it cannot be "
                     "a part of a text, and there are no expressions; work the value out and give it as a parameter of "
                     "its own");
        return false;
    }
    const auto known = std::find_if(scope().params.begin(), scope().params.end(),
                                    [&name](const Known& k) { return k.value.name == name; });
    if (known == scope().params.end())
    {
        report_undefined_param(name, node.location.line);
        return false;
    }
    known->used = true;
    scope().substituted.emplace(&node, static_cast<std::size_t>(known - scope().params.begin()));
    return true;
}

bool Reader::resolve_step_params(const YamlNode& steps_node)
{
    if (!steps_node.is_sequence())
    {
        return resolve_params(steps_node);
    }
    bool ok = true;
    const auto check_key = [&](const YamlMapEntry& entry) { ok = check_key_no_param_ref(entry) && ok; };
    const auto check_var_ref = [&](const YamlMapEntry& entry) {
        ok = check_key_no_param_ref(entry) && ok;
        if (entry.value->is_string() && entry.value->string_value.find("${") != std::string::npos)
        {
            error_at("scenario-param", *entry.value,
                     "'" + entry.value->string_value +
                         "': a parameter (${...}) stands for a value, not for a variable's name: write the name out");
            ok = false;
        }
    };
    StepAstVisitor visitor;
    visitor.on_non_map_step = [&](const YamlNode& step) { ok = resolve_params(step) && ok; };
    visitor.on_key_entry = check_key;
    visitor.on_variable_ref_entry = check_var_ref;
    visitor.on_value_node = [&](const YamlNode& node, bool allowInterpolation) {
        ok = (allowInterpolation ? resolve_interpolated_string(node) : resolve_params(node)) && ok;
    };
    walk_steps_ast(steps_node, visitor);
    return ok;
}

bool Reader::resolve_interpolated_string_text(const std::string& text, std::size_t line, std::string& out)
{
    out.clear();
    if (text.find("${") == std::string::npos)
    {
        out = text;
        return true;
    }
    bool ok = true;
    std::size_t pos = 0;
    while (pos < text.size())
    {
        const std::size_t open = text.find("${", pos);
        if (open == std::string::npos)
        {
            out.append(text, pos, std::string::npos);
            break;
        }
        out.append(text, pos, open - pos);
        const std::size_t close = text.find('}', open + 2);
        if (close == std::string::npos)
        {
            error("scenario-param", line,
                  "'" + text + "': unclosed '${' in text: write a parameter as ${name} (letters, digits and _)");
            return false;
        }
        const std::string name = text.substr(open + 2, close - (open + 2));
        if (!config::is_param_name(name))
        {
            error("scenario-param", line,
                  "'" + text + "': '${" + name + "}' is not a parameter: write ${name} with letters, digits and _ (not a digit first)");
            return false;
        }
        const auto known = std::find_if(scope().params.begin(), scope().params.end(),
                                        [&name](const Known& k) { return k.value.name == name; });
        if (known == scope().params.end())
        {
            report_undefined_param(name, line);
            ok = false;
        }
        else
        {
            known->used = true;
            out += known->value.text;
        }
        pos = close + 1;
    }
    return ok;
}

bool Reader::resolve_interpolated_string(const YamlNode& node)
{
    if (!node.is_string())
    {
        return true;
    }
    const std::string& text = node.string_value;
    if (text.find("${") == std::string::npos)
    {
        return true;
    }
    std::string out;
    if (!resolve_interpolated_string_text(text, node.location.line, out))
    {
        return false;
    }
    scope().interpolated.emplace(&node, std::move(out));
    return true;
}

void Reader::check_given_params(const std::vector<CaseDef>& cases)
{
    if (out_.not_for_variant)
    {
        return;
    }
    std::vector<std::string> names;
    for (const Known& k : scope().params)
    {
        if (k.declared || k.used)
        {
            names.push_back(k.value.name);
        }
    }
    for (const CaseDef& c : cases)
    {
        for (const config::ParamValue& cp : c.params)
        {
            if (std::find(names.begin(), names.end(), cp.name) != names.end())
            {
                continue;
            }
            const std::string guess = config::detail::closest(cp.name, names);
            error("scenario-param", cp.line,
                  "case '" + c.name + "': parameter '" + cp.name + "' is not declared in params or used in steps" +
                      (guess.empty() ? "" : " (did you mean '" + guess + "'?)") + ": " +
                      (names.empty() ? std::string("the scenario uses no parameters (a step uses one as ${name})")
                                     : "its parameters are " + config::detail::join(names)) +
                      "; remove it or declare it in params");
        }
    }
    if (context_.params_for_many)
    {
        return;
    }
    for (const Known& k : scope().params)
    {
        if (k.value.source == config::ParamSource::RequestFile && !k.declared && !k.used)
        {
            if (context_.request_file.empty())
            {
                out_.unused_request_params.push_back(k.value.name);
                continue;
            }
            const std::string guess = config::detail::closest(k.value.name, names);
            out_.usage_errors.push_back(config::Finding{
                config::Severity::Error, "usage",
                "params " + k.value.name + " in " + context_.request_file + ": the scenario has no parameter " +
                    k.value.name + (guess.empty() ? "" : " (did you mean " + guess + "?)") + ": " +
                    (names.empty() ? std::string("it uses none (a step uses one as ${name})")
                                   : "its parameters are " + config::detail::join(names)) +
                    "; remove it from params in " + context_.request_file + " or correct the name",
                0, "", ""});
        }
        if (k.value.source == config::ParamSource::CommandLine && !k.declared && !k.used)
        {
            const std::string guess = config::detail::closest(k.value.name, names);
            out_.usage_errors.push_back(config::Finding{
                config::Severity::Error, "usage",
                "--param " + k.value.name + "=" + k.value.text + ": the scenario has no parameter " + k.value.name +
                    (guess.empty() ? "" : " (did you mean " + guess + "?)") + ": " +
                    (names.empty() ? std::string("it uses none (a step uses one as ${name})")
                                   : "its parameters are " + config::detail::join(names)) +
                    "; remove the option or correct the name",
                0, "", ""});
        }
    }
}

void Reader::check_something_is_checked()
{
    if (timeline_.checks.empty() || timeline_.skipped_checks.size() != timeline_.checks.size())
    {
        return;
    }
    std::vector<std::string> lines;
    for (const CheckRef& ref : timeline_.skipped_checks)
    {
        lines.push_back(short_loc(ref.file, ref.line));
    }
    std::vector<std::string> others;
    for (const std::string& name : context_.variants)
    {
        if (name != context_.variant)
        {
            others.push_back(name);
        }
    }
    const bool one = lines.size() == 1;
    const std::string where = context_.variant.empty() ? "in this configuration" : "in the variant " + context_.variant;
    const std::size_t unchecked = timeline_.unchecked_checks;
    const std::string oneLoc =
        one ? loc_text(timeline_.skipped_checks.front().file, timeline_.skipped_checks.front().line) : std::string{};
    const std::string what =
        unchecked == 0 ? (one ? "its only step that checks (expect or wait_until, " + oneLoc + ") is skipped"
                              : "all its " + std::to_string(lines.size()) + " steps that check (expect or wait_until, lines " +
                                    config::detail::join(lines) + ") are skipped")
        : one ? "its only check (an expect beside a ramp or a wave, " + oneLoc + ") is not checked"
              : "all its " + std::to_string(lines.size()) + " checks (expect, wait_until, or an expect beside a ramp or a wave; lines " +
                    config::detail::join(lines) + ") are " + (unchecked == lines.size() ? "not checked" : "skipped or not checked");
    add(config::Severity::Warning, "scenario-nothing-checked", 0,
        "the scenario checks nothing " + where + ": " + what + ", so it passes whatever the ECUs do (the notes say why " +
            (unchecked == 0 ? "each is skipped). " : "for each). ") +
            (context_.variant.empty()
                 ? std::string("If the configuration has what the steps look at under other names, map them in the participant's variables "
                               "(docs/simulation-config.md); else do not run this scenario with it")
                 : "If the scenario is not for this variant, list the variants it is for in the scenario (only: [" +
                       (others.empty() ? std::string("<variant>") : config::detail::join(others)) +
                       "]); if it is, map what the steps look at to what the variant has (variables in the variant, "
                       "docs/simulation-config.md)"));
}

const config::ParamValue* Reader::param_at(const YamlNode& node) const
{
    const auto it = scope().substituted.find(&node);
    return it == scope().substituted.end() ? nullptr : &scope().params[it->second].value;
}

bool Reader::is_scalar_value(const YamlNode& node) const
{
    if (scope().interpolated.count(&node) > 0)
    {
        return true;
    }
    if (const config::ParamValue* param = param_at(node))
    {
        return param->kind != config::ParamValueKind::Null;
    }
    return !node.is_null() && !node.is_sequence() && !node.is_mapping();
}

std::string Reader::text_of(const YamlNode& node) const
{
    if (const auto it = scope().interpolated.find(&node); it != scope().interpolated.end())
    {
        return it->second;
    }
    if (const config::ParamValue* param = param_at(node))
    {
        return param->text;
    }
    switch (node.kind)
    {
    case YamlNodeKind::Null: return {};
    case YamlNodeKind::Bool: return node.bool_value ? "true" : "false";
    case YamlNodeKind::Int: return node.int_value.canonical_decimal;
    case YamlNodeKind::Real: return config::detail::canonical_real_text(node);
    case YamlNodeKind::String: return node.string_value;
    case YamlNodeKind::Sequence:
    case YamlNodeKind::Mapping: return {};
    }
    return {};
}

bool Reader::quoted(const YamlNode& node) const
{
    if (scope().interpolated.count(&node) > 0)
    {
        return true;
    }
    if (const config::ParamValue* param = param_at(node))
    {
        return param->quoted;
    }
    return node.is_quoted() || node.is_block_scalar();
}

bool Reader::plain_bool(const YamlNode& node, bool& value) const
{
    if (scope().interpolated.count(&node) > 0)
    {
        return false;
    }
    if (const config::ParamValue* param = param_at(node))
    {
        switch (param->kind)
        {
        case config::ParamValueKind::Bool:
            value = param->bool_value;
            return true;
        case config::ParamValueKind::Unresolved:
            if (!param->quoted && (param->text == "true" || param->text == "false"))
            {
                value = (param->text == "true");
                return true;
            }
            return false;
        default:
            return false;
        }
    }
    if (const auto b = node.as_bool())
    {
        value = *b;
        return true;
    }
    return false;
}

bool Reader::plain_integer(const YamlNode& node, std::int64_t& value) const
{
    if (scope().interpolated.count(&node) > 0)
    {
        return false;
    }
    if (const config::ParamValue* param = param_at(node))
    {
        if (const auto iv = exact_int64_value(*param))
        {
            value = *iv;
            return true;
        }
        return false;
    }
    if (const auto iv = node.as_int64())
    {
        value = *iv;
        return true;
    }
    return false;
}

bool Reader::plain_number(const YamlNode& node, double& value) const
{
    if (scope().interpolated.count(&node) > 0)
    {
        return false;
    }
    if (const config::ParamValue* param = param_at(node))
    {
        switch (param->kind)
        {
        case config::ParamValueKind::Real:
            if (std::isfinite(param->real_value))
            {
                value = param->real_value;
                return true;
            }
            return false;
        case config::ParamValueKind::Int:
            value = param->int_is_unsigned ? static_cast<double>(param->uint_value)
                                           : static_cast<double>(param->int_value);
            return std::isfinite(value);
        case config::ParamValueKind::Unresolved:
            if (!param->quoted)
            {
                if (UnresolvedCliParsers::read_number(param->text, value))
                {
                    return true;
                }
                if (const auto iv = config::detail::parse_int64(param->text))
                {
                    value = static_cast<double>(*iv);
                    return true;
                }
            }
            return false;
        default:
            return false;
        }
    }
    if (const auto rv = node.as_real())
    {
        value = *rv;
        return true;
    }
    return false;
}

bool Reader::plain_string(const YamlNode& node, std::string& value) const
{
    if (const auto it = scope().interpolated.find(&node); it != scope().interpolated.end())
    {
        value = it->second;
        return true;
    }
    if (const config::ParamValue* param = param_at(node))
    {
        if (param->kind == config::ParamValueKind::String)
        {
            value = param->text;
            return true;
        }
        if (param->kind == config::ParamValueKind::Unresolved &&
            (param->quoted || param->from_cli || is_cli_string_param(node) || !is_yaml12_non_string_literal(param->text)))
        {
            value = param->text;
            return true;
        }
        return false;
    }
    if (node.is_string())
    {
        value = node.string_value;
        return true;
    }
    return false;
}

bool Reader::is_hex_node(const YamlNode& node) const
{
    if (const config::ParamValue* param = param_at(node))
    {
        return !param->quoted && param->text.size() > 2 && param->text[0] == '0' && param->text[1] == 'x';
    }
    return node.is_int() && node.int_value.is_hex;
}

bool Reader::is_uint64_overflow_i64(const YamlNode& node) const
{
    if (const config::ParamValue* param = param_at(node))
    {
        return param->kind == config::ParamValueKind::Int && param->int_is_unsigned;
    }
    return node.is_int() && !node.int_value.fits_int64() && node.int_value.fits_uint64();
}

bool Reader::is_int64_overflow(const YamlNode& node) const
{
    if (const config::ParamValue* param = param_at(node))
    {
        if (param->kind == config::ParamValueKind::Int && param->int_is_unsigned)
        {
            return true;
        }
        if ((param->kind == config::ParamValueKind::Unresolved || param->kind == config::ParamValueKind::Real) &&
            !param->quoted && !config::detail::parse_int64(param->text))
        {
            return is_decimal_integer_text(param->text) ||
                   UnresolvedCliParsers::read_hex(param->text).kind == UnresolvedCliParsers::Hex::Kind::TooLarge;
        }
        return false;
    }
    return node.is_int() && !node.int_value.fits_int64();
}

std::string Reader::shown_value(const YamlNode& node) const
{
    if (const auto it = scope().interpolated.find(&node); it != scope().interpolated.end())
    {
        return "the text \"" + it->second + "\"";
    }
    const config::ParamValue* param = param_at(node);
    if (param == nullptr)
    {
        return config::detail::shown_yaml_value(node);
    }
    return (param->quoted ? "the text \"" + param->text + "\"" : "'" + param->text + "'") + " (the parameter " +
           param->name + ", from " + config::param_source_text(param->source) + ")";
}

std::optional<std::int64_t> Reader::millis(const YamlNode& node, const std::string& key, std::int64_t least,
                                           const std::string& meaning)
{
    record_direct_param_usage(node, ParamType::Integer);
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    std::int64_t value = 0;
    if (!plain_integer(node, value))
    {
        error_at("value", node,
                 key + " must be a whole number (" + meaning + "), not " + shown_value(node) +
                     (quoted(node) ? ": write the number without quotes" : ""));
        return std::nullopt;
    }
    if (value < least || value > config::kMaxMillis)
    {
        error_at("value", node,
                 key + " is " + std::to_string(value) + ", but it must be from " + std::to_string(least) + " to " +
                     std::to_string(config::kMaxMillis) + " (" + meaning + ")");
        return std::nullopt;
    }
    return value;
}

std::optional<std::int64_t> Reader::after_steps_count(const YamlNode& node)
{
    record_direct_param_usage(node, ParamType::Integer);
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    std::int64_t value = 0;
    if (!plain_integer(node, value))
    {
        error_at("value", node,
                 "after_steps must be a whole number (0 or more ECU steps from the end of the step before it), not " +
                     shown_value(node) +
                     (quoted(node) ? ": write the number without quotes" : overflow_hint(node)));
        return std::nullopt;
    }
    if (value < 0)
    {
        error_at("value", node,
                 "after_steps is " + std::to_string(value) +
                     ", but it must be 0 or more (ECU steps from the end of the step before it)");
        return std::nullopt;
    }
    return value;
}

StepPeriodResolution Reader::resolve_write_targets_period(const YamlNode& action_node)
{
    StepPeriodResolution out;
    if (!action_node.is_mapping() || action_node.mapping_entries.empty())
    {
        out.status = StepPeriodResolution::Status::SkippedOnError;
        return out;
    }
    if (is_inspect())
    {
        out.status = StepPeriodResolution::Status::SkippedOnError;
        return out;
    }
    std::set<std::string> seen;
    std::vector<std::string> probeAbsent;
    bool hadVariableError = false;
    for (const YamlMapEntry& entry : action_node.mapping_entries)
    {
        if (!seen.insert(entry.key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const std::size_t absentBefore = probeAbsent.size();
        const auto v = variable_by_name(entry.key, entry.key_location.line, probeAbsent);
        if (v)
        {
            if (is_standalone())
            {
                continue;
            }
            const ScenarioVariable& var = scenario_.variables[*v];
            const ScenarioParticipant& sp = scenario_.participants[var.participant];
            const CatalogParticipant* cp = variables_.catalog_participants[*v];
            const SimDuration period = cp != nullptr ? cp->step : sp.step;
            out.targets.push_back(WriteTargetPeriod{entry.key, sp.name, period, false});
        }
        else if (probeAbsent.size() > absentBefore)
        {
            const std::string& participant = variables_.absent.at(entry.key);
            const auto cp = std::find_if(catalog_.begin(), catalog_.end(),
                                         [&participant](const CatalogParticipant& c) { return c.name == participant; });
            if (cp != catalog_.end() && !cp->not_in_variant && cp->unusable.empty() && cp->step > SimDuration::zero())
            {
                out.targets.push_back(WriteTargetPeriod{entry.key, participant, cp->step, false});
            }
            else
            {
                out.targets.push_back(
                    WriteTargetPeriod{entry.key, participant, SimDuration::zero(), cp != catalog_.end() && cp->not_in_variant});
            }
        }
        else
        {
            hadVariableError = true;
        }
    }
    if (hadVariableError)
    {
        out.status = StepPeriodResolution::Status::SkippedOnError;
        return out;
    }
    if (is_standalone())
    {
        out.status = StepPeriodResolution::Status::Unverified;
        return out;
    }
    if (out.targets.empty())
    {
        out.status = StepPeriodResolution::Status::SkippedOnError;
        return out;
    }
    const bool anyUnknown = std::any_of(out.targets.begin(), out.targets.end(),
                                        [](const WriteTargetPeriod& t) { return t.period <= SimDuration::zero(); });
    if (anyUnknown)
    {
        out.status = StepPeriodResolution::Status::Unknown;
        return out;
    }
    const SimDuration firstPeriod = out.targets.front().period;
    const bool anyDifferent = std::any_of(out.targets.begin(), out.targets.end(),
                                          [firstPeriod](const WriteTargetPeriod& t) { return t.period != firstPeriod; });
    if (anyDifferent)
    {
        out.status = StepPeriodResolution::Status::Mixed;
        return out;
    }
    out.status = StepPeriodResolution::Status::Resolved;
    out.period = firstPeriod;
    return out;
}

AfterStepsResolution Reader::resolve_after_steps_delay(const YamlNode& after_steps_node, std::int64_t count,
                                                       const YamlNode& action_node, std::int64_t& delay_ms_out)
{
    delay_ms_out = 0;
    const StepPeriodResolution res = resolve_write_targets_period(action_node);
    switch (res.status)
    {
    case StepPeriodResolution::Status::SkippedOnError:
        return AfterStepsResolution::Error;
    case StepPeriodResolution::Status::Unverified:
        add(config::Severity::Note, "scenario-after-steps-unverified", after_steps_node.location.line,
            "after_steps (" + std::to_string(count) +
                ") is not verified without a configuration file: target ECU step periods are unknown here, so "
                "after_steps is not converted to a millisecond delay; run check with simulation.yaml to verify "
                "periods and timing",
            {}, {}, after_steps_node.location.column, after_steps_node.path);
        return AfterStepsResolution::Unverified;
    case StepPeriodResolution::Status::Unknown:
    {
        std::vector<std::string> items;
        for (const WriteTargetPeriod& t : res.targets)
        {
            if (t.period <= SimDuration::zero())
            {
                items.push_back(t.variable + " (participant '" + t.participant + "': " +
                                (t.not_in_variant
                                     ? (context_.variant.empty() ? std::string("not in variant")
                                                                 : "not in variant " + context_.variant)
                                     : std::string("step period is not known")) +
                                ")");
            }
        }
        error_at("scenario-time", after_steps_node,
                 "after_steps cannot determine the target step period because " + config::detail::join(items) +
                     " has no known period (after_steps does not fall back to time_step_ms or 1 ms): use after_ms "
                     "instead, or restrict the scenario with only");
        return AfterStepsResolution::Error;
    }
    case StepPeriodResolution::Status::Mixed:
    {
        struct Group
        {
            std::string participant;
            SimDuration period;
            std::vector<std::string> variables;
        };
        std::vector<Group> groups;
        for (const WriteTargetPeriod& t : res.targets)
        {
            auto it = std::find_if(groups.begin(), groups.end(), [&](const Group& g) {
                return g.participant == t.participant && g.period == t.period;
            });
            if (it == groups.end())
            {
                groups.push_back(Group{t.participant, t.period, {t.variable}});
            }
            else
            {
                it->variables.push_back(t.variable);
            }
        }
        std::vector<std::string> described;
        described.reserve(groups.size());
        for (const Group& g : groups)
        {
            described.push_back(config::detail::join(g.variables) + " (participant '" + g.participant + "', " +
                                span_text(g.period) + ")");
        }
        error_at("scenario-time", after_steps_node,
                 "after_steps cannot be used when a step writes targets with different periods: " +
                     config::detail::join(described) +
                     "; split into separate steps per period (or per-period branches), or use after_ms");
        return AfterStepsResolution::Error;
    }
    case StepPeriodResolution::Status::Resolved:
    {
        const FixedDelayResult conv = convert_after_steps_to_delay_ms(count, res.period);
        switch (conv.error)
        {
        case FixedDelayError::None:
            delay_ms_out = conv.delay_ms;
            return AfterStepsResolution::Resolved;
        case FixedDelayError::UnknownPeriod:
            error_at("scenario-time", after_steps_node,
                     "after_steps cannot determine the target step period (after_steps does not fall back to "
                     "time_step_ms or 1 ms): use after_ms instead");
            return AfterStepsResolution::Error;
        case FixedDelayError::MultiplicationOverflow:
            error_at("scenario-time", after_steps_node,
                     "after_steps (" + std::to_string(count) + ") x " + span_text(res.period) +
                         " exceeds the maximum virtual time (" + std::to_string(config::kMaxMillis) +
                         " ms): lower after_steps");
            return AfterStepsResolution::Error;
        case FixedDelayError::SubMillisecondUnit:
            error_at("scenario-time", after_steps_node,
                     "after_steps (" + std::to_string(count) + ") x " + span_text(res.period) + " is " +
                         span_text(conv.exact_ns) +
                         ", which cannot be converted to a whole number of milliseconds without rounding: use a "
                         "step count that equals whole milliseconds, or specify after_ms");
            return AfterStepsResolution::Error;
        }
    }
    }
    return AfterStepsResolution::Error;
}

void Reader::read_steps(const YamlNode& node, std::optional<InheritedTiming> first_timing, bool* aborted)
{
    if (!node.is_sequence() || node.sequence_items.empty())
    {
        error_at("value", node,
                 "steps must be a list with at least one step (- set: ..., - expect: ...), not " +
                     (node.is_sequence() ? std::string("an empty list") : shown_value(node)));
        return;
    }
    bool first = true;
    for (const auto& childPtr : node.sequence_items)
    {
        const YamlNode& child = *childPtr;
        if (!scopes_.is_root())
        {
            if (scopes_.expanded_steps >= kMaxExpandedSteps)
            {
                if (!scopes_.too_many_expanded_steps)
                {
                    scopes_.too_many_expanded_steps = true;
                    error_at("scenario-template-steps", child,
                             "template expansion exceeded the maximum of " + std::to_string(kMaxExpandedSteps) +
                                 " steps: reduce template nesting or step counts");
                }
                scopes_.caller_template_params_incomplete = true;
                timeline_.end_known = false;
                if (aborted != nullptr)
                {
                    *aborted = true;
                }
                return;
            }
            ++scopes_.expanded_steps;
        }
        read_step(child, first ? first_timing : std::nullopt);
        first = false;
        if (scopes_.too_many_expanded_steps)
        {
            scopes_.caller_template_params_incomplete = true;
            if (aborted != nullptr)
            {
                *aborted = true;
            }
            return;
        }
    }
}

void Reader::read_step(const YamlNode& node, std::optional<InheritedTiming> inherited)
{
    const std::size_t line = node.location.line;
    if (!node.is_mapping())
    {
        ++out_.steps;
        error_at("value", node,
                 "a step must be a mapping with one of " + config::detail::join(kActionKeys) + ", not " +
                     shown_value(node));
        timeline_.end_known = false; // what it would have been is not known
        return;
    }
    ScenarioStep step;
    step.file = current_file();
    step.line = line;
    step.call_stack = scopes_.active_templates;
    StepReadState state;
    std::set<std::string> seen;
    std::map<std::string, const YamlNode*> nodes;
    for (const YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            if (key == "template" || key == "params")
            {
                scopes_.caller_template_params_incomplete = true;
            }
            continue; // yaml-duplicate-key already emitted
        }
        if (std::find(kStepKeys.begin(), kStepKeys.end(), key) == kStepKeys.end())
        {
            if (key == "parameters")
            {
                error_at("unknown-key", entry,
                         "unknown key 'parameters': pass template arguments with 'params:' (parameters: declares "
                         "formal parameters inside a template file)");
            }
            else
            {
                unknown_key(entry, "", kStepKeys);
            }
            continue;
        }
        nodes.emplace(key, entry.value.get());
    }
    std::vector<std::string> actions;
    for (const auto& action : kActionKeys)
    {
        if (nodes.count(action) > 0)
        {
            actions.push_back(action);
        }
    }
    // An expect beside a ramp or a wave: true all through it.
    const bool beside =
        actions.size() == 2 && (actions.front() == "ramp" || actions.front() == "wave") && actions.back() == "expect";
    if (beside)
    {
        actions.pop_back();
    }
    if (actions.size() != 1)
    {
        ++out_.steps;
        if (nodes.count("template") > 0 || nodes.count("params") > 0)
        {
            scopes_.caller_template_params_incomplete = true;
        }
        error_at("value", node,
                 actions.empty() ? "the step does nothing: give it one of " + config::detail::join(kActionKeys)
                                 : "the step has " + config::detail::join(actions) +
                                       ": a step does one thing; make a step of each");
        timeline_.end_known = false;
        return;
    }
    const std::string& action = actions.front();
    const bool isTemplate = action == "template";
    if (!isTemplate)
    {
        ++out_.steps;
        step.kind = action == "set"          ? StepKind::Set
                    : action == "ramp"       ? StepKind::Ramp
                    : action == "wave"       ? StepKind::Wave
                    : action == "dither"     ? StepKind::Dither
                    : action == "expect"     ? StepKind::Expect
                    : action == "expect_can" ? StepKind::ExpectCan
                                             : StepKind::WaitUntil;
    }

    if (nodes.count("name") > 0)
    {
        const YamlNode& nameNode = *nodes.at("name");
        if (!has_contract_error_at(nameNode))
        {
            std::string resolved;
            if (!plain_string(nameNode, resolved))
            {
                error_at("value", nameNode, "step name must be a non-empty text, not " + shown_value(nameNode));
            }
            else
            {
                const auto control = std::find_if(resolved.begin(), resolved.end(), [](char c) {
                    return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
                });
                if (control != resolved.end() || !vehicle_sil::detail::is_utf8(resolved))
                {
                    char code[8];
                    std::snprintf(code, sizeof(code), "%02X",
                                  control != resolved.end() ? static_cast<unsigned char>(*control) : 0);
                    error_at("value", nameNode,
                             std::string("step name must be text on one line") +
                                 (control != resolved.end()
                                      ? std::string(" (it has the control character U+00") + code + ")"
                                      : std::string(" (it is not UTF-8)")) +
                                 ": write the name without it");
                }
                else if (!has_non_whitespace_utf8(resolved))
                {
                    error_at("value", nameNode, "step name must not be empty or whitespace-only");
                }
                else
                {
                    step.name = std::move(resolved);
                }
            }
        }
    }

    // The keys that go with the action.
    const auto only_with = [&](const std::string& key, bool allowed, const std::string& with) {
        if (nodes.count(key) > 0 && !allowed)
        {
            error_at("value", *nodes.at(key), key + " goes with " + with + ", not with " + action + ": remove it");
            nodes.erase(key);
        }
    };
    if (beside)
    {
        for (const char* name : {"within_ms", "hold_for_ms"})
        {
            const std::string key = name;
            if (nodes.count(key) > 0)
            {
                error_at("value", *nodes.at(key),
                         key + " does not go with an expect beside a " + action +
                             ": that expect must be true all through the " + action +
                             ", from its time to its end; remove " + key +
                             ", or make the expect a step of its own after the " + action);
                nodes.erase(key);
            }
        }
    }
    only_with("after_steps",
              !isTemplate && (step.kind == StepKind::Set || step.kind == StepKind::Ramp || step.kind == StepKind::Wave),
              "set, ramp and wave");
    only_with("timeout_ms", !isTemplate && step.kind == StepKind::WaitUntil, "wait_until");
    only_with("within_ms", !isTemplate && (step.kind == StepKind::Expect || step.kind == StepKind::ExpectCan),
              "expect and expect_can");
    only_with("hold_for_ms", !isTemplate && step.kind == StepKind::Expect, "expect");
    only_with("undersampled", !isTemplate && (step.kind == StepKind::Wave || step.kind == StepKind::Dither),
              "wave and dither");
    if (!isTemplate && nodes.count("params") > 0)
    {
        scopes_.caller_template_params_incomplete = true;
    }
    only_with("params", isTemplate, "template");
    bool undersampledOk = false;
    if (nodes.count("undersampled") > 0)
    {
        const YamlNode& said = *nodes.at("undersampled");
        if (!has_contract_error_at(said))
        {
            std::string word;
            undersampledOk = plain_string(said, word) && word == "ok";
            if (!undersampledOk)
            {
                error_at("value", said,
                         std::string("undersampled must be ok (run the step's ") +
                             (step.kind == StepKind::Dither ? "dithers" : "waves") +
                             " as they are, also where they change faster than their ECU steps), not " +
                             shown_value(said) + ": write undersampled: ok, or remove it");
            }
        }
    }

    // The time.
    std::optional<std::int64_t> time; // as far as it is known before the run
    const bool hasAt = nodes.count("at_ms") > 0;
    const bool hasAfter = nodes.count("after_ms") > 0;
    const bool hasAfterSteps = nodes.count("after_steps") > 0;
    const int timeKeyCount = (hasAt ? 1 : 0) + (hasAfter ? 1 : 0) + (hasAfterSteps ? 1 : 0);
    bool validCallTime = true;
    bool unverifiedAfterSteps = false;
    std::int64_t unverifiedAfterStepsCount = 0;
    if (timeKeyCount > 1)
    {
        if (hasAt && hasAfter && !hasAfterSteps)
        {
            error_at("value", *nodes.at("after_ms"),
                     "the step has at_ms and after_ms: give it one time, at_ms (the virtual time) or after_ms (from the "
                     "end of the step before it)");
        }
        else if (hasAt && hasAfter && hasAfterSteps)
        {
            error_at("value", *nodes.at("after_steps"),
                     "the step has at_ms, after_ms and after_steps: give it one time, at_ms, after_ms or after_steps");
        }
        else if (hasAt && hasAfterSteps)
        {
            error_at("value", *nodes.at("after_steps"),
                     "the step has at_ms and after_steps: give it one time, at_ms (the virtual time) or after_steps "
                     "(ECU steps from the end of the step before it)");
        }
        else
        {
            error_at("value", *nodes.at("after_steps"),
                     "the step has after_ms and after_steps: give it one time, after_ms or after_steps (from the end "
                     "of the step before it)");
        }
        validCallTime = false;
    }
    else if (hasAt)
    {
        const YamlNode& atNode = *nodes.at("at_ms");
        const auto ownAt = millis(atNode, "at_ms", 0, "the virtual time of the step in milliseconds");
        const std::string templateHint =
            !scopes_.is_root()
                ? " (inside a template, at_ms is still the scenario's absolute time; use after_ms for time from the previous step)"
                : "";
        if (!ownAt)
        {
            validCallTime = false;
        }
        else if (inherited && inherited->at_ms && *ownAt < *inherited->at_ms)
        {
            error_at("scenario-time", atNode,
                     "at_ms is " + std::to_string(*ownAt) + ", before the template call's at_ms (" +
                         std::to_string(*inherited->at_ms) + " ms)" + templateHint);
            validCallTime = false;
        }
        else if (!timeline_.end_known)
        {
            if (timeline_.wait_line > 0)
            {
                error_at("scenario-time", atNode,
                         "at_ms after a step that waits (" + loc_text(timeline_.wait_file, timeline_.wait_line) +
                             "): when that step ends is not known before the run; give this step after_ms (from the "
                             "end of the step before it) instead" +
                             templateHint);
                validCallTime = false;
            }
            else if (timeline_.unverified_after_steps)
            {
                const std::int64_t minPrev =
                    saturating_add_i64(timeline_.min_end_ms, inherited ? inherited->after_ms : 0);
                if (*ownAt < minPrev)
                {
                    error_at("scenario-time", atNode,
                             "at_ms is " + std::to_string(*ownAt) + ", before the end of the step before it (" +
                                 std::to_string(minPrev) +
                                 " ms): the steps run in the order of the file, and time does not go back; reorder the "
                                 "steps or raise at_ms" +
                                 templateHint);
                    validCallTime = false;
                }
                else
                {
                    step.at_ms = ownAt;
                    time = *ownAt;
                    timeline_.end_known = true;
                    timeline_.unverified_after_steps = false;
                }
            }
            else
            {
                validCallTime = false;
            }
        }
        else
        {
            const std::int64_t prevEnd = saturating_add_i64(timeline_.end_ms, inherited ? inherited->after_ms : 0);
            if (*ownAt < prevEnd)
            {
                error_at("scenario-time", atNode,
                         "at_ms is " + std::to_string(*ownAt) + ", before the end of the step before it (" +
                             std::to_string(prevEnd) +
                             " ms): the steps run in the order of the file, and time does not go back; reorder the "
                             "steps or raise at_ms" +
                             templateHint);
                validCallTime = false;
            }
            else
            {
                step.at_ms = ownAt;
                time = *ownAt;
            }
        }
    }
    else
    {
        std::int64_t ownAfter = 0;
        bool afterStepsFailed = false;
        if (hasAfter)
        {
            ownAfter = millis(*nodes.at("after_ms"), "after_ms", 0,
                              "milliseconds of virtual time from the end of the step before it")
                           .value_or(0);
        }
        else if (hasAfterSteps)
        {
            const YamlNode& afterStepsNode = *nodes.at("after_steps");
            if (const auto count = after_steps_count(afterStepsNode))
            {
                const AfterStepsResolution res =
                    resolve_after_steps_delay(afterStepsNode, *count, *nodes.at(action), ownAfter);
                if (res == AfterStepsResolution::Unverified)
                {
                    unverifiedAfterSteps = true;
                    unverifiedAfterStepsCount = *count;
                    timeline_.end_known = false;
                    timeline_.unverified_after_steps = true;
                }
                else if (res == AfterStepsResolution::Error)
                {
                    afterStepsFailed = true;
                    timeline_.end_known = false;
                }
            }
            else
            {
                afterStepsFailed = true;
                timeline_.end_known = false;
            }
        }
        if (inherited && inherited->at_ms)
        {
            step.at_ms = saturating_add_i64(*inherited->at_ms, ownAfter);
            if (!unverifiedAfterSteps && !afterStepsFailed && timeline_.end_known)
            {
                time = *step.at_ms;
            }
        }
        else
        {
            step.after_ms = saturating_add_i64(inherited ? inherited->after_ms : 0, ownAfter);
            if (!unverifiedAfterSteps && !afterStepsFailed && timeline_.end_known)
            {
                time = saturating_add_i64(timeline_.end_ms, step.after_ms);
            }
        }
    }

    if (isTemplate)
    {
        std::optional<InheritedTiming> callTiming;
        if (validCallTime)
        {
            callTiming = InheritedTiming{step.at_ms, step.after_ms};
        }
        read_template_step(nodes, step.name, callTiming, validCallTime, line);
        return;
    }

    std::int64_t length = 0; // of a step whose end is known before the run
    state.beside = beside;
    switch (step.kind)
    {
    case StepKind::Set: read_set(*nodes.at("set"), step, state, time); break;
    case StepKind::Ramp: length = read_ramp(*nodes.at("ramp"), step, state, time); break;
    case StepKind::Wave: length = read_wave(*nodes.at("wave"), step, state, time, undersampledOk); break;
    case StepKind::Dither: read_dither(*nodes.at("dither"), step, state, undersampledOk); break;
    case StepKind::Expect:
    case StepKind::WaitUntil:
        read_conditions(*nodes.at(action), step, state, action);
        if (step.kind == StepKind::WaitUntil)
        {
            if (nodes.count("timeout_ms") == 0)
            {
                error("missing-key", line,
                      "wait_until needs timeout_ms: how long to wait at most, in milliseconds of virtual time (when it "
                      "passes, the step fails)");
            }
            else
            {
                step.within_ms =
                    millis(*nodes.at("timeout_ms"), "timeout_ms", 1, "milliseconds of virtual time to wait at most");
            }
        }
        else if (nodes.count("within_ms") > 0 && nodes.count("hold_for_ms") > 0)
        {
            error_at("value", *nodes.at("hold_for_ms"),
                     "the step has within_ms and hold_for_ms: within_ms says \"true at some time within\", hold_for_ms "
                     "\"true all the time\"; make a step of each");
        }
        else if (nodes.count("within_ms") > 0)
        {
            step.within_ms = millis(*nodes.at("within_ms"), "within_ms", 1,
                                    "milliseconds of virtual time in which it must become true");
        }
        else if (nodes.count("hold_for_ms") > 0)
        {
            step.hold_for_ms = millis(*nodes.at("hold_for_ms"), "hold_for_ms", 1,
                                      "milliseconds of virtual time for which it must stay true");
            length = step.hold_for_ms.value_or(0);
        }
        break;
    case StepKind::ExpectCan:
        if (nodes.count("within_ms") == 0)
        {
            error("missing-key", line,
                  "expect_can needs within_ms: how long to wait at most for a matching CAN/J1939 message, in "
                  "milliseconds of virtual time");
        }
        else
        {
            step.within_ms = millis(*nodes.at("within_ms"), "within_ms", 1,
                                    "milliseconds of virtual time to wait for a matching CAN/J1939 message");
        }
        read_expect_can(*nodes.at("expect_can"), step);
        break;
    }
    // The absent variables of the ramp or the wave, before those of the expect beside it.
    state.motion_absent = state.absent.size();
    if (beside)
    {
        read_conditions(*nodes.at("expect"), step, state, "expect");
    }
    // Only the expect uses what is absent: the ramp or wave runs, unchecked.
    state.unchecked = beside && state.motion_absent == 0 && !state.absent.empty();
    step.text = step_text(step, state);
    const bool checks =
        beside || step.kind == StepKind::Expect || step.kind == StepKind::WaitUntil || step.kind == StepKind::ExpectCan;
    if (checks)
    {
        timeline_.checks.push_back(CheckRef{step.file, line});
    }
    if (state.unchecked)
    {
        step.expect_skipped = skip_reason(state.absent);
        step.conditions.clear();
        timeline_.skipped_checks.push_back(CheckRef{step.file, line});
        ++timeline_.unchecked_checks;
        ++out_.unchecked_expects;
        report_skip(step, state,
                    "the " + std::string(step_kind_name(step.kind)) + " runs; its expect is not checked (" + step.text +
                        "): " + step.expect_skipped);
    }
    else if (!state.absent.empty())
    {
        skip(step, state);
        step.skipped_ms = length;
        if (checks)
        {
            timeline_.skipped_checks.push_back(CheckRef{step.file, line});
        }
    }
    // The latest and earliest times this step can end.
    const std::int64_t minBase =
        time ? *time
             : (inherited && inherited->at_ms ? std::max(timeline_.min_end_ms, *inherited->at_ms)
                                              : saturating_add_i64(timeline_.min_end_ms, step.after_ms));
    const std::int64_t latestBase =
        time ? *time
             : (inherited && inherited->at_ms ? std::max(timeline_.latest_ms, *inherited->at_ms)
                                              : saturating_add_i64(timeline_.latest_ms, step.after_ms));
    timeline_.min_end_ms = saturating_add_i64(minBase, length);
    timeline_.latest_ms = saturating_add_i64(saturating_add_i64(latestBase, length), step.within_ms.value_or(0));
    if (timeline_.latest_ms > config::kMaxMillis && !timeline_.too_long)
    {
        timeline_.too_long = true;
        error("scenario-time", line,
              "the scenario can last " + std::to_string(timeline_.latest_ms) +
                  " ms up to the end of this step, more than the longest time (" + std::to_string(config::kMaxMillis) +
                  " ms): shorten the times (after_ms, over_ms, for_ms, hold_for_ms, the timeouts) of the steps up to "
                  "here");
    }
    if (step.waits() || step.kind == StepKind::WaitUntil || step.kind == StepKind::ExpectCan)
    {
        if (timeline_.end_known || timeline_.wait_line == 0)
        {
            timeline_.wait_file = current_file();
            timeline_.wait_line = line;
        }
        timeline_.end_known = false;
        timeline_.unverified_after_steps = false;
    }
    else if (time)
    {
        timeline_.end_ms = saturating_add_i64(*time, length);
    }
    if (step.skipped.empty())
    {
        note_lines(step, state, time);
    }
    if (unverifiedAfterSteps && unverifiedAfterStepsCount > 0)
    {
        timeline_.same_time_reads.clear();
        timeline_.same_time_warned.clear();
        timeline_.same_time_at.reset();
        timeline_.same_time_active = false;
    }
    check_same_time_order(step, time, length);
    scenario_.steps.push_back(std::move(step));
}

void Reader::check_same_time_order(const ScenarioStep& step, std::optional<std::int64_t> time, std::int64_t length)
{
    bool sameGroup = false;
    if (time)
    {
        sameGroup = timeline_.same_time_active && timeline_.same_time_at && *timeline_.same_time_at == *time;
        if (!sameGroup)
        {
            timeline_.same_time_reads.clear();
            timeline_.same_time_warned.clear();
            timeline_.same_time_at = *time;
            timeline_.same_time_active = true;
        }
    }
    else if (!timeline_.end_known && step.after_ms == 0 && timeline_.same_time_active && !timeline_.same_time_at)
    {
        sameGroup = true;
    }
    else
    {
        timeline_.same_time_reads.clear();
        timeline_.same_time_warned.clear();
        timeline_.same_time_at.reset();
        timeline_.same_time_active = !timeline_.end_known;
    }

    if (step.skipped.empty())
    {
        const auto check_write = [&](std::size_t var, std::size_t writeLine) {
            const auto it = timeline_.same_time_reads.find(var);
            if (it == timeline_.same_time_reads.end() || !timeline_.same_time_warned.insert(var).second)
            {
                return;
            }
            const std::string& varText = scenario_.variables[var].text;
            const std::string atText = time ? " (" + std::to_string(*time) + " ms)" : std::string{};
            const std::string readLoc = loc_text(it->second.file, it->second.line);
            add(config::Severity::Warning, "scenario-same-time-order", writeLine > 0 ? writeLine : step.line,
                "'" + varText + "' is written here at the same virtual time" + atText + " as an earlier expect (" +
                    readLoc +
                    "): writes at time T are applied before conditions at time T are evaluated, so the expect sees "
                    "the written value; put the write first or add after_ms/at_ms to separate them",
                scenario_.participants[scenario_.variables[var].participant].name);
        };
        for (const ScenarioWrite& w : step.writes)
        {
            check_write(w.variable, w.line);
        }
        for (const ScenarioMotion& m : step.motions)
        {
            const bool preservesValueAtStart =
                m.shape && m.shape->uses_base() && !m.base.has_value() &&
                m.shape->value(SimDuration{}, 0.0) == 0.0 && m.shape->value(SimDuration{}, 1.0) == 1.0;
            if (!preservesValueAtStart)
            {
                check_write(m.variable, m.line);
            }
        }
        for (const ScenarioOverlay& o : step.overlays)
        {
            check_write(o.variable, o.line);
        }

        const auto note_read = [&](std::size_t var, std::size_t readLine) {
            if (timeline_.same_time_reads.find(var) == timeline_.same_time_reads.end())
            {
                timeline_.same_time_reads.emplace(var, SameTimeRead{step.file, readLine > 0 ? readLine : step.line});
            }
        };
        for (const ScenarioCondition& cond : step.conditions)
        {
            note_read(cond.variable, cond.line);
            for (const ScenarioComparison& cmp : cond.all)
            {
                if (cmp.rhs_variable)
                {
                    note_read(*cmp.rhs_variable, cond.line);
                }
            }
        }
    }

    const std::int64_t stepDuration = !step.skipped.empty() ? step.skipped_ms : length;
    if (stepDuration > 0 || step.waits() || step.kind == StepKind::WaitUntil || step.kind == StepKind::ExpectCan)
    {
        timeline_.same_time_reads.clear();
        timeline_.same_time_warned.clear();
        timeline_.same_time_at.reset();
        timeline_.same_time_active = false;
    }
}

void Reader::report_skip(const ScenarioStep& step, const StepReadState& state, std::string message)
{
    const bool mixed = state.present_reference && !state.absent.empty();
    add(mixed ? config::Severity::Warning : config::Severity::Note,
        mixed ? "scenario-mixed-absent" : "scenario-step-skipped", step.line, std::move(message));
}

void Reader::skip(ScenarioStep& step, const StepReadState& state)
{
    step.skipped = skip_reason(state.absent);
    step.writes.clear();
    step.motions.clear();
    step.overlays.clear();
    step.conditions.clear();
    ++out_.skipped;
    report_skip(step, state,
                "the step is skipped (" + step.text + "): " + step.skipped +
                    "; the other steps run, also those that would need what this one does");
}

std::string Reader::skip_reason(const std::vector<std::string>& absent) const
{
    std::vector<std::string> names;
    std::vector<std::string> owners;
    std::vector<std::string> leftOut;
    for (const std::string& name : absent)
    {
        const std::string& owner = variables_.absent.at(name);
        if (variables_.left_out.count(owner) > 0)
        {
            if (std::find(leftOut.begin(), leftOut.end(), "'" + owner + "'") == leftOut.end())
            {
                leftOut.push_back("'" + owner + "'");
            }
        }
        else if (std::find(names.begin(), names.end(), name) == names.end())
        {
            names.push_back(name);
            owners.push_back("'" + owner + "'");
        }
    }
    owners.erase(std::unique(owners.begin(), owners.end()), owners.end());
    const bool one = names.size() == 1;
    std::string out;
    if (!leftOut.empty())
    {
        out = (leftOut.size() == 1 ? "participant " + leftOut.front() + " is"
                                   : "the participants " + config::detail::join(leftOut) + " are") +
              " not in the variant " + context_.variant + " (enabled: false in that variant)";
    }
    if (!names.empty())
    {
        out += (out.empty() ? "" : "; ") + config::detail::join(names) +
               (one ? " is absent: participant " : " are absent: ") +
               (one ? owners.front() + " does not have it"
                    : "the participants " + config::detail::join(owners) + " do not have them") +
               (context_.variant.empty() ? " in this configuration" : " in the variant " + context_.variant) +
               " (absent: true in " + (one ? "its" : "their") + " variables)";
    }
    return out;
}

void Reader::read_set(const YamlNode& node, ScenarioStep& step, StepReadState& state,
                      const std::optional<std::int64_t>& time)
{
    if (!node.is_mapping() || node.mapping_entries.empty())
    {
        error_at("value", node,
                 "set must be a mapping of variables to values ({ " + example_variable() + ": 1 }), not " +
                     shown_value(node));
        return;
    }
    std::set<std::string> seen;
    for (const YamlMapEntry& entry : node.mapping_entries)
    {
        if (!seen.insert(entry.key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const std::size_t absentBefore = state.absent.size();
        const auto v = variable(entry, state);
        if (!v)
        {
            if (state.absent.size() > absentBefore)
            {
                (void)untyped_value_of(*entry.value, entry.key, "the value");
            }
            continue;
        }
        if (!writable(*v, entry.key_location.line, time))
        {
            continue;
        }
        const YamlNode& valNode = *entry.value;
        if (const auto value = value_of(valNode, *v, "the value", true))
        {
            const ScenarioVariable& var = scenario_.variables[*v];
            if (var.type == control::ValueType::Integer || var.type == control::ValueType::Real)
            {
                const auto* iv = std::get_if<std::int64_t>(&*value);
                if (!is_standalone() || iv != nullptr || std::holds_alternative<double>(*value))
                {
                    note_base(state, *v, as_number(*value), valNode.location.line, true,
                              iv != nullptr ? std::optional<std::int64_t>{*iv} : std::nullopt);
                }
            }
            step.writes.push_back(
                ScenarioWrite{*v, *value, var.text + " = " + value_text(*value, &var), entry.key_location.line});
        }
    }
}

std::int64_t Reader::skipped_over_ms(const YamlNode& node)
{
    if (!node.is_mapping())
    {
        return 0;
    }
    if (const YamlNode* overMs = node.find("over_ms"))
    {
        return millis(*overMs, "over_ms", 1, "milliseconds of virtual time the ramp takes").value_or(0);
    }
    return 0;
}

std::int64_t Reader::read_ramp(const YamlNode& node, ScenarioStep& step, StepReadState& state,
                               const std::optional<std::int64_t>& time)
{
    std::int64_t longest = 0;
    if (!node.is_mapping() || node.mapping_entries.empty())
    {
        error_at("value", node,
                 "ramp must be a mapping of variables to { to: <value>, over_ms: <milliseconds> }, not " +
                     shown_value(node));
        return longest;
    }
    std::set<std::string> seen;
    for (const YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& name = entry.key;
        if (!seen.insert(name).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const std::size_t absentBefore = state.absent.size();
        const auto v = variable(entry, state);
        const YamlNode& child = *entry.value;
        if (!v)
        {
            if (state.absent.size() > absentBefore)
            {
                longest = std::max(longest, skipped_over_ms(child));
            }
            continue;
        }
        const std::size_t line = entry.key_location.line;
        bool good = writable(*v, line, time, "ramp");
        const ScenarioVariable& var = scenario_.variables[*v];
        if (good && var.type != control::ValueType::Integer && var.type != control::ValueType::Real)
        {
            error_at("scenario-value", entry,
                     "ramp needs a number, and " + var.text + " is " +
                         (var.type == control::ValueType::Bool ? "a bool" : "an enum") + ": use set");
            good = false;
        }
        if (!child.is_mapping())
        {
            error_at("value", child,
                     "ramp of " + name + " must be { to: <value>, over_ms: <milliseconds> }, not " +
                         shown_value(child));
            continue;
        }
        ScenarioMotion ramp;
        ramp.variable = *v;
        ramp.line = line;
        double to = 0.0;
        std::size_t toLine = line;
        std::optional<std::int64_t> toExact;
        std::optional<std::tuple<double, std::size_t, std::optional<std::int64_t>>> fromVal;
        bool hasTo = false;
        bool hasOver = false;
        std::set<std::string> keys;
        for (const YamlMapEntry& partEntry : child.mapping_entries)
        {
            const std::string& key = partEntry.key;
            if (!keys.insert(key).second)
            {
                continue; // yaml-duplicate-key already emitted
            }
            const YamlNode& part = *partEntry.value;
            if (key == "over_ms")
            {
                if (const auto ms = millis(part, "over_ms", 1, "milliseconds of virtual time the ramp takes"))
                {
                    ramp.length_ms = *ms;
                    hasOver = true;
                }
                else
                {
                    good = false;
                }
            }
            else if (key == "to" || key == "from")
            {
                if (!good)
                {
                    hasTo = hasTo || key == "to";
                    continue;
                }
                std::optional<std::int64_t> exact;
                if (const auto d = level(part, *v, key, "the ramp", nullptr, LevelKind::Numeric, &exact))
                {
                    if (key == "to")
                    {
                        to = *d;
                        toLine = part.location.line;
                        toExact = exact;
                    }
                    else
                    {
                        ramp.base = *d;
                        fromVal = std::tuple{*d, part.location.line, exact};
                    }
                }
                else
                {
                    good = false;
                }
                hasTo = hasTo || key == "to";
            }
            else
            {
                unknown_key(partEntry, "ramp of " + name + ": ", kRampKeys);
            }
        }
        if (!hasTo)
        {
            error("missing-key", line, "ramp of " + name + " needs to: the value at the end of the ramp");
        }
        if (keys.count("over_ms") == 0)
        {
            error("missing-key", line,
                  "ramp of " + name + " needs over_ms: how long the ramp takes, in milliseconds of virtual time");
        }
        if (!hasTo || !hasOver)
        {
            continue;
        }
        if (good)
        {
            longest = std::max(longest, ramp.length_ms);
            const bool isInt = !is_standalone() && var.type == control::ValueType::Integer;
            ramp.shape = detail::ramp_shape(to, std::chrono::milliseconds(ramp.length_ms), isInt);
            ramp.hint = "give the ramp from: <value>";
            ramp.described.type = "ramp";
            ramp.described.values = {{"to", to}, {"over_ms", ramp.length_ms}};
            ramp.text = var.text + (ramp.base ? " from " + number_text(*ramp.base) : "") + " to " +
                        number_text(to) + " over " + std::to_string(ramp.length_ms) + " ms";
            if (fromVal)
            {
                note_base(state, *v, std::get<0>(*fromVal), std::get<1>(*fromVal), false, std::get<2>(*fromVal));
            }
            note_base(state, *v, to, toLine, true, toExact);
            step.motions.push_back(std::move(ramp));
        }
    }
    return longest;
}

std::string Reader::step_text(const ScenarioStep& step, const StepReadState& state) const
{
    if (step.kind == StepKind::ExpectCan)
    {
        return expect_can_step_text(step);
    }
    std::string out = step_kind_name(step.kind);
    bool first = true;
    const auto sep = [&] { return std::exchange(first, false) ? " " : "; "; };
    const auto absent = [&](std::size_t from, std::size_t to, bool in_conditions) {
        for (std::size_t i = from; i < to; ++i)
        {
            const std::string& name = state.absent[i];
            if (in_conditions && state.condition_formatted_absent.count(name) > 0 &&
                state.condition_bare_absent.count(name) == 0)
            {
                continue;
            }
            if (std::find(state.absent.begin() + static_cast<std::ptrdiff_t>(from),
                          state.absent.begin() + static_cast<std::ptrdiff_t>(i), name) ==
                state.absent.begin() + static_cast<std::ptrdiff_t>(i))
            {
                out += sep() + name;
            }
        }
    };
    const std::size_t motion = state.beside ? state.motion_absent : state.absent.size();
    const bool standaloneCond = !state.beside && (step.kind == StepKind::Expect || step.kind == StepKind::WaitUntil);
    absent(0, motion, standaloneCond);
    for (const auto& w : step.writes)
    {
        const ScenarioVariable& var = scenario_.variables[w.variable];
        out += sep() + (w.text.empty() ? var.text + " = " + value_text(w.value, &var) : w.text);
    }
    for (const auto& r : step.motions)
    {
        out += sep() + r.text;
    }
    for (const auto& o : step.overlays)
    {
        out += sep() + o.text;
    }
    if (state.beside)
    {
        out += state.unchecked ? ", expect not checked:" : ", expecting";
        first = true;
        absent(motion, state.absent.size(), true);
    }
    for (const auto& c : step.conditions)
    {
        out += sep() + c.text;
    }
    if (step.kind == StepKind::WaitUntil && step.within_ms)
    {
        out += " (timeout " + std::to_string(*step.within_ms) + " ms)";
    }
    else if (step.within_ms)
    {
        out += " (within " + std::to_string(*step.within_ms) + " ms)";
    }
    else if (step.hold_for_ms)
    {
        out += " (for " + std::to_string(*step.hold_for_ms) + " ms)";
    }
    return out;
}

} // namespace vehicle_sil::scenario::reader

namespace vehicle_sil::scenario {

using reader::Reader;

const char* step_kind_name(StepKind kind)
{
    switch (kind)
    {
    case StepKind::Set: return "set";
    case StepKind::Ramp: return "ramp";
    case StepKind::Wave: return "wave";
    case StepKind::Expect: return "expect";
    case StepKind::WaitUntil: return "wait_until";
    case StepKind::Dither: return "dither";
    case StepKind::ExpectCan: return "expect_can";
    }
    return "set";
}

const char* line_time_source_name(ScenarioLineText::TimeSource source)
{
    switch (source)
    {
    case ScenarioLineText::TimeSource::Text: break;
    case ScenarioLineText::TimeSource::AfterWait: return "after_wait";
    case ScenarioLineText::TimeSource::FirstWrite: return "first_write";
    }
    return "text";
}

std::vector<ScenarioLineText> scenario_inputs_text(const Scenario& scenario)
{
    std::vector<ScenarioLineText> out;
    for (const ScenarioOverlay& input : scenario.inputs)
    {
        ScenarioLineText line;
        line.variable = scenario.variables[input.variable].text;
        line.kind = "dither";
        line.file = input.file;
        line.line = input.line;
        line.time_source = ScenarioLineText::TimeSource::FirstWrite;
        line.text = input.text;
        line.shape = input.described;
        out.push_back(std::move(line));
    }
    return out;
}

const char* scenario_samples_name(ScenarioSamples samples)
{
    return samples == ScenarioSamples::AsSent ? "as_sent" : "every_step";
}

bool Scenario::uses_availability() const noexcept
{
    for (const ScenarioStep& step : steps)
    {
        if (!step.skipped.empty())
        {
            continue;
        }
        for (const ScenarioCondition& condition : step.conditions)
        {
            if (condition.availability.has_value())
            {
                return true;
            }
        }
    }
    return false;
}

std::vector<bool> participants_read(const Scenario& scenario)
{
    std::vector<bool> out(scenario.participants.size(), false);
    std::vector<bool> put(scenario.variables.size(), false);
    const auto reads = [&](std::size_t variable) { out[scenario.variables[variable].participant] = true; };
    for (const ScenarioStep& step : scenario.steps)
    {
        for (const ScenarioCondition& condition : step.conditions)
        {
            reads(condition.variable);
            for (const ScenarioComparison& comparison : condition.all)
            {
                if (comparison.rhs_variable)
                {
                    reads(*comparison.rhs_variable);
                }
            }
        }
        for (const ScenarioMotion& motion : step.motions)
        {
            if (!motion.base && motion.shape && motion.shape->uses_base() && !put[motion.variable])
            {
                reads(motion.variable);
            }
        }
        for (const ScenarioWrite& write : step.writes)
        {
            put[write.variable] = true;
        }
        for (const ScenarioMotion& motion : step.motions)
        {
            put[motion.variable] = true;
        }
    }
    return out;
}

ScenarioRead read_scenario(std::string_view text, const ScenarioCatalog& catalog, const ScenarioContext& context)
{
    ScenarioRead out;
    std::unique_ptr<reader::ParsedYamlDoc> doc;
    if (!reader::parse_contract_document(text, reader::scenario_input_format(context), /*is_template=*/false, doc,
                                         out.findings))
    {
        out.params_incomplete = true;
        return out;
    }
    Reader(*doc, catalog, context, out, reader::ReaderMode::Bound).read();
    return out;
}

ScenarioRead check_scenario_standalone(std::string_view text, const ScenarioContext& context)
{
    ScenarioRead out;
    std::unique_ptr<reader::ParsedYamlDoc> doc;
    if (!reader::parse_contract_document(text, reader::scenario_input_format(context), /*is_template=*/false, doc,
                                         out.findings))
    {
        out.params_incomplete = true;
        return out;
    }

    ScenarioContext baseCtx = context;
    baseCtx.variant.clear();
    baseCtx.variants.clear();
    baseCtx.can_networks.clear();
    baseCtx.non_can_networks.clear();
    baseCtx.network_codecs.clear();

    reader::SharedReadCache sharedCache;
    std::vector<config::Finding> declFindings;
    reader::ParsedDeclaration decl = reader::DeclarationReader(*doc, declFindings).read_header();
    if (decl.aborted || !decl.has_cases || baseCtx.case_name.has_value() || decl.cases.empty())
    {
        Reader(*doc, {}, baseCtx, out, reader::ReaderMode::Standalone, &sharedCache).read();
        return out;
    }

    using FindingKey = std::tuple<config::Severity, std::string, std::string, std::size_t, std::size_t, std::string,
                                  std::string, std::string>;
    const auto finding_key = [](const config::Finding& f) {
        return FindingKey{f.severity, f.code, f.file, f.line, f.column, f.path, f.message, f.detail};
    };
    std::set<FindingKey> seenFindings;
    std::set<std::string> allUsedOrDeclaredParams;
    std::optional<Scenario> firstScenario;
    bool initialized = false;

    for (const reader::CaseDef& c : decl.cases)
    {
        ScenarioContext caseCtx = baseCtx;
        caseCtx.case_name = c.name;
        caseCtx.params_for_many = true;
        ScenarioRead caseRead;
        Reader(*doc, {}, caseCtx, caseRead, reader::ReaderMode::Standalone, &sharedCache).read();

        if (!initialized)
        {
            out.name = std::move(caseRead.name);
            out.cases = std::move(caseRead.cases);
            out.case_details = std::move(caseRead.case_details);
            out.steps = caseRead.steps;
            out.end_ms = caseRead.end_ms;
            out.params = caseRead.params;
            out.param_meta = caseRead.param_meta;
            out.missing_params = caseRead.missing_params;
            out.params_incomplete = caseRead.params_incomplete;
            if (decl.only_node != nullptr)
            {
                std::vector<config::Finding> ignored;
                out.only = reader::DeclarationReader(*doc, ignored).read_only_list(*decl.only_node, "");
            }
            if (caseRead.scenario)
            {
                firstScenario = std::move(caseRead.scenario);
            }
            initialized = true;
        }
        else
        {
            out.params_incomplete = out.params_incomplete || caseRead.params_incomplete;
            for (const std::string& mp : caseRead.missing_params)
            {
                if (std::find(out.missing_params.begin(), out.missing_params.end(), mp) == out.missing_params.end())
                {
                    out.missing_params.push_back(mp);
                }
            }
            for (const ScenarioParamMeta& pm : caseRead.param_meta)
            {
                if (std::none_of(out.param_meta.begin(), out.param_meta.end(),
                                 [&](const ScenarioParamMeta& existing) { return existing.name == pm.name; }))
                {
                    out.param_meta.push_back(pm);
                }
            }
            for (const config::ParamValue& p : caseRead.params)
            {
                if (std::none_of(out.params.begin(), out.params.end(),
                                 [&](const config::ParamValue& existing) { return existing.name == p.name; }))
                {
                    out.params.push_back(p);
                }
            }
            if (!firstScenario && caseRead.scenario)
            {
                firstScenario = std::move(caseRead.scenario);
            }
        }

        for (const config::ParamValue& p : caseRead.params)
        {
            allUsedOrDeclaredParams.insert(p.name);
        }
        for (config::Finding& f : caseRead.findings)
        {
            if (seenFindings.insert(finding_key(f)).second)
            {
                out.findings.push_back(std::move(f));
            }
        }
    }

    if (!out.params_incomplete && !baseCtx.params_for_many)
    {
        std::vector<std::string> knownNames(allUsedOrDeclaredParams.begin(), allUsedOrDeclaredParams.end());
        for (const config::ParamValue& p : baseCtx.params)
        {
            if (p.source == config::ParamSource::CommandLine && allUsedOrDeclaredParams.count(p.name) == 0)
            {
                const std::string guess = config::detail::closest(p.name, knownNames);
                out.usage_errors.push_back(config::Finding{
                    config::Severity::Error, "usage",
                    "--param " + p.name + "=" + p.text + ": the scenario has no parameter " + p.name +
                        (guess.empty() ? "" : " (did you mean " + guess + "?)") + ": " +
                        (knownNames.empty() ? std::string("it uses none (a step uses one as ${name})")
                                            : "its parameters are " + config::detail::join(knownNames)) +
                        "; remove the option or correct the name",
                    0, "", ""});
            }
        }
    }

    const bool anyError =
        !out.usage_errors.empty() ||
        std::any_of(out.findings.begin(), out.findings.end(),
                    [](const config::Finding& f) { return f.severity == config::Severity::Error; });
    if (!anyError && firstScenario)
    {
        firstScenario->case_name.clear();
        firstScenario->params = out.params;
        out.scenario = std::move(firstScenario);
    }
    return out;
}

ScenarioInspection inspect_scenario(std::string_view text, const ScenarioContext& context)
{
    ScenarioInspection out;
    std::unique_ptr<reader::ParsedYamlDoc> doc;
    if (!reader::parse_contract_document(text, reader::scenario_input_format(context), /*is_template=*/false, doc,
                                         out.findings))
    {
        out.params_incomplete = true;
        return out;
    }
    std::vector<config::Finding> declFindings;
    reader::ParsedDeclaration decl = reader::DeclarationReader(*doc, declFindings).read_header();
    out.has_cases = decl.has_cases;
    out.cases = decl.case_names;
    out.cases_incomplete = decl.cases_incomplete;
    if (decl.aborted)
    {
        out.params_incomplete = true;
        out.findings = std::move(declFindings);
        return out;
    }
    reader::SharedReadCache sharedCache;
    if (!out.has_cases)
    {
        ScenarioContext baseCtx = context;
        baseCtx.case_name.reset();
        baseCtx.params_for_many = true;
        ScenarioRead firstRead;
        Reader(*doc, {}, baseCtx, firstRead, reader::ReaderMode::InspectParams, &sharedCache).read();
        out.params_incomplete = firstRead.params_incomplete;
        for (const config::ParamValue& p : firstRead.params)
        {
            if (std::find(out.param_names.begin(), out.param_names.end(), p.name) == out.param_names.end())
            {
                out.param_names.push_back(p.name);
            }
        }
        out.findings = std::move(firstRead.findings);
        return out;
    }
    if (out.cases.empty() || decl.cases_incomplete)
    {
        out.params_incomplete = true;
        out.findings = std::move(declFindings);
        return out;
    }
    std::vector<std::string> targets;
    if (context.case_name)
    {
        if (std::find(out.cases.begin(), out.cases.end(), *context.case_name) != out.cases.end())
        {
            targets.push_back(*context.case_name);
        }
    }
    else
    {
        targets = out.cases;
    }
    const auto has_err = [](const std::vector<config::Finding>& fs) {
        return std::any_of(fs.begin(), fs.end(),
                           [](const config::Finding& f) { return f.severity == config::Severity::Error; });
    };
    for (const std::string& caseName : targets)
    {
        ScenarioContext caseCtx = context;
        caseCtx.case_name = caseName;
        caseCtx.params_for_many = true;
        ScenarioRead caseRead;
        Reader(*doc, {}, caseCtx, caseRead, reader::ReaderMode::InspectParams, &sharedCache).read();
        out.params_incomplete = out.params_incomplete || caseRead.params_incomplete;
        CaseInspection caseInfo;
        caseInfo.name = caseName;
        caseInfo.params_incomplete = caseRead.params_incomplete;
        caseInfo.has_error = has_err(caseRead.findings);
        for (const config::ParamValue& p : caseRead.params)
        {
            if (std::find(caseInfo.param_names.begin(), caseInfo.param_names.end(), p.name) == caseInfo.param_names.end())
            {
                caseInfo.param_names.push_back(p.name);
            }
            if (std::find(out.param_names.begin(), out.param_names.end(), p.name) == out.param_names.end())
            {
                out.param_names.push_back(p.name);
            }
        }
        out.case_inspections.push_back(std::move(caseInfo));
        if (out.findings.empty() || (!has_err(out.findings) && has_err(caseRead.findings)))
        {
            out.findings = std::move(caseRead.findings);
        }
    }
    if (out.findings.empty())
    {
        out.findings = std::move(declFindings);
    }
    return out;
}

} // namespace vehicle_sil::scenario
