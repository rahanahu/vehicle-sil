// SPDX-License-Identifier: MIT
//
// A participant's "variables" section (control::VariableMapping and enum value-name maps).
#include "config_reader.hpp"

#include <algorithm>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::config::reader {

namespace {

/// The keys of one mapping of a participant's variables (control::VariableMapping). A new form of
/// mapping gets its key here and in read_variable().
const std::vector<std::string> kVariableMapKeys = {"from", "scale", "offset", "map", "unit", "absent"};
constexpr const char* kVariableForms =
    "the executable's name of the variable (engine.speed: rpm), { from: rpm, scale: 0.1, offset: 0 } (the value seen "
    "is the executable's value * scale + offset), { from: gear_raw, map: { P: 0, R: 1 } } (names for its values) or "
    "{ absent: true } (this executable does not have it)";

} // namespace

void Reader::read_variables(const detail::YamlNode& node, const std::string& prefix, const std::string& who,
                            ParticipantConfig& participant)
{
    if (!node.is_mapping())
    {
        error_at("value", node,
                 prefix + "variables must be a mapping of the names the simulation uses to the executable's variables "
                          "(engine.speed: rpm), not " + shown_value(node),
                 who);
        return;
    }
    std::set<std::string> seen;
    for (const detail::YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& name = entry.key;
        if (!seen.insert(name).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& child = *entry.value;
        if (auto mapping = read_variable(child, name, prefix + "variables: " + name + ": ", who))
        {
            participant.variables.push_back(std::move(*mapping));
            participant.variable_lines.push_back(entry.key_location.line);
        }
    }
}

std::optional<control::VariableMapping> Reader::read_variable(const detail::YamlNode& node, const std::string& name,
                                                              const std::string& prefix, const std::string& who)
{
    control::VariableMapping out;
    out.name = name;
    if (name.empty())
    {
        error_at("value", node,
                 prefix + "the name the simulation uses for the variable is empty: write it before the ':'", who);
        return std::nullopt;
    }
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (node.is_string() && !node.string_value.empty())
    {
        out.from = node.string_value;
        return out;
    }
    if (!node.is_mapping())
    {
        error_at("value", node, prefix + "must be " + kVariableForms + ", not " + shown_value(node), who);
        return std::nullopt;
    }
    bool ok = true;
    const auto bad = [&](const detail::YamlNode& at, const std::string& text) {
        error_at("value", at, prefix + text, who);
        ok = false;
    };
    std::set<std::string> seen;
    bool absentWritten = false;
    for (const detail::YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            ok = false;
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& child = *entry.value;
        if (key == "from")
        {
            if (has_contract_error_at(child))
            {
                ok = false;
                continue;
            }
            if (!child.is_string() || child.string_value.empty())
            {
                bad(child, "from must be the executable's name of the variable, not " + shown_value(child));
                continue;
            }
            out.from = child.string_value;
        }
        else if (key == "scale" || key == "offset")
        {
            if (has_contract_error_at(child))
            {
                ok = false;
                continue;
            }
            const std::optional<double> value = child.as_real();
            if (!value || (key == "scale" && *value == 0.0))
            {
                bad(child, key + " must be a number" + (key == "scale" ? " other than 0" : "") +
                               " (the value seen is the executable's value * scale + offset), not " +
                               shown_value(child));
                continue;
            }
            (key == "scale" ? out.scale : out.offset) = *value;
        }
        else if (key == "map")
        {
            out.map = read_value_names(child, prefix, who);
            ok = ok && out.map.has_value();
        }
        else if (key == "unit")
        {
            if (has_contract_error_at(child))
            {
                ok = false;
                continue;
            }
            if (child.is_null())
            {
                out.unit = std::string{};
            }
            else if (child.is_string())
            {
                out.unit = child.string_value;
            }
            else
            {
                bad(child, "unit must be the unit of the value seen (a text such as rpm), not " + shown_value(child));
                continue;
            }
        }
        else if (key == "absent")
        {
            absentWritten = true;
            // Only true: a variable that is there needs no entry.
            const auto absent = boolean(child, prefix, key, who);
            if (!absent)
            {
                ok = false;
            }
            else if (!*absent)
            {
                bad(child, "absent: false says nothing: remove it (a variable that is not listed is seen under its "
                           "own name)");
            }
            out.absent = true;
        }
        else
        {
            unknown_key(entry, prefix, kVariableMapKeys, who);
            ok = false;
        }
    }
    if (!ok)
    {
        return std::nullopt;
    }
    if (absentWritten && seen.size() > 1)
    {
        bad(node, "absent: true says that this executable does not have the variable, so it takes no other key: "
                  "remove the others, or absent");
    }
    else if (!absentWritten && out.from.empty())
    {
        bad(node, "it does not name the executable's variable: add from: <the executable's name of it>");
    }
    else if (out.map && out.linear())
    {
        bad(node, "scale and offset cannot be combined with map: use one of the two (scale and offset convert a "
                  "number, map names the values of an integer or an enum)");
    }
    return ok ? std::optional<control::VariableMapping>(std::move(out)) : std::nullopt;
}

std::optional<std::vector<control::EnumItem>> Reader::read_value_names(const detail::YamlNode& node,
                                                                       const std::string& prefix,
                                                                       const std::string& who)
{
    if (!node.is_mapping() || node.mapping_entries.empty())
    {
        error_at("value", node,
                 prefix + "map must give the names of the executable's values ({ P: 0, R: 1 }), not " +
                     shown_value(node),
                 who);
        return std::nullopt;
    }
    std::vector<control::EnumItem> items;
    std::set<std::string> seen;
    bool ok = true;
    for (const detail::YamlMapEntry& entry : node.mapping_entries)
    {
        control::EnumItem item;
        item.name = entry.key;
        if (!seen.insert(item.name).second)
        {
            ok = false;
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& child = *entry.value;
        if (has_contract_error_at(child))
        {
            ok = false;
            continue;
        }
        const std::optional<std::int64_t> value = child.as_int64();
        if (item.name.empty() || !value)
        {
            error_at("value", child,
                     prefix + "map: " +
                         (item.name.empty() ? "a name is empty"
                                            : item.name + " must be the executable's value for that name, a whole "
                                                          "number, not " + shown_value(child)),
                     who);
            ok = false;
            continue;
        }
        item.value = *value;
        const auto same = std::find_if(items.begin(), items.end(),
                                       [&](const control::EnumItem& e) { return e.value == item.value; });
        if (same != items.end())
        {
            error_at("value", child,
                     prefix + "map: " + same->name + " and " + item.name + " are both " + std::to_string(item.value) +
                         ": give each value one name",
                     who);
            ok = false;
            continue;
        }
        items.push_back(std::move(item));
    }
    return ok ? std::optional<std::vector<control::EnumItem>>(std::move(items)) : std::nullopt;
}

} // namespace vehicle_sil::config::reader
