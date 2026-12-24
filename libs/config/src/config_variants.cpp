// SPDX-License-Identifier: MIT
//
// Configuration variants, enabled/manual overrides resolution, and command placeholder expansion.
#include "config_reader.hpp"

#include <algorithm>
#include <cstddef>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::config {

namespace reader {

namespace {

/// What a variant may write: its own keys, and the keys of one participant in it. A new thing a
/// variant can change gets its key here, a member of VariantParticipant (or VariantConfig), a
/// branch in read_variant() and a line in apply_variant().
const std::vector<std::string> kVariantKeys = {"participants", "params"};
const std::vector<std::string> kVariantParticipantKeys = {"command", "variables", "network_names", "j1939_nodes", "enabled"};
constexpr const char* kVariantsForm =
    "variants: { small: {}, medium: { participants: { Engine: { command: [./engine_medium] } }, params: { idle_rpm: "
    "650 } } }";

/// The length of the placeholder-like word "{word}" (word: letters, digits, '_') at `at`, or 0.
std::size_t braced_word_at(std::string_view text, std::size_t at)
{
    if (at >= text.size() || text[at] != '{')
    {
        return 0;
    }
    std::size_t end = at + 1;
    while (end < text.size() && is_word_char(text[end]))
    {
        ++end;
    }
    return end > at + 1 && end < text.size() && text[end] == '}' ? end - at + 1 : 0;
}

Finding usage(std::string message)
{
    return Finding{Severity::Error, "usage", std::move(message), 0, "", ""};
}

} // namespace

std::vector<BracePiece> brace_pieces(std::string_view text)
{
    std::vector<BracePiece> out;
    const auto add_text = [&out](char c) {
        if (out.empty() || out.back().kind != BracePiece::Kind::Text)
        {
            out.push_back(BracePiece{BracePiece::Kind::Text, {}});
        }
        out.back().text += c;
    };
    for (std::size_t i = 0; i < text.size();)
    {
        if (text.substr(i, 2) == "{{")
        {
            const std::size_t n = braced_word_at(text, i + 1);
            if (n > 0 && i + 1 + n < text.size() && text[i + 1 + n] == '}')
            {
                out.push_back(BracePiece{BracePiece::Kind::Escaped, std::string(text.substr(i + 1, n))});
                i += n + 2;
                continue;
            }
        }
        if (const std::size_t n = braced_word_at(text, i); n > 0)
        {
            out.push_back(BracePiece{BracePiece::Kind::Word, std::string(text.substr(i, n))});
            i += n;
            continue;
        }
        add_text(text[i++]);
    }
    return out;
}

std::vector<std::string> braced_words(std::string_view text)
{
    std::vector<std::string> out;
    for (const auto& piece : brace_pieces(text))
    {
        if (piece.kind == BracePiece::Kind::Word)
        {
            out.push_back(piece.text);
        }
    }
    return out;
}

bool is_placeholder(std::string_view word)
{
    return std::find(std::begin(kPlaceholders), std::end(kPlaceholders), word) != std::end(kPlaceholders);
}

void lay_network_names(std::vector<NetworkName>& names, const std::vector<NetworkName>& over)
{
    for (const NetworkName& entry : over)
    {
        const auto same = std::find_if(names.begin(), names.end(),
                                       [&entry](const NetworkName& n) { return n.name == entry.name; });
        if (same == names.end())
        {
            names.push_back(entry);
        }
        else
        {
            *same = entry;
        }
    }
}

void lay_j1939_nodes(std::vector<J1939NodeEntry>& entries, const std::vector<J1939NodeEntry>& over)
{
    for (const J1939NodeEntry& entry : over)
    {
        const auto same = std::find_if(entries.begin(), entries.end(), [&entry](const J1939NodeEntry& e) {
            return e.network == entry.network && e.node.from == entry.node.from;
        });
        if (same == entries.end())
        {
            entries.push_back(entry);
        }
        else
        {
            *same = entry;
        }
    }
}

void Reader::read_variants(const detail::YamlNode& node, SimulationConfig& config)
{
    if (!node.is_mapping() || node.mapping_entries.empty())
    {
        error_at("value", node,
                 std::string("variants must be a mapping of variant names to what each changes of the common part (") +
                     kVariantsForm + "), not " +
                     (node.is_mapping() ? std::string("an empty mapping") : shown_value(node)) +
                     "; for a simulation without variants, remove variants");
        return;
    }
    std::set<std::string> seen;
    for (const detail::YamlMapEntry& entry : node.mapping_entries)
    {
        VariantConfig variant;
        variant.name = entry.key;
        variant.line = entry.key_location.line;
        if (!seen.insert(variant.name).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const bool plain = std::none_of(variant.name.begin(), variant.name.end(), [](char c) {
            return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
        });
        if (variant.name.empty() || variant.name.front() == '-' || !plain)
        {
            error_at("value", entry,
                     "variants: a variant's name must be a text on one line that does not start with '-' (it is given "
                     "with --variant), not '" + variant.name + "'");
            continue;
        }
        read_variant(*entry.value, "variant '" + variant.name + "': ", config, variant);
        config.variants.push_back(std::move(variant));
    }
}

void Reader::read_variant(const detail::YamlNode& node, const std::string& prefix, const SimulationConfig& config,
                          VariantConfig& variant)
{
    if (node.is_null())
    {
        return; // "small:" or "small: null" is the common part as it is, as "small: {}"
    }
    if (!node.is_mapping())
    {
        error_at("value", node,
                 prefix + "must be a mapping of what the variant changes (" + join(kVariantKeys) +
                     "), or {} for the common part as it is, not " + shown_value(node));
        return;
    }
    std::set<std::string> seen;
    for (const detail::YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& child = *entry.value;
        if (key == "participants")
        {
            read_variant_participants(child, prefix, config, variant);
        }
        else if (key == "params")
        {
            variant.params = read_params(child, prefix, ParamSource::Variant);
        }
        else
        {
            unknown_key(entry, prefix, kVariantKeys);
        }
    }
}

void Reader::read_variant_participants(const detail::YamlNode& node, const std::string& prefix,
                                       const SimulationConfig& config, VariantConfig& variant)
{
    if (!node.is_mapping())
    {
        error_at("value", node,
                 prefix + "participants must be a mapping of the participants' names to what the variant changes of "
                          "each (participants: { Engine: { command: [./engine_medium] } }), not " +
                     shown_value(node));
        return;
    }
    std::vector<std::string> names;
    for (const auto& p : config.participants)
    {
        if (!p.name.empty())
        {
            names.push_back(p.name);
        }
    }
    std::set<std::string> seen;
    for (const detail::YamlMapEntry& entry : node.mapping_entries)
    {
        VariantParticipant change;
        change.name = entry.key;
        change.line = entry.key_location.line;
        if (!seen.insert(change.name).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& child = *entry.value;
        const auto base = std::find_if(config.participants.begin(), config.participants.end(),
                                       [&change](const ParticipantConfig& p) { return !p.name.empty() && p.name == change.name; });
        if (base == config.participants.end())
        {
            const std::string guess = detail::closest(change.name, names);
            error_at("variant-participant", entry,
                     prefix + "participants has '" + change.name + "', but the file's participants has no participant with "
                              "this name" + (guess.empty() ? "" : " (did you mean '" + guess + "'?)") +
                         ": a variant changes the participants of the common part (for a participant of this variant "
                         "only, list it there with enabled: false and write enabled: true here)" +
                         (names.empty() ? std::string{} : "; the participants are " + join(names)));
            continue;
        }
        const std::string who = change.name;
        const std::string at = prefix + "participant '" + who + "': ";
        if (!child.is_mapping())
        {
            error_at("value", child,
                     at + "must be a mapping of what the variant changes of it (" + join(kVariantParticipantKeys) +
                         "), not " + shown_value(child),
                     who);
            continue;
        }
        std::set<std::string> keys;
        for (const detail::YamlMapEntry& partEntry : child.mapping_entries)
        {
            const std::string& key = partEntry.key;
            if (!keys.insert(key).second)
            {
                continue; // yaml-duplicate-key already emitted
            }
            const detail::YamlNode& part = *partEntry.value;
            if (key == "command")
            {
                if (!base->peer.empty())
                {
                    error_at("peer-command-conflict", partEntry,
                             at + "command cannot override a participant defined by peer '" + base->peer +
                                 "': define the command in the peer file, or write this participant directly with "
                                 "name and command instead of peer",
                             who);
                    change.valid = false;
                    continue;
                }
                // Read and checked as the common one, for the participant's describe.
                ParticipantConfig with;
                with.name = who;
                with.describe = base->describe;
                with.command_line = partEntry.key_location.line;
                read_command(part, at, who, with);
                change.command_line = with.command_line;
                change.valid = !with.command.empty() && check_arguments(at, who, with) && change.valid;
                if (!with.command.empty())
                {
                    change.command = std::move(with.command);
                }
            }
            else if (key == "variables")
            {
                ParticipantConfig with;
                read_variables(part, at, who, with);
                change.variables = std::move(with.variables);
                change.variable_lines = std::move(with.variable_lines);
            }
            else if (key == "network_names")
            {
                change.valid = read_network_names(part, at, who, change.network_names) && change.valid;
            }
            else if (key == "j1939_nodes")
            {
                change.valid = read_j1939_nodes(part, at, who, change.j1939_nodes) && change.valid;
            }
            else if (key == "enabled")
            {
                change.enabled = boolean(part, at, key, who);
            }
            else
            {
                unknown_key(partEntry, at, kVariantParticipantKeys, who);
            }
        }
        variant.participants.push_back(std::move(change));
    }
}

std::vector<Finding> apply_overrides(SimulationConfig& config, const EnabledOverrides& overrides, bool check_names)
{
    std::vector<Finding> errors = override_conflicts(overrides);
    std::vector<std::string> names;
    for (const auto& p : config.participants)
    {
        if (!p.name.empty() && std::find(names.begin(), names.end(), p.name) == names.end())
        {
            names.push_back(p.name);
        }
    }
    std::vector<std::string> reported;
    const auto unknown = [&](const char* option, const std::string& name) {
        // "--manual Engine", or "manual Engine in bench.json" for a name of the request file.
        const std::string written = std::string(option + 2) + " " + name;
        const std::vector<std::string>& ofFile = overrides.origin.participants;
        const bool fromFile = std::find(ofFile.begin(), ofFile.end(), written) != ofFile.end();
        const std::string key = fromFile ? written + " in " + overrides.origin.file : std::string(option) + " " + name;
        if (!check_names || std::find(names.begin(), names.end(), name) != names.end() ||
            std::find(reported.begin(), reported.end(), key) != reported.end())
        {
            return;
        }
        reported.push_back(key);
        // The name of a bridge that run --connect starts: it is not a participant of the file.
        if (const auto network = std::find_if(config.networks.begin(), config.networks.end(),
                                              [&name](const NetworkConfig& n) { return name == "bridge." + n.name; });
            network != config.networks.end())
        {
            // The bridge comes from a network of the request file's connect, or from --connect.
            const std::vector<std::string>& connected = overrides.origin.connected;
            const bool connectInFile = std::find(connected.begin(), connected.end(), network->name) != connected.end();
            errors.push_back(usage(key + ": " + name + " is the bridge that " +
                                   (connectInFile ? "connect in " + overrides.origin.file : std::string("--connect")) +
                                   " starts for the network " + network->name + ", not a participant of the file: to run " +
                                   network->name + " on SIL Kit only, " +
                                   (connectInFile ? "take " + network->name + " out of connect in " + overrides.origin.file
                                                  : "give --connect " + network->name + "=none or leave --connect out")));
            return;
        }
        const std::string guess = detail::closest(name, names);
        errors.push_back(usage(key + (fromFile ? ": the configuration file has no participant with this name"
                                               : ": the file has no participant with this name") +
                               (guess.empty() ? "" : " (did you mean '" + guess + "'?)") + "; its participants are " +
                               join(names)));
    };
    for (const auto& name : overrides.disable)
    {
        unknown("--disable", name);
    }
    for (const auto& name : overrides.enable)
    {
        unknown("--enable", name);
    }
    for (const auto& name : overrides.manual)
    {
        unknown("--manual", name);
    }
    if (!errors.empty())
    {
        return errors;
    }
    for (auto& p : config.participants)
    {
        const auto named = [&p](const std::vector<std::string>& list) {
            return std::find(list.begin(), list.end(), p.name) != list.end();
        };
        if (named(overrides.disable))
        {
            p.enabled = false;
        }
        else if (named(overrides.enable))
        {
            p.enabled = true;
            p.left_out_by_variant = false;
        }
        if (named(overrides.manual))
        {
            p.manual = true;
        }
    }
    return errors;
}

std::vector<Finding> choose_variant(SimulationConfig& config, const std::optional<std::string>& variant, bool check_names)
{
    std::vector<std::string> names;
    for (const auto& v : config.variants)
    {
        names.push_back(v.name);
    }
    if (!variant)
    {
        if (names.empty())
        {
            return {};
        }
        return {usage("the file defines variants, and a check or a run is of one of them: give --variant <name> with one of " +
                      join(names) + " (none of them is the default)")};
    }
    const auto chosen = std::find_if(config.variants.begin(), config.variants.end(),
                                     [&variant](const VariantConfig& v) { return v.name == *variant; });
    if (chosen != config.variants.end())
    {
        detail::apply_variant(config, *chosen);
        return {};
    }
    if (names.empty())
    {
        if (!check_names)
        {
            return {}; // the errors of the text may be why no variant could be read
        }
        return {usage("--variant " + *variant +
                      ": the file defines no variants: leave --variant out, or add variants to the file "
                      "(docs/simulation-config.md)")};
    }
    const std::string guess = detail::closest(*variant, names);
    return {usage("--variant " + *variant + ": the file has no variant with this name" +
                  (guess.empty() ? "" : " (did you mean '" + guess + "'?)") + "; its variants are " + join(names) +
                  // Not said by anything else: a usage error stands alone.
                  (check_names ? "" : "; the file has errors too, which a check with one of these variants reports"))};
}

} // namespace reader

void detail::apply_variant(SimulationConfig& config, const VariantConfig& variant)
{
    config.variant = variant.name;
    for (const VariantParticipant& change : variant.participants)
    {
        const auto p = std::find_if(config.participants.begin(), config.participants.end(),
                                    [&change](const ParticipantConfig& c) { return c.name == change.name; });
        if (p == config.participants.end())
        {
            continue;
        }
        if (change.command)
        {
            p->command = *change.command;
            p->command_line = change.command_line;
        }
        p->valid = p->valid && change.valid;
        for (std::size_t i = 0; i < change.variables.size(); ++i)
        {
            const auto same = std::find_if(p->variables.begin(), p->variables.end(), [&](const control::VariableMapping& m) {
                return m.name == change.variables[i].name;
            });
            if (same == p->variables.end())
            {
                p->variables.push_back(change.variables[i]);
                p->variable_lines.push_back(change.variable_lines[i]);
            }
            else
            {
                p->variable_lines[static_cast<std::size_t>(same - p->variables.begin())] = change.variable_lines[i];
                *same = change.variables[i];
            }
        }
        reader::lay_network_names(p->network_names, change.network_names);
        reader::lay_j1939_nodes(p->j1939_nodes, change.j1939_nodes);
        if (change.enabled)
        {
            p->enabled = *change.enabled;
            p->left_out_by_variant = !*change.enabled;
        }
    }
    for (const ParamValue& param : variant.params)
    {
        const auto same = std::find_if(config.params.begin(), config.params.end(),
                                       [&param](const ParamValue& c) { return c.name == param.name; });
        if (same == config.params.end())
        {
            config.params.push_back(param);
        }
        else
        {
            *same = param;
        }
    }
}

std::vector<Finding> override_conflicts(const EnabledOverrides& overrides)
{
    std::vector<Finding> out;
    std::vector<std::string> seen;
    for (const auto& name : overrides.enable)
    {
        if (std::find(overrides.disable.begin(), overrides.disable.end(), name) != overrides.disable.end() &&
            std::find(seen.begin(), seen.end(), name) == seen.end())
        {
            seen.push_back(name);
            out.push_back(Finding{Severity::Error, "usage", "--disable and --enable both name " + name + ": give one of them",
                                  0, "", ""});
        }
    }
    for (const auto& name : overrides.manual)
    {
        if (std::find(overrides.disable.begin(), overrides.disable.end(), name) != overrides.disable.end() &&
            std::find(seen.begin(), seen.end(), name) == seen.end())
        {
            seen.push_back(name);
            out.push_back(Finding{Severity::Error, "usage",
                                  "--disable and --manual both name " + name +
                                      ": give one of them (--disable leaves it out, --manual has you start it)",
                                  0, "", ""});
        }
    }
    return out;
}

std::vector<std::string> expand_placeholders(const std::vector<std::string>& arguments, std::string_view registry_uri,
                                             std::string_view name)
{
    std::vector<std::string> out;
    out.reserve(arguments.size());
    for (const auto& argument : arguments)
    {
        std::string text;
        for (const auto& piece : reader::brace_pieces(argument))
        {
            if (piece.kind == reader::BracePiece::Kind::Word && piece.text == "{registry_uri}")
            {
                text += registry_uri;
            }
            else if (piece.kind == reader::BracePiece::Kind::Word && piece.text == "{name}")
            {
                text += name;
            }
            else
            {
                text += piece.text;
            }
        }
        out.push_back(std::move(text));
    }
    return out;
}

} // namespace vehicle_sil::config
