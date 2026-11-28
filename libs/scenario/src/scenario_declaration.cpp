// SPDX-License-Identifier: MIT
//
// Single authoritative scenario declaration / case-header grammar (scenario_declaration.hpp) and
// read_scenario_declaration().
#include "scenario_declaration.hpp"

#include "vehicle_sil/scenario/detail/read_counters.hpp"

#include <algorithm>
#include <map>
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

bool parse_scenario_document(std::string_view text, std::unique_ptr<config::detail::YamlDocument>& doc,
                             std::vector<config::Finding>& findings)
{
    doc.reset();
    if (text.substr(0, 2) == "\xFF\xFE" || text.substr(0, 2) == "\xFE\xFF" ||
        text.find('\0') != std::string_view::npos)
    {
        findings.push_back(config::Finding{
            config::Severity::Error, "encoding",
            "the file is not UTF-8 text (it looks like UTF-16, or has NUL bytes): save it as UTF-8", 0, "", ""});
        return false;
    }
    try
    {
        auto parsed = std::make_unique<config::detail::YamlDocument>(text);
        if (parsed->empty())
        {
            findings.push_back(config::Finding{
                config::Severity::Error, "not-a-scenario",
                std::string("the file is empty: write vehicle_sil_scenario: 1 and steps (") + kDocs + ")", 0, "", ""});
            return false;
        }
        doc = std::move(parsed);
        return true;
    }
    catch (const config::detail::YamlSyntaxError& e)
    {
        findings.clear();
        // "{ ge: ${idle_rpm} }" is what one writes first, and YAML does not take it.
        const bool param = e.context().find("${") != std::string::npos;
        findings.push_back(config::Finding{
            config::Severity::Error, "syntax",
            "syntax error: " + e.message() +
                (param ? ": inside { ... } or [ ... ], write a parameter in quotes (\"${name}\")" : ""),
            e.line(), "", "", e.context()});
        return false;
    }
}

std::optional<std::int64_t> DeclarationReader::read_header_millis(ryml::id_type node, const std::string& key,
                                                                  std::int64_t least, const std::string& meaning)
{
    std::int64_t value = 0;
    if (!plain_integer(node, value))
    {
        const bool isQuoted = is_scalar(node) && tree().is_val_quoted(node);
        error("value", doc().line(node),
              key + " must be a whole number (" + meaning + "), not " + shown_value(node) +
                  (isQuoted ? ": write the number without quotes" : ""));
        return std::nullopt;
    }
    if (value < least || value > config::kMaxMillis)
    {
        error("value", doc().line(node),
              key + " is " + std::to_string(value) + ", but it must be from " + std::to_string(least) + " to " +
                  std::to_string(config::kMaxMillis) + " (" + meaning + ")");
        return std::nullopt;
    }
    return value;
}

std::optional<std::vector<std::string>> DeclarationReader::read_only_list(ryml::id_type node,
                                                                          const std::string& prefix)
{
    const std::size_t line = doc().line(node);
    if (!tree().is_seq(node) || !tree().has_children(node))
    {
        error("value", line,
              prefix + "only must be a list of the variants " +
                  (prefix.empty() ? "the scenario" : "the case") + " is for (only: [small, medium]), not " +
                  (tree().is_seq(node) ? std::string("an empty list") : shown_value(node)) +
                  "; remove it for " + (prefix.empty() ? "a scenario for every variant" : "every variant"));
        return std::nullopt;
    }
    std::vector<std::string> names;
    for (auto item = tree().first_child(node); item != ryml::NONE; item = tree().next_sibling(item))
    {
        if (!is_scalar(item) || is_null(item) || tree().val(item).empty())
        {
            error("value", doc().line(item),
                  prefix + "only must list variants by name (only: [small, medium]), not " + shown_value(item));
            return std::nullopt;
        }
        const std::string name = config::detail::to_string(tree().val(item));
        if (std::find(names.begin(), names.end(), name) == names.end())
        {
            names.push_back(name);
        }
    }
    return names;
}

std::vector<config::ParamValue> DeclarationReader::read_root_params(ryml::id_type params_node, bool& had_errors)
{
    had_errors = false;
    if (params_node == ryml::NONE)
    {
        return {};
    }
    const std::size_t before = findings_.size();
    std::vector<config::ParamValue> params = read_params(params_node, "", config::ParamSource::Scenario);
    had_errors = std::any_of(findings_.begin() + static_cast<std::ptrdiff_t>(before), findings_.end(),
                             [](const config::Finding& f) { return f.severity == config::Severity::Error; });
    return params;
}

void DeclarationReader::read_cases(ryml::id_type node, ParsedDeclaration& out)
{
    const std::size_t line = doc().line(node);
    if (!tree().is_map(node) || !tree().has_children(node))
    {
        error("value", line,
              "cases must be a non-empty mapping of case names to { params, only }, not " +
                  (tree().is_map(node) ? std::string("an empty mapping") : shown_value(node)));
        out.cases_incomplete = true;
        return;
    }
    std::map<std::string, std::size_t> seen;
    for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
    {
        CaseDef def;
        def.name = config::detail::to_string(tree().key(child));
        def.line = doc().line(child);
        if (!first_occurrence(seen, def.name, child, "cases: "))
        {
            out.cases_incomplete = true;
            continue;
        }
        const auto control = std::find_if(def.name.begin(), def.name.end(), [](char c) {
            return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
        });
        if (def.name.empty() || def.name.rfind("--", 0) == 0 || control != def.name.end() ||
            !vehicle_sil::detail::is_utf8(def.name))
        {
            error("value", def.line,
                  "cases: a case name must be non-empty UTF-8 text on one line that does not start with '--', not '" +
                      def.name + "'");
            out.cases_incomplete = true;
            continue;
        }
        if (!tree().is_map(child))
        {
            error("value", def.line,
                  "case '" + def.name + "' must be a mapping ({ params: ..., only: ... } or {}), not " +
                      shown_value(child));
            out.cases_incomplete = true;
        }
        else
        {
            std::map<std::string, std::size_t> caseSeen;
            for (auto prop = tree().first_child(child); prop != ryml::NONE; prop = tree().next_sibling(prop))
            {
                const std::string propKey = config::detail::to_string(tree().key(prop));
                const std::string prefix = "case '" + def.name + "': ";
                if (!first_occurrence(caseSeen, propKey, prop, prefix))
                {
                    out.cases_incomplete = true;
                    continue;
                }
                if (propKey == "params")
                {
                    const std::size_t beforeFindings = findings_.size();
                    def.params = read_params(prop, prefix, config::ParamSource::Case);
                    if (std::any_of(findings_.begin() + static_cast<std::ptrdiff_t>(beforeFindings), findings_.end(),
                                    [](const config::Finding& f) { return f.severity == config::Severity::Error; }))
                    {
                        out.cases_incomplete = true;
                    }
                }
                else if (propKey == "only")
                {
                    def.only_line = doc().line(prop);
                    def.only = read_only_list(prop, prefix);
                    if (!def.only)
                    {
                        out.cases_incomplete = true;
                    }
                }
                else
                {
                    unknown_key(prop, propKey, prefix, kCaseKeys);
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
    const ryml::id_type root = doc().root();
    if (root == ryml::NONE || !tree().is_map(root))
    {
        error("not-a-scenario", root == ryml::NONE ? 0 : doc().line(root),
              std::string("the file is not a scenario: it must be a mapping with vehicle_sil_scenario: 1 and steps (") +
                  kDocs + ")");
        out.aborted = true;
        return out;
    }
    std::vector<std::size_t> refs;
    find_references(root, refs);
    if (!refs.empty())
    {
        for (const std::size_t line : refs)
        {
            error("unsupported-yaml", line,
                  "anchors and aliases (&name, *name, <<) are not read: write the values out (a value that "
                  "starts with * or & must be in quotes)");
        }
        out.aborted = true;
        return out;
    }
    if (const ryml::id_type second = doc().second_document(); second != ryml::NONE)
    {
        error("unsupported-yaml", doc().line(second),
              "a second document (after ---): a file has one scenario; remove the others or put them in files of "
              "their own");
    }
    bool hasTemplateVersion = false;
    std::map<std::string, std::size_t> seen;
    for (auto child = tree().first_child(root); child != ryml::NONE; child = tree().next_sibling(child))
    {
        const std::string key = config::detail::to_string(tree().key(child));
        if (!first_occurrence(seen, key, child))
        {
            if (key == "cases")
            {
                out.cases_incomplete = true;
            }
            else if (key == "params")
            {
                out.params_incomplete = true;
            }
            continue;
        }
        if (key == "params")
        {
            out.params_node = child;
        }
        else if (key == "only")
        {
            out.only_node = child;
        }
        else if (key == "cases")
        {
            out.cases_node = child;
            out.has_cases = true;
        }
        else if (key == "vehicle_sil_scenario_template")
        {
            hasTemplateVersion = true;
        }
        else if (key == "vehicle_sil_scenario")
        {
            out.has_version = true;
            std::int64_t version = 0;
            if (!plain_integer(child, version))
            {
                error("format-version", doc().line(child),
                      "vehicle_sil_scenario must be the format version " + std::to_string(kScenarioFormat) + ", not " +
                          shown_value(child) + ": write vehicle_sil_scenario: " + std::to_string(kScenarioFormat));
            }
            else if (version != kScenarioFormat)
            {
                findings_.clear();
                error("format-version", doc().line(child),
                      "vehicle_sil_scenario is " + std::to_string(version) +
                          ", but this vehicle_sil_launch reads format " + std::to_string(kScenarioFormat) +
                          " only: use the vehicle-sil that the file was written for");
                out.aborted = true;
                return out;
            }
        }
        else if (key == "name")
        {
            if (!is_scalar(child) || is_null(child))
            {
                error("value", doc().line(child),
                      "name must be a text (what the scenario is about), not " + shown_value(child));
            }
            else
            {
                out.name = config::detail::to_string(tree().val(child));
            }
        }
        else if (key == "samples")
        {
            const std::string word =
                is_scalar(child) && !is_null(child) ? config::detail::to_string(tree().val(child)) : std::string{};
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
                error("value", doc().line(child),
                      "samples must be every_step or as_sent, not " + shown_value(child) +
                          ": every_step (the default) makes the ECUs whose values the scenario reads send them after "
                          "every step of theirs; as_sent takes the values as often as each ECU sends them");
            }
        }
        else if (key == "steps")
        {
            out.steps_node = child;
        }
        else if (key == "inputs")
        {
            out.inputs_node = child;
        }
        else if (key == "end_ms")
        {
            out.end_ms_node = child;
            out.end_ms = read_header_millis(child, "end_ms", 0, "the virtual time when the scenario ends in milliseconds");
        }
        else
        {
            unknown_key(child, key, "", kTopKeys);
        }
    }
    if (hasTemplateVersion && !out.has_version)
    {
        findings_.clear();
        error("not-a-scenario", doc().line(root),
              "this file is a scenario template (vehicle_sil_scenario_template: 1), not a runnable scenario: call it "
              "from a scenario's steps with '- template: ...'");
        out.aborted = true;
        return out;
    }
    if (!out.has_version)
    {
        error("missing-key", 0,
              "the file has no vehicle_sil_scenario (the format version): add vehicle_sil_scenario: " +
                  std::to_string(kScenarioFormat));
    }
    out.has_steps = out.steps_node != ryml::NONE;
    if (!out.has_steps)
    {
        error("missing-key", 0,
              "the file has no steps: add steps, a list of what to do in order (set, ramp, wave, dither, wait_until, "
              "expect)");
    }
    if (out.cases_node != ryml::NONE)
    {
        read_cases(out.cases_node, out);
    }
    out.has_top_level_errors =
        !out.has_version || !out.has_steps ||
        std::any_of(findings_.begin(), findings_.end(),
                    [](const config::Finding& f) { return f.severity == config::Severity::Error; });
    return out;
}

} // namespace vehicle_sil::scenario::reader

namespace vehicle_sil::scenario {

ScenarioDeclaration read_scenario_declaration(std::string_view text)
{
    if (auto* counters = detail::active_read_counters())
    {
        ++counters->declaration_reads;
    }
    ScenarioDeclaration out;
    std::unique_ptr<config::detail::YamlDocument> doc;
    if (!reader::parse_scenario_document(text, doc, out.findings))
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
    if (!decl.aborted && decl.params_node != ryml::NONE)
    {
        bool paramsError = false;
        out.root_params = declReader.read_root_params(decl.params_node, paramsError);
        out.params_incomplete = out.params_incomplete || paramsError;
    }
    out.incomplete = decl.aborted || out.cases_incomplete || out.params_incomplete;
    return out;
}

} // namespace vehicle_sil::scenario
