// SPDX-License-Identifier: MIT
//
// A participant's "j1939_nodes" section: reading, validation, YAML formatting, feature
// requirements, and --j1939-node argument expansion.
#include "config_reader.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <set>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::config {

namespace reader {

namespace {

/// The keys of one entry of a participant's j1939_nodes (j1939::kNodeOverrideSettings after network).
const std::vector<std::string> kJ1939NodeKeys = {"network",           "from",        "address", "identity_number",
                                                 "function_instance", "ecu_instance"};
/// An entry of j1939_nodes, in messages.
constexpr const char* kJ1939NodeForm = "{ network: VehicleCAN, from: 0x00, address: 0x01, identity_number: 2 }";

} // namespace

bool Reader::read_j1939_nodes(const detail::YamlNode& node, const std::string& prefix, const std::string& who,
                              std::vector<J1939NodeEntry>& entries)
{
    if (!node.is_sequence())
    {
        error_at("value", node,
                 prefix + "j1939_nodes must be a list of the J1939 nodes to change, each with its network and the "
                          "settings to change (j1939_nodes: [" + kJ1939NodeForm + "]), not " + shown_value(node),
                 who);
        return false;
    }
    bool ok = true;
    for (const auto& itemPtr : node.sequence_items)
    {
        const detail::YamlNode& item = *itemPtr;
        if (!item.is_mapping())
        {
            error_at("value", item,
                     prefix + "j1939_nodes: an entry must be a mapping with network and the settings to change (" +
                         kJ1939NodeForm + "), not " + shown_value(item),
                     who);
            ok = false;
            continue;
        }
        if (auto entry = read_j1939_node(item, prefix + "j1939_nodes: ", who))
        {
            entries.push_back(std::move(*entry));
        }
        else
        {
            ok = false;
        }
    }
    return ok;
}

std::optional<J1939NodeEntry> Reader::read_j1939_node(const detail::YamlNode& node, const std::string& prefix,
                                                      const std::string& who)
{
    J1939NodeEntry entry;
    entry.line = node.location.line;
    bool ok = true;
    bool hasNetwork = false;
    std::set<std::string> seen;
    for (const detail::YamlMapEntry& childEntry : node.mapping_entries)
    {
        const std::string& key = childEntry.key;
        if (!seen.insert(key).second)
        {
            ok = false;
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& child = *childEntry.value;
        if (key == "network")
        {
            hasNetwork = true;
            if (has_contract_error_at(child))
            {
                ok = false;
                continue;
            }
            if (!child.is_string() || child.string_value.empty())
            {
                error_at("value", child,
                         prefix + "network must be the simulation's name of the node's CAN network (a name in "
                                  "networks), not " + shown_value(child),
                         who);
                ok = false;
                continue;
            }
            entry.network = child.string_value;
            // run gives "--j1939-node <network>=<settings>", which the executable splits at the first '='.
            if (entry.network.front() == '-' || entry.network.find('=') != std::string::npos)
            {
                error_at("value", child,
                         prefix + "the network '" + entry.network + "' cannot be given to the executable (run passes "
                                  "--j1939-node <network>=<settings>, which is split at the first '='): a network with "
                                  "j1939_nodes needs a name that has no '=' and does not start with '-'; change the "
                                  "name in networks",
                         who, entry.network);
                ok = false;
            }
            continue;
        }
        const auto setting = std::find(kJ1939NodeKeys.begin(), kJ1939NodeKeys.end(), key);
        if (setting == kJ1939NodeKeys.end())
        {
            unknown_key(childEntry, prefix, kJ1939NodeKeys, who);
            ok = false;
            continue;
        }
        if (has_contract_error_at(child))
        {
            ok = false;
            continue;
        }
        // The ranges of j1939::NodeOverride; a value above one is refused, never cut.
        const std::uint32_t max = key == "from" || key == "address" ? 254
                                  : key == "identity_number"        ? 2097151
                                  : key == "function_instance"      ? 31
                                                                    : 7;
        const auto value = whole_number(child, max);
        if (!value)
        {
            const std::string meaning =
                key == "from"      ? "the address of the node in the executable's code, "
                : key == "address" ? "the node's new address, "
                                   : std::string{};
            const std::string any = key == "from"      ? "; 254: a node that takes any free address"
                                    : key == "address" ? "; 254: any free address"
                                                       : std::string{};
            error_at("value", child,
                     prefix + key + " must be " + meaning + "a number from 0 to " + std::to_string(max) +
                         " (decimal, or 0x.. in hexadecimal" + any + "), not " + shown_value(child),
                     who, entry.network);
            ok = false;
            continue;
        }
        if (key == "from")
        {
            entry.node.from = static_cast<j1939::Address>(*value);
        }
        else if (key == "address")
        {
            entry.node.address = static_cast<j1939::Address>(*value);
        }
        else if (key == "identity_number")
        {
            entry.node.identity_number = *value;
        }
        else if (key == "function_instance")
        {
            entry.node.function_instance = static_cast<std::uint8_t>(*value);
        }
        else
        {
            entry.node.ecu_instance = static_cast<std::uint8_t>(*value);
        }
    }
    if (!hasNetwork)
    {
        error("missing-key", entry.line,
              prefix + "an entry has no network: add network: <the simulation's name of the node's CAN network> (" +
                  kJ1939NodeForm + ")",
              who);
        ok = false;
    }
    return ok ? std::optional<J1939NodeEntry>(std::move(entry)) : std::nullopt;
}

std::string Reader::written_j1939_nodes(const std::vector<std::string>& command, std::size_t at)
{
    const std::string_view option = ecu_executable::kJ1939NodeArgument;
    std::string value;
    if (command[at].size() > option.size())
    {
        value = command[at].substr(option.size() + 1);
    }
    else if (at + 1 < command.size())
    {
        value = command[at + 1];
    }
    const ecu_executable::J1939NodeArgument read = ecu_executable::parse_j1939_node_argument(value);
    if (!read.entry)
    {
        return "the node in j1939_nodes";
    }
    return "j1939_nodes: [" + j1939_node_yaml(*read.entry) + "]";
}

void Reader::check_j1939_nodes(SimulationConfig& config)
{
    std::vector<std::vector<Finding>> common(config.participants.size());
    for (std::size_t i = 0; i < config.participants.size(); ++i)
    {
        ParticipantConfig& p = config.participants[i];
        common[i] = j1939_node_findings(config, p, nullptr, nullptr);
        for (const Finding& f : common[i])
        {
            add_with_prefix(f, participant_prefixes_[i]);
        }
        p.valid = p.valid && !has_error(common[i]);
    }
    for (VariantConfig& variant : config.variants)
    {
        for (VariantParticipant& change : variant.participants)
        {
            const auto base = std::find_if(config.participants.begin(), config.participants.end(),
                                           [&change](const ParticipantConfig& p) { return p.name == change.name; });
            if (base == config.participants.end() ||
                (change.j1939_nodes.empty() && change.network_names.empty() && !change.command))
            {
                continue;
            }
            const auto i = static_cast<std::size_t>(base - config.participants.begin());
            ParticipantConfig merged = *base;
            if (change.command)
            {
                merged.command = *change.command;
                merged.command_line = change.command_line;
            }
            lay_network_names(merged.network_names, change.network_names);
            lay_j1939_nodes(merged.j1939_nodes, change.j1939_nodes);
            std::vector<Finding> own = j1939_node_findings(config, merged, &*base, &change);
            std::erase_if(own, [&](const Finding& f) {
                return std::find(common[i].begin(), common[i].end(), f) != common[i].end();
            });
            for (const Finding& f : own)
            {
                add_with_prefix(f, "variant '" + variant.name + "': participant '" + change.name + "': ");
            }
            change.valid = change.valid && !has_error(own);
        }
    }
}

std::vector<Finding> Reader::j1939_node_findings(const SimulationConfig& config, const ParticipantConfig& participant,
                                                 const ParticipantConfig* common,
                                                 const VariantParticipant* change) const
{
    std::vector<Finding> out;
    const std::string& who = participant.name;
    const auto finding = [&](const char* code, std::size_t line, std::string message, const std::string& network) {
        out.push_back(Finding{Severity::Error, code, std::move(message), line, who, network});
    };
    const auto of_variant = [change](const J1939NodeEntry& entry) {
        return change != nullptr &&
               std::find(change->j1939_nodes.begin(), change->j1939_nodes.end(), entry) != change->j1939_nodes.end();
    };
    std::vector<std::string> canNetworks;
    for (const NetworkConfig& network : config.networks)
    {
        if (network.valid && network.kind == NetworkKind::Can)
        {
            canNetworks.push_back(network.name);
        }
    }
    const std::vector<NetworkName> renames = renamed_networks(participant);
    for (const J1939NodeEntry& entry : participant.j1939_nodes)
    {
        const std::string at = "j1939_nodes (line " + std::to_string(entry.line) + ") names the network '" +
                               entry.network + "', which ";
        const auto declared = std::find_if(config.networks.begin(), config.networks.end(),
                                           [&entry](const NetworkConfig& n) { return n.name == entry.network; });
        const auto renamed = std::find_if(renames.begin(), renames.end(),
                                          [&entry](const NetworkName& n) { return n.from == entry.network; });
        const bool simulationName = std::any_of(renames.begin(), renames.end(),
                                                [&entry](const NetworkName& n) { return n.name == entry.network; });
        if (renamed != renames.end() && !simulationName)
        {
            finding("j1939-node-undeclared", entry.line,
                    at + "is the executable's name; network_names (line " + std::to_string(renamed->line) +
                        ") calls it '" + renamed->name + "' in the simulation: write network: " + renamed->name,
                    entry.network);
        }
        else if (declared == config.networks.end())
        {
            const std::string guess = detail::closest(entry.network, canNetworks);
            finding("j1939-node-undeclared", entry.line,
                    at + "is not in networks: network is the simulation's name of a CAN network" +
                        (guess.empty() ? std::string{} : " (did you mean '" + guess + "'?)"),
                    entry.network);
        }
        else if (declared->valid && declared->kind != NetworkKind::Can)
        {
            finding("j1939-node-undeclared", entry.line,
                    at + "is a " + to_string(declared->kind) + " network (line " + std::to_string(declared->line) +
                        "): j1939_nodes is for J1939 nodes on a CAN network",
                    entry.network);
        }
        if (kArgumentsInCodePage && entry.node.changes() && !all_ascii(entry.network))
        {
            finding("j1939-node-not-ascii", entry.line,
                    at + "has characters that are not ASCII, which an ECU executable on Windows does not take with "
                         "--j1939-node (its arguments arrive in the code page, not in UTF-8): use ASCII names for a "
                         "network with j1939_nodes (change the name in networks)",
                    entry.network);
        }
    }
    // The entries of each network together: one entry for each node. The entries of a variant
    // alone first (laying them over the common ones keeps the last of two for one node); a
    // network where they clash is not looked at again with the common ones (one finding).
    std::vector<std::string> said;
    const auto clashes = [&](const std::vector<J1939NodeEntry>& entries, bool mixed) {
        std::vector<std::string> networks;
        for (const J1939NodeEntry& entry : entries)
        {
            if (std::find(networks.begin(), networks.end(), entry.network) == networks.end() &&
                std::find(said.begin(), said.end(), entry.network) == said.end())
            {
                networks.push_back(entry.network);
            }
        }
        for (const std::string& network : networks)
        {
            std::vector<const J1939NodeEntry*> on;
            std::vector<j1939::NodeOverride> nodes;
            for (const J1939NodeEntry& entry : entries)
            {
                if (entry.network == network)
                {
                    on.push_back(&entry);
                    nodes.push_back(entry.node);
                }
            }
            const auto clash = j1939::find_node_override_clash(nodes);
            if (!clash)
            {
                continue;
            }
            said.push_back(network);
            const J1939NodeEntry& a = *on[clash->first];
            const J1939NodeEntry& b = *on[clash->second];
            const std::string variantNote =
                mixed && of_variant(a) != of_variant(b)
                    ? "; an entry of a variant replaces the common entry only if both have the same network and the "
                      "same from (or both have no from)"
                    : std::string{};
            const std::size_t later = std::max(a.line, b.line);
            if (clash->without_from)
            {
                const J1939NodeEntry& bare = !a.node.from ? a : b;
                const J1939NodeEntry& other = &bare == &a ? b : a;
                finding("j1939-node-duplicate", later,
                        "j1939_nodes has an entry without from (line " + std::to_string(bare.line) + ") for '" +
                            network + "', which stands for the only node of the executable there, and another entry "
                            "for that network (line " + std::to_string(other.line) +
                            "): give every entry of this network a from (the address in the executable's code)" +
                            variantNote,
                        network);
            }
            else
            {
                finding("j1939-node-duplicate", later,
                        "j1939_nodes has two entries (lines " + std::to_string(std::min(a.line, b.line)) + " and " +
                            std::to_string(later) + ") for the node that the executable's code puts at " +
                            j1939::coded_address_text(*a.node.from) + " on '" + network +
                            "': write its settings in one entry" + variantNote,
                        network);
            }
        }
    };
    if (change != nullptr)
    {
        clashes(change->j1939_nodes, false);
    }
    clashes(participant.j1939_nodes, change != nullptr);
    const std::vector<std::string> given = j1939_node_arguments(participant);
    if (given.empty() || participant.describe)
    {
        return out;
    }
    const auto has_option = [](const std::vector<std::string>& words) {
        return std::any_of(words.begin() + (words.empty() ? 0 : 1), words.end(), [](const std::string& word) {
            return launcher_argument(word) == ecu_executable::kJ1939NodeArgument;
        });
    };
    const bool commonGives = common != nullptr && !j1939_node_arguments(*common).empty();
    if (has_option(participant.command) && !(commonGives && has_option(common->command)))
    {
        finding("launcher-argument", participant.command_line,
                "the command has --j1939-node, and the participant has j1939_nodes, for which vehicle_sil_launch "
                "gives the executable --j1939-node itself (" + join_words(given) + "): remove --j1939-node from the "
                "command and write every node in j1939_nodes",
                "");
    }
    return out;
}

void note_unchecked_j1939_nodes(const SimulationConfig& config, std::vector<Finding>& findings)
{
    for (const ParticipantConfig& p : config.participants)
    {
        const std::vector<std::string> given = j1939_node_arguments(p);
        if (p.describe || !p.enabled || p.name.empty() || given.empty())
        {
            continue;
        }
        std::string text;
        for (const std::string& word : given)
        {
            text += (text.empty() ? "" : " ") + word;
        }
        const auto first = std::find_if(p.j1939_nodes.begin(), p.j1939_nodes.end(),
                                        [](const J1939NodeEntry& e) { return e.node.changes(); });
        findings.push_back(Finding{
            Severity::Note, "j1939-node-not-checked",
            "participant '" + p.name + "': j1939_nodes of a participant that is not described (describe: false) is not "
            "checked; run starts it with " + text + ", which only an ecu_main executable with \"j1939-node\" in its "
            "features takes",
            first->line, p.name, ""});
    }
}

} // namespace reader

std::vector<std::string> j1939_node_arguments(const ParticipantConfig& participant)
{
    std::vector<std::string> out;
    for (const J1939NodeEntry& entry : participant.j1939_nodes)
    {
        if (entry.node.changes())
        {
            out.emplace_back(ecu_executable::kJ1939NodeArgument);
            out.push_back(ecu_executable::format_j1939_node_argument(entry));
        }
    }
    return out;
}

std::vector<J1939NodeFeatureNeed> required_j1939_node_features(const ParticipantConfig& participant,
                                                               std::span<const J1939NodeSettingFeature> table)
{
    std::vector<J1939NodeFeatureNeed> out;
    for (const J1939NodeEntry& entry : participant.j1939_nodes)
    {
        if (!entry.node.changes())
        {
            continue; // not given to the executable
        }
        const j1939::NodeOverride& n = entry.node;
        const std::pair<std::string_view, bool> settings[] = {{"from", n.from.has_value()},
                                                              {"address", n.address.has_value()},
                                                              {"identity_number", n.identity_number.has_value()},
                                                              {"function_instance", n.function_instance.has_value()},
                                                              {"ecu_instance", n.ecu_instance.has_value()}};
        for (const auto& [setting, given] : settings)
        {
            if (!given)
            {
                continue;
            }
            for (const J1939NodeSettingFeature& row : table)
            {
                if (row.setting == setting &&
                    std::none_of(out.begin(), out.end(), [&row](const J1939NodeFeatureNeed& need) { return need.feature == row.feature; }))
                {
                    out.push_back(J1939NodeFeatureNeed{std::string(row.feature), std::string(setting), entry.line});
                }
            }
        }
    }
    return out;
}

std::string j1939_node_settings_yaml(const j1939::NodeOverride& node)
{
    std::string out;
    const auto add = [&out](const char* setting, const std::string& value) {
        out += (out.empty() ? "" : ", ") + std::string(setting) + ": " + value;
    };
    if (node.from)
    {
        add("from", j1939::node_override_address_text(*node.from));
    }
    if (node.address)
    {
        add("address", j1939::node_override_address_text(*node.address));
    }
    if (node.identity_number)
    {
        add("identity_number", std::to_string(*node.identity_number));
    }
    if (node.function_instance)
    {
        add("function_instance", std::to_string(*node.function_instance));
    }
    if (node.ecu_instance)
    {
        add("ecu_instance", std::to_string(*node.ecu_instance));
    }
    return out;
}

std::string j1939_node_yaml(const ecu_executable::J1939NodeOverride& entry)
{
    const std::string settings = j1939_node_settings_yaml(entry.node);
    return "{ network: " + entry.network + (settings.empty() ? std::string{} : ", " + settings) + " }";
}

} // namespace vehicle_sil::config
