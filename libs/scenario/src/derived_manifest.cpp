// SPDX-License-Identifier: MIT
#include "vehicle_sil/scenario/derived_manifest.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/json/json_reader.hpp"
#include "vehicle_sil/json/json_writer.hpp"

#include <algorithm>
#include <cctype>
#include <set>
#include <string>
#include <utility>

namespace vehicle_sil::scenario {

namespace {

config::Finding manifest_error(std::string_view shown, std::string message, std::string participant = {})
{
    config::Finding f;
    f.severity = config::Severity::Error;
    f.code = "derived-manifest";
    f.message = std::move(message);
    f.participant = std::move(participant);
    f.file = std::string(shown);
    return f;
}

bool is_forbidden_runtime_key(std::string_view key) noexcept
{
    return key == "allowed_plugins" || key == "library" || key == "library_path" || key == "path" ||
           key == "so" || key == "dll" || key == "dylib" || key == "notifications" || key == "on_trigger" ||
           key == "command" || key == "argv" || key == "exec";
}

bool is_valid_participant_name(std::string_view s) noexcept
{
    if (s.empty() || s == "-" || s == "SimulationController")
    {
        return false;
    }
    for (const unsigned char c : s)
    {
        if (c <= 0x20u || c == 0x7Fu || c == '.' || c == '/' || c == '\\')
        {
            return false;
        }
    }
    return true;
}

bool is_valid_output_name(std::string_view s) noexcept
{
    if (s.empty() || s.front() == '.' || s.back() == '.')
    {
        return false;
    }
    bool prev_dot = false;
    for (const unsigned char c : s)
    {
        if (c <= 0x20u || c == 0x7Fu || c == '/' || c == '\\')
        {
            return false;
        }
        if (c == '.')
        {
            if (prev_dot)
            {
                return false;
            }
            prev_dot = true;
        }
        else
        {
            prev_dot = false;
        }
    }
    return true;
}

bool split_var_ref(std::string_view ref, std::string& participant, std::string& variable)
{
    const std::size_t dot = ref.find('.');
    if (dot == std::string_view::npos || dot == 0 || dot + 1 >= ref.size())
    {
        return false;
    }
    const std::string_view p = ref.substr(0, dot);
    const std::string_view v = ref.substr(dot + 1);
    if (!is_valid_participant_name(p) || !is_valid_output_name(v))
    {
        return false;
    }
    participant.assign(p);
    variable.assign(v);
    return true;
}

void write_json_value(json::JsonWriter& w, std::string_view key, const json::JsonValue& val)
{
    if (val.is_null())
    {
        w.null(key);
    }
    else if (const bool* b = val.as_bool())
    {
        w.boolean(key, *b);
    }
    else if (const auto i = val.as_int64(); val.is_int64() && i)
    {
        w.integer(key, *i);
    }
    else if (const auto u = val.as_uint64(); val.is_uint64() && u)
    {
        w.unsigned_integer(key, *u);
    }
    else if (const auto d = val.as_double(); d)
    {
        w.real(key, *d);
    }
    else if (const std::string* s = val.as_string())
    {
        w.string(key, *s);
    }
    else if (const json::JsonArray* arr = val.as_array())
    {
        w.begin_array(key);
        for (const json::JsonValue& elem : *arr)
        {
            write_json_value(w, {}, elem);
        }
        w.end_array();
    }
    else if (const json::JsonObject* obj = val.as_object())
    {
        w.begin_object(key);
        for (const auto& entry : *obj)
        {
            write_json_value(w, entry.first, entry.second);
        }
        w.end_object();
    }
}

std::string serialize_config_object(const json::JsonObject& obj)
{
    json::JsonWriter w(/*compact=*/true);
    w.begin_object();
    for (const auto& entry : obj)
    {
        write_json_value(w, entry.first, entry.second);
    }
    w.end_object();
    return w.take();
}

} // namespace

bool is_valid_derived_plugin_name(std::string_view name) noexcept
{
    if (name.empty() || name.size() > 128)
    {
        return false;
    }
    for (const unsigned char c : name)
    {
        const bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' ||
                        c == '-' || c == '.';
        if (!ok)
        {
            return false;
        }
    }
    if (name == "." || name == "..")
    {
        return false;
    }
    return true;
}

DerivedManifestRead read_derived_manifest(std::string_view text, std::string_view shown)
{
    DerivedManifestRead out;
    const json::JsonParseResult parsed = json::parse_json(text);
    if (!parsed.ok())
    {
        out.findings.push_back(manifest_error(shown, "cannot parse derived manifest JSON: " + parsed.error));
        return out;
    }
    const json::JsonObject* root = parsed.value->as_object();
    if (root == nullptr)
    {
        out.findings.push_back(manifest_error(shown, "derived manifest root must be a JSON object"));
        return out;
    }

    for (const auto& entry : *root)
    {
        const std::string_view key = entry.first;
        if (key == "$schema" || key == "vehicle_sil_derived" || key == "plugins")
        {
            continue;
        }
        if (is_forbidden_runtime_key(key))
        {
            out.findings.push_back(manifest_error(
                shown, "key '" + entry.first +
                           "' is not allowed in a declarative derived manifest: authorize native plugin libraries "
                           "explicitly on 'vehicle_sil_launch run' via --allow-derived-plugin <name>=<abs-path>"));
        }
        else
        {
            out.findings.push_back(manifest_error(shown, "unknown top-level key '" + entry.first +
                                                             "' in derived manifest (expected vehicle_sil_derived, plugins)"));
        }
    }

    if (const json::JsonValue* schema_v = root->find("$schema"); schema_v != nullptr && !schema_v->is_string())
    {
        out.findings.push_back(manifest_error(shown, "'$schema' must be a string"));
    }

    const json::JsonValue* ver = root->find("vehicle_sil_derived");
    if (ver == nullptr)
    {
        out.findings.push_back(manifest_error(shown, "missing required key 'vehicle_sil_derived' (expected 1)"));
    }
    else if (!ver->is_integer() || ver->as_int64() != kDerivedManifestFormat)
    {
        out.findings.push_back(manifest_error(shown, "unsupported 'vehicle_sil_derived' version (expected 1)"));
    }

    const json::JsonValue* plugins_val = root->find("plugins");
    if (plugins_val == nullptr)
    {
        out.findings.push_back(manifest_error(shown, "missing required key 'plugins' (non-empty array)"));
        return out;
    }
    const json::JsonArray* plugins_arr = plugins_val->as_array();
    if (plugins_arr == nullptr || plugins_arr->empty())
    {
        out.findings.push_back(manifest_error(shown, "'plugins' must be a non-empty JSON array"));
        return out;
    }
    if (plugins_arr->size() > kMaxDerivedPlugins)
    {
        out.findings.push_back(manifest_error(
            shown, "'plugins' has " + std::to_string(plugins_arr->size()) + " entries (maximum " +
                       std::to_string(kMaxDerivedPlugins) + ")"));
        return out;
    }

    DerivedManifest manifest;
    manifest.file = std::string(shown);
    std::set<std::string> seen_ids;
    std::set<std::pair<std::string, std::string>> seen_outputs;

    for (std::size_t idx = 0; idx < plugins_arr->size(); ++idx)
    {
        const std::string prefix = "plugins[" + std::to_string(idx) + "]";
        const json::JsonObject* po = (*plugins_arr)[idx].as_object();
        if (po == nullptr)
        {
            out.findings.push_back(manifest_error(shown, prefix + " must be a JSON object"));
            continue;
        }
        for (const auto& entry : *po)
        {
            const std::string_view key = entry.first;
            if (key == "id" || key == "plugin" || key == "participant" || key == "step_ms" || key == "trigger" ||
                key == "inputs" || key == "outputs" || key == "config")
            {
                continue;
            }
            if (is_forbidden_runtime_key(key))
            {
                out.findings.push_back(manifest_error(
                    shown, prefix + ": key '" + entry.first +
                               "' is not allowed in a declarative derived manifest: pass --allow-derived-plugin "
                               "<name>=<abs-path> to 'vehicle_sil_launch run' instead"));
            }
            else
            {
                out.findings.push_back(manifest_error(shown, prefix + ": unknown key '" + entry.first + "'"));
            }
        }

        DerivedPluginDecl decl;

        const json::JsonValue* plugin_v = po->find("plugin");
        if (plugin_v == nullptr || !plugin_v->is_string() || !is_valid_derived_plugin_name(*plugin_v->as_string()))
        {
            out.findings.push_back(manifest_error(
                shown, prefix + ".plugin must be a non-empty plugin name using ASCII letters, digits, '_', '-', or '.'"));
        }
        else
        {
            decl.plugin = *plugin_v->as_string();
        }

        if (const json::JsonValue* id_v = po->find("id"))
        {
            if (!id_v->is_string() || !is_valid_derived_plugin_name(*id_v->as_string()))
            {
                out.findings.push_back(manifest_error(
                    shown, prefix + ".id must be a non-empty identifier using ASCII letters, digits, '_', '-', or '.'"));
            }
            else
            {
                decl.id = *id_v->as_string();
            }
        }
        else
        {
            decl.id = decl.plugin;
        }
        if (!decl.id.empty() && !seen_ids.insert(decl.id).second)
        {
            out.findings.push_back(manifest_error(
                shown, prefix + ": duplicate plugin instance id '" + decl.id +
                           "' (set distinct 'id' fields when instantiating the same plugin multiple times)"));
        }

        const json::JsonValue* part_v = po->find("participant");
        if (part_v == nullptr || !part_v->is_string() || !is_valid_participant_name(*part_v->as_string()))
        {
            out.findings.push_back(manifest_error(
                shown, prefix + ".participant must be a non-empty participant name without '.', '/', '\\', or whitespace"));
        }
        else
        {
            decl.participant = *part_v->as_string();
        }

        const json::JsonValue* step_v = po->find("step_ms");
        if (step_v == nullptr || !step_v->is_integer())
        {
            out.findings.push_back(manifest_error(shown, prefix + ".step_ms must be an integer between 1 and " +
                                                             std::to_string(config::kMaxMillis)));
        }
        else
        {
            const auto ms = step_v->as_int64();
            if (!ms || *ms < 1 || *ms > config::kMaxMillis)
            {
                out.findings.push_back(manifest_error(shown, prefix + ".step_ms must be between 1 and " +
                                                                 std::to_string(config::kMaxMillis)));
            }
            else
            {
                decl.step_ms = *ms;
            }
        }

        const json::JsonValue* trigger_v = po->find("trigger");
        std::string trig_part;
        std::string trig_var;
        if (trigger_v == nullptr || !trigger_v->is_string() || !split_var_ref(*trigger_v->as_string(), trig_part, trig_var))
        {
            out.findings.push_back(
                manifest_error(shown, prefix + ".trigger must be '<participant>.<variable>'"));
        }
        else
        {
            decl.trigger = *trigger_v->as_string();
        }

        const json::JsonValue* inputs_v = po->find("inputs");
        const json::JsonArray* inputs_arr = inputs_v != nullptr ? inputs_v->as_array() : nullptr;
        if (inputs_arr == nullptr || inputs_arr->empty())
        {
            out.findings.push_back(manifest_error(shown, prefix + ".inputs must be a non-empty array of '<participant>.<variable>'"));
        }
        else if (inputs_arr->size() > kMaxDerivedPluginVariables)
        {
            out.findings.push_back(manifest_error(
                shown, prefix + ".inputs exceeds maximum of " + std::to_string(kMaxDerivedPluginVariables) + " variables"));
        }
        else
        {
            std::set<std::string> seen_inputs;
            for (std::size_t ii = 0; ii < inputs_arr->size(); ++ii)
            {
                const std::string* s = (*inputs_arr)[ii].as_string();
                std::string ip;
                std::string iv;
                if (s == nullptr || !split_var_ref(*s, ip, iv))
                {
                    out.findings.push_back(manifest_error(
                        shown, prefix + ".inputs[" + std::to_string(ii) + "] must be '<participant>.<variable>'"));
                    continue;
                }
                if (!seen_inputs.insert(*s).second)
                {
                    out.findings.push_back(manifest_error(
                        shown, prefix + ".inputs contains duplicate variable '" + *s + "'"));
                    continue;
                }
                decl.inputs.push_back(*s);
            }
            if (!decl.trigger.empty() &&
                std::find(decl.inputs.begin(), decl.inputs.end(), decl.trigger) == decl.inputs.end())
            {
                out.findings.push_back(manifest_error(
                    shown, prefix + ".trigger '" + decl.trigger + "' must also be listed in " + prefix + ".inputs"));
            }
        }

        const json::JsonValue* outputs_v = po->find("outputs");
        const json::JsonArray* outputs_arr = outputs_v != nullptr ? outputs_v->as_array() : nullptr;
        if (outputs_arr == nullptr || outputs_arr->empty())
        {
            out.findings.push_back(manifest_error(shown, prefix + ".outputs must be a non-empty array of variable names"));
        }
        else if (outputs_arr->size() > kMaxDerivedPluginVariables)
        {
            out.findings.push_back(manifest_error(
                shown, prefix + ".outputs exceeds maximum of " + std::to_string(kMaxDerivedPluginVariables) + " variables"));
        }
        else
        {
            for (std::size_t oi = 0; oi < outputs_arr->size(); ++oi)
            {
                const std::string* s = (*outputs_arr)[oi].as_string();
                if (s == nullptr || !is_valid_output_name(*s))
                {
                    out.findings.push_back(manifest_error(
                        shown, prefix + ".outputs[" + std::to_string(oi) + "] must be a non-empty variable name"));
                    continue;
                }
                if (!decl.participant.empty() && !seen_outputs.emplace(decl.participant, *s).second)
                {
                    out.findings.push_back(manifest_error(
                        shown, prefix + ".outputs: duplicate derived variable '" + decl.participant + "." + *s + "'"));
                    continue;
                }
                decl.outputs.push_back(*s);
            }
        }

        if (const json::JsonValue* cfg_v = po->find("config"))
        {
            if (const json::JsonObject* cfg_obj = cfg_v->as_object())
            {
                decl.config_json = serialize_config_object(*cfg_obj);
            }
            else
            {
                out.findings.push_back(manifest_error(shown, prefix + ".config must be a JSON object"));
            }
        }

        manifest.plugins.push_back(std::move(decl));
    }

    if (!out.findings.empty())
    {
        return out;
    }

    // Aggregate participants and enforce consistent step_ms per derived participant name.
    std::set<std::string> derived_participant_set;
    for (const DerivedPluginDecl& p : manifest.plugins)
    {
        derived_participant_set.insert(p.participant);
        auto it = std::find_if(manifest.participants.begin(), manifest.participants.end(),
                               [&](const DerivedParticipantDecl& dp) { return dp.name == p.participant; });
        if (it == manifest.participants.end())
        {
            DerivedParticipantDecl dp;
            dp.name = p.participant;
            dp.step_ms = p.step_ms;
            dp.outputs = p.outputs;
            manifest.participants.push_back(std::move(dp));
        }
        else
        {
            if (it->step_ms != p.step_ms)
            {
                out.findings.push_back(manifest_error(
                    shown, "derived participant '" + p.participant + "' is declared with conflicting step_ms values (" +
                               std::to_string(it->step_ms) + " vs " + std::to_string(p.step_ms) +
                               "): use distinct participant names for different periods",
                    p.participant));
            }
            it->outputs.insert(it->outputs.end(), p.outputs.begin(), p.outputs.end());
        }
    }

    // Reject derived-to-derived chaining and collect distinct real source participants & variables.
    for (const DerivedPluginDecl& p : manifest.plugins)
    {
        for (const std::string& input : p.inputs)
        {
            std::string src_part;
            std::string src_var;
            (void)split_var_ref(input, src_part, src_var);
            if (derived_participant_set.count(src_part) > 0)
            {
                out.findings.push_back(manifest_error(
                    shown, "plugin '" + p.id + "': input '" + input +
                               "' references derived participant '" + src_part +
                               "' (derived plugins accept real ECU inputs only; derived-to-derived chaining is not supported)",
                    src_part));
                continue;
            }
            if (std::find(manifest.source_participants.begin(), manifest.source_participants.end(), src_part) ==
                manifest.source_participants.end())
            {
                manifest.source_participants.push_back(src_part);
            }
            if (std::find(manifest.source_variables.begin(), manifest.source_variables.end(), input) ==
                manifest.source_variables.end())
            {
                manifest.source_variables.push_back(input);
            }
        }
    }

    if (out.findings.empty())
    {
        out.manifest = std::move(manifest);
    }
    return out;
}

std::vector<config::Finding> validate_derived_manifest(const DerivedManifest& manifest,
                                                       const ScenarioCatalog& base_catalog)
{
    std::vector<config::Finding> out;
    const std::string& shown = manifest.file;

    // 1. Derived participants must not collide with any participant declared in the configuration.
    for (const DerivedParticipantDecl& dp : manifest.participants)
    {
        const auto clash = std::find_if(base_catalog.begin(), base_catalog.end(),
                                        [&](const CatalogParticipant& cp) { return cp.name == dp.name; });
        if (clash != base_catalog.end())
        {
            out.push_back(manifest_error(
                shown, "derived participant '" + dp.name + "' conflicts with existing participant '" + dp.name +
                           "' in the simulation configuration",
                dp.name));
        }
    }

    // 2. Every source input variable must resolve to a usable real ECU variable in base_catalog.
    for (const DerivedPluginDecl& p : manifest.plugins)
    {
        for (const std::string& input : p.inputs)
        {
            std::string src_part;
            std::string src_var;
            if (!split_var_ref(input, src_part, src_var))
            {
                continue;
            }
            const auto cp = std::find_if(base_catalog.begin(), base_catalog.end(),
                                         [&](const CatalogParticipant& c) { return c.name == src_part; });
            if (cp == base_catalog.end())
            {
                out.push_back(manifest_error(
                    shown, "plugin '" + p.id + "': input '" + input + "' names unknown participant '" + src_part + "'",
                    src_part));
                continue;
            }
            if (cp->not_in_variant)
            {
                out.push_back(manifest_error(
                    shown, "plugin '" + p.id + "': input '" + input + "': participant '" + src_part +
                               "' is left out by the chosen variant",
                    src_part));
                continue;
            }
            if (!cp->unusable.empty())
            {
                out.push_back(manifest_error(
                    shown, "plugin '" + p.id + "': input '" + input + "': participant '" + src_part + "' " + cp->unusable,
                    src_part));
                continue;
            }
            const auto vi = std::find_if(cp->variables.begin(), cp->variables.end(),
                                         [&](const control::VariableInfo& v) { return v.name == src_var; });
            if (vi == cp->variables.end())
            {
                if (std::find(cp->absent.begin(), cp->absent.end(), src_var) != cp->absent.end())
                {
                    out.push_back(manifest_error(
                        shown, "plugin '" + p.id + "': input '" + input + "' is marked absent in the configuration",
                        src_part));
                }
                else
                {
                    std::vector<std::string> var_names;
                    var_names.reserve(cp->variables.size());
                    for (const control::VariableInfo& info : cp->variables)
                    {
                        var_names.push_back(info.name);
                    }
                    const std::string guess = config::detail::closest(src_var, var_names);
                    out.push_back(manifest_error(
                        shown, "plugin '" + p.id + "': participant '" + src_part + "' has no variable '" + src_var +
                                   "'" + (guess.empty() ? std::string{} : ": did you mean '" + src_part + "." + guess + "'?"),
                        src_part));
                }
            }
        }
    }

    return out;
}

} // namespace vehicle_sil::scenario
