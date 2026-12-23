// SPDX-License-Identifier: MIT
//
// The "participants" section of a simulation configuration: participant entries, roles,
// command/argument validation, and network_names reading, validation, and argument expansion.
#include "config_reader.hpp"

#include <algorithm>
#include <cstddef>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::config {

namespace reader {

namespace {

const std::vector<std::string> kParticipantKeys = {"name",    "command", "peer",    "step_ms", "describe", "required",
                                                   "enabled", "manual",  "role",    "variables",
                                                   "network_names", "j1939_nodes"};
/// The form of network_names, in messages.
constexpr const char* kNetworkNamesForm = "network_names: { <simulation's name>: <executable's name> }";
/// What each role is for, in the message of a role that is none of them.
constexpr const char* kRoleMeanings =
    "ecu: an ECU of the vehicle, the default; test: a participant for testing, such as a spy or a tool that talks to "
    "the ECUs, not counted as an ECU; bridge: it carries networks to real buses";

/// The roles a participant may have (kParticipantRoles): "ecu, test or bridge".
std::string roles_text()
{
    std::vector<std::string> names;
    for (const ParticipantRole role : kParticipantRoles)
    {
        names.emplace_back(to_string(role));
    }
    return detail::or_list(names);
}

} // namespace

std::optional<ParticipantRole> Reader::read_role(const detail::YamlNode& node, const std::string& prefix,
                                                 const std::string& participant)
{
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (node.is_string())
    {
        if (const auto role = participant_role_named(node.string_value))
        {
            return role;
        }
    }
    const std::string low = node.is_string() ? lower(node.string_value) : std::string{};
    error_at("value", node,
             prefix + "role is " + shown_value(node) + ": write " +
                 (participant_role_named(low) ? low + " (lower case)" : roles_text() + " (" + kRoleMeanings + ")"),
             participant);
    return std::nullopt;
}

std::optional<std::string> Reader::read_peer_path(const detail::YamlNode& node, const std::string& prefix,
                                                  const std::string& participant)
{
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (!node.is_string() || node.string_value.empty())
    {
        error_at("value", node,
                 prefix + "peer must be a path to a peer definition file (e.g. engine/peer.yaml), not " +
                     shown_value(node),
                 participant);
        return std::nullopt;
    }
    const std::string& text = node.string_value;
    const auto control = std::find_if(text.begin(), text.end(), [](char c) {
        return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
    });
    if (control != text.end() || !vehicle_sil::detail::is_utf8(text))
    {
        error_at("value", node,
                 prefix + "peer must be UTF-8 text on one line without control characters",
                 participant);
        return std::nullopt;
    }
    if (text == "." || text == ".." || text.back() == '/' || text.back() == '\\')
    {
        error_at("value", node,
                 prefix + "peer must name a peer definition file, not a directory (e.g. engine/peer.yaml)",
                 participant);
        return std::nullopt;
    }
    return text;
}

bool Reader::check_participant_name(const detail::YamlNode& nameNode, const std::string& nameValue,
                                    const std::string& prefix, const std::string& who)
{
    if (nameValue.front() == '-')
    {
        error_at("value", nameNode,
                 prefix + "a participant's name must not start with '-' (the executable would read it as an option)",
                 who);
        return false;
    }
    if (nameValue.find('.') != std::string::npos)
    {
        error_at("value", nameNode,
                 prefix + "a participant's name must not contain '.' (scenarios and tools split '<participant>.<variable>' "
                          "at the first '.'; replace '.' with '_' or '-')",
                 who);
        return false;
    }
    if (nameValue == kControllerName)
    {
        error_at("reserved-name", nameNode,
                 prefix + "the name " + std::string(kControllerName) +
                     " is the controller's, which vehicle_sil_launch runs: choose another name",
                 who);
        return false;
    }
    return true;
}

void Reader::read_participants(const detail::YamlNode& node, SimulationConfig& config)
{
    if (!node.is_sequence())
    {
        error_at("value", node,
                 "participants must be a list of participants (\"- name: <name>\" and \"command: [<executable>]\"), "
                 "not " + shown_value(node));
        return;
    }
    if (node.sequence_items.empty())
    {
        error_at("value", node, "participants is empty: list the participants of the simulation");
        return;
    }
    std::map<std::string, std::size_t> names;
    for (std::size_t index = 0; index < node.sequence_items.size(); ++index)
    {
        const detail::YamlNode& item = *node.sequence_items[index];
        const std::string at = "participants[" + std::to_string(index) + "]";
        if (!item.is_mapping())
        {
            error_at("value", item,
                     at + " must be a participant with name and command, not " + shown_value(item));
            continue;
        }
        ParticipantConfig participant;
        participant.line = item.location.line;
        participant.command_line = participant.line;
        participant.step_line = participant.line;
        const detail::YamlNode* nameNode = item.find("name");
        const auto explicitName = nameNode == nullptr ? std::nullopt : this->name(*nameNode, at + ": ", "participant");
        const detail::YamlNode* peerNode = item.find("peer");
        const bool hasPeerKey = peerNode != nullptr;
        std::optional<std::string> peerPath;
        std::optional<PeerConfig> resolvedPeer;
        if (hasPeerKey)
        {
            for (const detail::YamlMapEntry& entry : item.mapping_entries)
            {
                if (entry.key == "peer")
                {
                    participant.peer_line = entry.key_location.line;
                    break;
                }
            }
            const std::string peerPrefix = explicitName ? "participant '" + *explicitName + "': " : at + ": ";
            peerPath = read_peer_path(*peerNode, peerPrefix, explicitName.value_or(""));
            if (peerPath)
            {
                participant.peer = *peerPath;
                if (!read_peer_)
                {
                    error("peer-file", participant.peer_line,
                          peerPrefix + "peer '" + *peerPath +
                              "' cannot be read: no peer file reader was provided",
                          explicitName.value_or(""));
                }
                else
                {
                    std::string problem;
                    if (std::optional<PeerDocument> doc = read_peer_(*peerPath, problem))
                    {
                        participant.peer_file = doc->file.empty() ? *peerPath : doc->file;
                        participant.peer_resolved_path = doc->resolved_path;
                        participant.base_dir = doc->base_dir;
                        PeerRead parsed = read_peer_config(doc->text);
                        const std::string dedupeKey =
                            !doc->resolved_path.empty() ? doc->resolved_path.generic_string() : participant.peer_file;
                        if (!parsed.findings.empty() && reported_peer_files_.insert(dedupeKey).second)
                        {
                            for (Finding& f : parsed.findings)
                            {
                                if (f.file.empty())
                                {
                                    f.file = participant.peer_file;
                                }
                                if (f.participant.empty() && explicitName)
                                {
                                    f.participant = *explicitName;
                                }
                                findings_.push_back(std::move(f));
                            }
                        }
                        if (parsed.peer)
                        {
                            resolvedPeer = std::move(parsed.peer);
                        }
                    }
                    else
                    {
                        error("peer-file", participant.peer_line,
                              peerPrefix + "peer '" + *peerPath + "': " +
                                  (problem.empty() ? std::string("cannot read the peer definition file") : problem),
                              explicitName.value_or(""));
                    }
                }
            }
        }

        const std::optional<std::string> effectiveName =
            explicitName ? explicitName : (resolvedPeer ? std::optional<std::string>(resolvedPeer->name) : std::nullopt);
        const std::string who = effectiveName.value_or("");
        const std::string prefix = effectiveName ? "participant '" + *effectiveName + "': " : at + ": ";
        // Whether the entry can be described and compared: a name, a command (unless manual
        // with describe: false), a known describe; an unknown key or a bad step_ms does not
        // stop that.
        bool usable = effectiveName.has_value() && (!hasPeerKey || resolvedPeer.has_value());
        bool hasCommand = false;
        std::size_t commandKeyLine = participant.line;
        bool describeRead = true;
        bool manualRead = true;
        std::size_t requiredLine = 0;
        std::set<std::string> seen;
        for (const detail::YamlMapEntry& entry : item.mapping_entries)
        {
            const std::string& key = entry.key;
            if (!seen.insert(key).second)
            {
                if (key == "peer" || key == "command" || key == "name")
                {
                    usable = false;
                }
                continue; // yaml-duplicate-key already emitted
            }
            const detail::YamlNode& child = *entry.value;
            if (key == "command")
            {
                hasCommand = true;
                commandKeyLine = entry.key_location.line;
                if (hasPeerKey)
                {
                    error_at("peer-command-conflict", entry,
                             prefix + "command cannot be written together with peer" +
                                 (participant.peer.empty() ? std::string{} : " '" + participant.peer + "'") +
                                 ": the peer definition file owns the command (remove command, or remove peer to "
                                 "define this participant directly)",
                             who);
                    usable = false;
                }
                else
                {
                    participant.command_line = entry.key_location.line;
                    read_command(child, prefix, who, participant);
                    usable = usable && !participant.command.empty();
                }
            }
            else if (key == "peer")
            {
                // Already resolved before reading the other keys so the default name is known.
            }
            else if (key == "step_ms")
            {
                participant.step_line = entry.key_location.line;
                participant.step_ms = millis(child, prefix, key, "the step the executable reports", who);
            }
            else if (key == "describe")
            {
                const auto describe = boolean(child, prefix, key, who);
                participant.describe = describe.value_or(true);
                describeRead = describe.has_value();
                usable = usable && describeRead;
            }
            else if (key == "required")
            {
                requiredLine = entry.key_location.line;
                participant.required = boolean(child, prefix, key, who).value_or(true);
            }
            else if (key == "enabled")
            {
                const auto enabled = boolean(child, prefix, key, who);
                participant.enabled = enabled.value_or(true);
                // Not known whether to leave it out: neither described nor started.
                usable = usable && enabled.has_value();
            }
            else if (key == "manual")
            {
                const auto manual = boolean(child, prefix, key, who);
                participant.manual = manual.value_or(false);
                manualRead = manual.has_value();
            }
            else if (key == "role")
            {
                const auto role = read_role(child, prefix, who);
                participant.role = role.value_or(ParticipantRole::Ecu);
            }
            else if (key == "variables")
            {
                read_variables(child, prefix, who, participant);
            }
            else if (key == "network_names")
            {
                usable = read_network_names(child, prefix, who, participant.network_names) && usable;
            }
            else if (key == "j1939_nodes")
            {
                usable = read_j1939_nodes(child, prefix, who, participant.j1939_nodes) && usable;
            }
            else if (key != "name")
            {
                unknown_key(entry, prefix, kParticipantKeys, who);
            }
        }
        if (hasPeerKey && !hasCommand && resolvedPeer)
        {
            participant.command = resolvedPeer->command;
            participant.command_line = participant.peer_line;
            static_cast<void>(commandKeyLine);
        }
        if (nameNode == nullptr && !hasPeerKey)
        {
            error("missing-key", participant.line,
                  at + " has no name: add name: <the participant's name> (an ecu_main executable gets it with --name)");
        }
        else if (explicitName && nameNode != nullptr)
        {
            usable = check_participant_name(*nameNode, *explicitName, prefix, who) && usable;
        }
        const bool commandOptional = manualRead && describeRead && participant.manual && !participant.describe;
        if (!hasPeerKey && !hasCommand && !commandOptional)
        {
            error("missing-key", participant.line, prefix + "no command: add command: [<path of the executable>]", who);
            usable = false;
        }
        // Which arguments are allowed depends on describe: not checked while it is unknown.
        if (!participant.command.empty() && describeRead)
        {
            usable = check_arguments(prefix, who, participant) && usable;
        }
        // A bridge (role: bridge) joins on its own, outside the coordinated start, also with
        // describe: true.
        if (participant.describe && describeRead && !participant.required && participant.role != ParticipantRole::Bridge)
        {
            error("not-required-ecu", requiredLine,
                  prefix + "required: false is only for executables with describe: false and for bridges (role: "
                           "bridge), which join on their own: an ecu_main executable, also one marked role: bridge, "
                           "joins as a coordinated participant, which SIL Kit starts only among the required "
                           "participants; remove required: false (to run the simulation without this ECU, write "
                           "enabled: false instead, or give vehicle_sil_launch --disable " +
                      (who.empty() ? std::string("<name>") : who) + ")",
                  who);
        }
        if (!participant.describe && participant.step_ms)
        {
            note("step-not-checked", participant.step_line,
                 prefix + "step_ms is not compared for a participant with describe: false (it does not report its "
                          "step): remove it, or set describe: true for an ecu_main executable",
                 who);
        }
        if (!participant.describe && !participant.variables.empty())
        {
            note("variable-map-not-checked", participant.variable_lines.front(),
                 prefix + "variables is not compared for a participant with describe: false (the launcher does not "
                          "know its variables before the run): the mappings apply when its control agent connects, "
                          "and vehicle_sil_launch run reports those that do not fit",
                 who);
        }
        if (effectiveName)
        {
            const auto [it, inserted] = names.emplace(*effectiveName, participant.line);
            if (!inserted)
            {
                error("duplicate-name", participant.line,
                      "participant '" + *effectiveName + "' is listed twice (first at line " + std::to_string(it->second) +
                          "); give each participant its own name (for a second copy of an ECU, e.g. " + *effectiveName + "_2)",
                      *effectiveName);
                usable = false;
            }
        }
        participant.name = who;
        participant.valid = usable;
        config.participants.push_back(std::move(participant));
        participant_prefixes_.push_back(prefix);
    }
}

bool Reader::read_network_names(const detail::YamlNode& node, const std::string& prefix, const std::string& who,
                                std::vector<NetworkName>& names)
{
    if (!node.is_mapping())
    {
        error_at("value", node,
                 prefix + "network_names must be a mapping of the simulation's network names (the names in networks) "
                          "to the names the executable's code gives them (network_names: { VehicleCAN: J1939_CAN }), "
                          "not " + shown_value(node),
                 who);
        return false;
    }
    bool ok = true;
    std::set<std::string> seen;
    for (const detail::YamlMapEntry& entryNode : node.mapping_entries)
    {
        NetworkName entry;
        entry.name = entryNode.key;
        entry.line = entryNode.key_location.line;
        if (!seen.insert(entry.name).second)
        {
            ok = false;
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& child = *entryNode.value;
        if (has_contract_error_at(child))
        {
            ok = false;
            continue;
        }
        if (!child.is_string() || child.string_value.empty())
        {
            error_at("value", child,
                     prefix + "network_names: '" + entry.name + "' must have the name the executable's code gives this "
                              "network (a text, as in VehicleCAN: J1939_CAN), not " + shown_value(child),
                     who, entry.name);
            ok = false;
            continue;
        }
        entry.from = child.string_value;
        // run gives "--map-network <key>=<value>", which the executable splits at the first '='.
        if (entry.name.empty() || entry.name.front() == '-' || entry.name.find('=') != std::string::npos)
        {
            error_at("value", entryNode,
                     prefix + "network_names: the key '" + entry.name + "' cannot be given to the executable (run "
                              "passes --map-network <key>=<value>, which is split at the first '='): a network that "
                              "is named here needs a name that is not empty, has no '=' and does not start with '-'; "
                              "change the name in networks",
                     who, entry.name);
            ok = false;
            continue;
        }
        names.push_back(std::move(entry));
    }
    return ok;
}

std::string Reader::written_network_names(const std::vector<std::string>& command, std::size_t at)
{
    const std::string_view option = ecu_executable::kMapNetworkArgument;
    std::string value;
    if (command[at].size() > option.size())
    {
        value = command[at].substr(option.size() + 1);
    }
    else if (at + 1 < command.size())
    {
        value = command[at + 1];
    }
    const std::size_t split = value.find('=');
    if (split == std::string::npos || split == 0 || split + 1 == value.size())
    {
        return kNetworkNamesForm;
    }
    return "network_names: { " + value.substr(0, split) + ": " + value.substr(split + 1) + " }";
}

void Reader::check_network_names(SimulationConfig& config)
{
    for (std::size_t i = 0; i < config.participants.size(); ++i)
    {
        ParticipantConfig& p = config.participants[i];
        const std::string& prefix = participant_prefixes_[i];
        const std::size_t before = findings_.size();
        check_network_name_lines(config, prefix, p.name, p.network_names);
        check_network_name_set(prefix, p, p.command, p.command_line, p.network_names, nullptr);
        p.valid = p.valid && !any_error_since(before);
    }
    for (VariantConfig& variant : config.variants)
    {
        for (VariantParticipant& change : variant.participants)
        {
            const auto base = std::find_if(config.participants.begin(), config.participants.end(),
                                           [&change](const ParticipantConfig& p) { return p.name == change.name; });
            if (base == config.participants.end() || (change.network_names.empty() && !change.command))
            {
                continue;
            }
            const std::string prefix = "variant '" + variant.name + "': participant '" + change.name + "': ";
            const std::size_t before = findings_.size();
            check_network_name_lines(config, prefix, change.name, change.network_names);
            ParticipantConfig merged = *base;
            lay_network_names(merged.network_names, change.network_names);
            check_network_name_set(prefix, merged, change.command ? *change.command : base->command,
                                   change.command ? change.command_line : base->command_line, merged.network_names,
                                   &*base, &change);
            change.valid = change.valid && !any_error_since(before);
        }
    }
}

void Reader::check_network_name_lines(const SimulationConfig& config, const std::string& prefix, const std::string& who,
                                      const std::vector<NetworkName>& names)
{
    std::vector<std::string> declared;
    for (const auto& network : config.networks)
    {
        declared.push_back(network.name);
    }
    const auto in_networks = [&declared](const std::string& name) {
        return std::find(declared.begin(), declared.end(), name) != declared.end();
    };
    for (const NetworkName& entry : names)
    {
        if (!entry.renames())
        {
            continue;
        }
        if (!in_networks(entry.name))
        {
            const std::string guess = detail::closest(entry.name, declared);
            error("network-map-undeclared", entry.line,
                  prefix + "network_names has the key '" + entry.name + "', which is not in networks: the key is the "
                           "simulation's name (a name from networks), the value is the executable's name" +
                      (in_networks(entry.from) ? ". '" + entry.from + "' is in networks, so the two are the wrong "
                                                 "way round: write " + entry.from + ": " + entry.name
                       : guess.empty()         ? "; correct the key, or add '" + entry.name + "' to networks"
                                               : " (did you mean '" + guess + "'?)"),
                  who, entry.name);
        }
        if (kArgumentsInCodePage && !(all_ascii(entry.name) && all_ascii(entry.from)))
        {
            error("network-map-not-ascii", entry.line,
                  prefix + "network_names: '" + entry.name + ": " + entry.from + "' has characters that are not "
                           "ASCII, which an ECU executable on Windows does not take with --map-network (its "
                           "arguments arrive in the code page, not in UTF-8): use ASCII names for a network that is "
                           "renamed (change the name in networks, or have the ECU's author change the name in its "
                           "code)",
                  who, entry.name);
        }
    }
}

void Reader::check_network_name_set(const std::string& prefix, const ParticipantConfig& participant,
                                    const std::vector<std::string>& command, std::size_t command_line,
                                    const std::vector<NetworkName>& names, const ParticipantConfig* common,
                                    const VariantParticipant* change)
{
    const std::string& who = participant.name;
    const auto of_variant = [change](const NetworkName& entry) {
        return change != nullptr &&
               std::find(change->network_names.begin(), change->network_names.end(), entry) != change->network_names.end();
    };
    std::vector<const NetworkName*> renames;
    for (const NetworkName& entry : names)
    {
        if (!entry.renames())
        {
            continue;
        }
        const auto same = std::find_if(renames.begin(), renames.end(),
                                       [&entry](const NetworkName* other) { return other->from == entry.from; });
        if (same != renames.end() && common != nullptr && of_variant(entry) != of_variant(**same))
        {
            // A line of the variant beside a common line of another key: the variant moves the
            // network to another bus. Removing either line is not what is meant (the common one
            // is the other variants'), so the message has the line that takes the common one away.
            const NetworkName& shared = of_variant(entry) ? **same : entry;
            const NetworkName& own = of_variant(entry) ? entry : **same;
            error("network-map-collision", own.line,
                  prefix + "network_names gives the executable's network '" + entry.from + "' two names, '" +
                      shared.name + "' (line " + std::to_string(shared.line) + ", the common part) and '" + own.name +
                      "' (line " + std::to_string(own.line) + ", this variant), but a network of an ECU is on one bus: "
                      "to have it on '" + own.name + "' in this variant, add the line " + shared.name + ": " +
                      shared.name + " to the variant's network_names of '" + who + "' (a line whose two names are the "
                      "same takes the common line away), or remove the variant's line",
                  who, own.name);
        }
        else if (same != renames.end() && (common == nullptr || of_variant(entry)))
        {
            const NetworkName& first = (*same)->line <= entry.line ? **same : entry;
            const NetworkName& second = (*same)->line <= entry.line ? entry : **same;
            error("network-map-collision", second.line,
                  prefix + "network_names gives the executable's network '" + entry.from + "' two names, '" +
                      first.name + "' (line " + std::to_string(first.line) + ") and '" + second.name + "' (line " +
                      std::to_string(second.line) + "), but a network of an ECU is on one bus: keep one of the two lines",
                  who, second.name);
        }
        renames.push_back(&entry);
    }
    if (renames.empty() || participant.describe)
    {
        return;
    }
    const auto has_option = [](const std::vector<std::string>& words) {
        return std::any_of(words.begin() + (words.empty() ? 0 : 1), words.end(), [](const std::string& word) {
            return launcher_argument(word) == ecu_executable::kMapNetworkArgument;
        });
    };
    const bool commonRenames = common != nullptr && !renamed_networks(*common).empty();
    if (has_option(command) && !(commonRenames && has_option(common->command)))
    {
        error("launcher-argument", command_line,
              prefix + "the command has --map-network, and the participant has network_names, for which "
                       "vehicle_sil_launch gives the executable --map-network itself (" +
                  join_words(map_network_arguments(participant)) + "): remove --map-network from the command and "
                  "write every mapping in network_names (" + kNetworkNamesForm + ")",
              who);
    }
}

void Reader::read_command(const detail::YamlNode& node, const std::string& prefix, const std::string& who,
                          ParticipantConfig& participant)
{
    if (has_contract_error_at(node))
    {
        participant.command.clear();
        return;
    }
    if (node.is_string() && !node.string_value.empty())
    {
        participant.command.push_back(node.string_value);
    }
    else if (node.is_sequence())
    {
        for (std::size_t index = 0; index < node.sequence_items.size(); ++index)
        {
            const detail::YamlNode& item = *node.sequence_items[index];
            if (has_contract_error_at(item))
            {
                participant.command.clear();
                return;
            }
            if (item.is_string())
            {
                participant.command.push_back(item.string_value);
                continue;
            }
            // "- {name}" or "[..., {name}]" without quotes is a YAML mapping.
            std::string hint;
            if (item.is_mapping() && item.mapping_entries.size() == 1)
            {
                const std::string word = "{" + item.mapping_entries.front().key + "}";
                hint = ": write \"" + word + "\" in quotes (without them, YAML reads {...} as a mapping)";
            }
            error_at("value", item,
                     prefix + "command[" + std::to_string(index) + "] must be a text, not " + shown_value(item) + hint,
                     who);
            participant.command.clear();
            return;
        }
    }
    if (participant.command.empty() || participant.command.front().empty())
    {
        participant.command.clear();
        error_at("value", node,
                 prefix + "command must be the executable and its arguments, e.g. command: [engine/engine_ecu], not " +
                     shown_value(node),
                 who);
    }
}

bool Reader::check_arguments(const std::string& prefix, const std::string& who, ParticipantConfig& participant)
{
    if (participant.command.empty())
    {
        return true;
    }
    const std::size_t line = participant.command_line;
    const std::size_t before = findings_.size();
    bool hasRegistry = false;
    for (const auto& word : braced_words(participant.command.front()))
    {
        const std::string inner = word.substr(1, word.size() - 2);
        error("value", line,
              prefix + "the executable's path has " + word + ", but a path has no placeholders: write {{" + inner +
                  "}} for a literal " + word + ", or write the path",
              who);
    }
    for (std::size_t i = 1; i < participant.command.size(); ++i)
    {
        const std::string& argument = participant.command[i];
        if (participant.describe)
        {
            const auto reserved = launcher_argument(argument);
            if (reserved == ecu_executable::kJ1939NodeArgument)
            {
                // The other launcher argument that the file asks for: say where it is written.
                error("launcher-argument", line,
                      prefix + "the command has '" + argument + "', but vehicle_sil_launch gives an ecu_main "
                               "executable --j1939-node itself, from the participant's j1939_nodes: remove it from "
                               "the command and write " + written_j1939_nodes(participant.command, i) +
                          " for this participant",
                      who);
            }
            else if (reserved == ecu_executable::kMapNetworkArgument)
            {
                // The one launcher argument that the file asks for: say where it is written.
                error("launcher-argument", line,
                      prefix + "the command has '" + argument + "', but vehicle_sil_launch gives an ecu_main "
                               "executable --map-network itself, from the participant's network_names: remove it "
                               "from the command and write " + written_network_names(participant.command, i) +
                          " for this participant",
                      who);
            }
            else if (!reserved.empty())
            {
                error("launcher-argument", line,
                      prefix + "the command has '" + argument + "', but vehicle_sil_launch gives an ecu_main executable " +
                          std::string(reserved) +
                          " itself: remove it (or set describe: false for an executable not made with ecu_main)",
                      who);
            }
        }
        for (const auto& word : braced_words(argument))
        {
            if (participant.describe && is_placeholder(word))
            {
                error("launcher-argument", line,
                      prefix + "the command has " + word +
                          ", but only a command with describe: false has placeholders (vehicle_sil_launch gives an "
                          "ecu_main executable --name and --registry-uri itself): remove it, or set describe: false",
                      who);
            }
            else if (participant.describe)
            {
                const std::string inner = word.substr(1, word.size() - 2);
                error("unknown-placeholder", line,
                      prefix + "the command has " + word + ", but an ecu_main command has no placeholders: write {{" +
                          inner + "}} to pass " + word + " as it is",
                      who);
            }
            else if (!is_placeholder(word))
            {
                // Compared without the braces.
                std::vector<std::string> known;
                for (const std::string_view placeholder : kPlaceholders)
                {
                    known.emplace_back(placeholder.substr(1, placeholder.size() - 2));
                }
                const std::string inner = word.substr(1, word.size() - 2);
                const std::string guess = detail::closest(inner, known);
                error("unknown-placeholder", line,
                      prefix + "unknown placeholder " + word + " in the command" +
                          (guess.empty() ? "" : ": did you mean {" + guess + "}?") +
                          " (the placeholders: {registry_uri}, {name}; write {{" + inner + "}} to pass " + word +
                          " as it is)",
                      who);
            }
            hasRegistry = hasRegistry || word == "{registry_uri}";
        }
    }
    if (!participant.describe && !hasRegistry)
    {
        note("no-registry-uri", line,
             prefix + "the command has no {registry_uri}, so the executable is not told where the simulation's "
                      "registry is: if it needs it, add its option for the registry URI with \"{registry_uri}\" "
                      "as the value",
             who);
    }
    return std::none_of(findings_.begin() + static_cast<std::ptrdiff_t>(before), findings_.end(),
                        [](const Finding& f) { return f.severity == Severity::Error; });
}

void note_unchecked_network_names(const SimulationConfig& config, std::vector<Finding>& findings)
{
    for (const ParticipantConfig& p : config.participants)
    {
        const std::vector<NetworkName> renames = renamed_networks(p);
        if (p.describe || !p.enabled || p.name.empty() || renames.empty())
        {
            continue;
        }
        std::string given;
        for (const std::string& word : map_network_arguments(p))
        {
            given += (given.empty() ? "" : " ") + word;
        }
        findings.push_back(Finding{
            Severity::Note, "network-map-not-checked",
            "participant '" + p.name + "': network_names of a participant that is not described (describe: false) "
            "cannot be checked: run gives the executable " + given +
                " after its command (the command to start it by hand shows them too), which only an executable made "
                "with ecu_main that lists \"map-network\" in the features of its --describe takes. For any other "
                "executable (a bridge, a tool), remove network_names and give the simulation's network name with the "
                "executable's own argument or settings",
            renames.front().line, p.name, ""});
    }
}

} // namespace reader

std::vector<NetworkName> renamed_networks(const ParticipantConfig& participant)
{
    std::vector<NetworkName> out;
    for (const NetworkName& entry : participant.network_names)
    {
        if (entry.renames())
        {
            out.push_back(entry);
        }
    }
    return out;
}

std::vector<std::string> map_network_arguments(const ParticipantConfig& participant)
{
    std::vector<std::string> out;
    for (const NetworkName& entry : renamed_networks(participant))
    {
        out.emplace_back(ecu_executable::kMapNetworkArgument);
        out.push_back(entry.name + "=" + entry.from);
    }
    return out;
}

} // namespace vehicle_sil::config
