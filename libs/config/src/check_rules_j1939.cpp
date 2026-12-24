// SPDX-License-Identifier: MIT
//
// J1939 and CAN network check rules: participant j1939_nodes override verification
// (j1939_nodes_unsupported(), check_j1939_node_entries()) and CAN/J1939 address and NAME conflict
// detection with fix suggestions (check_can_network()). Pure functions.
#include "check_rules_internal.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/json/json_writer.hpp"

#include <algorithm>
#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::config {

namespace check_rules {

namespace {

using detail::and_list;
using detail::hex2;

/// "0x80 (128)".
std::string address_text(j1939::Address address) { return hex2(address) + " (" + std::to_string(address) + ")"; }

/// The values that the fixes of the findings on one network suggest, in the order of the findings:
/// a later fix does not suggest them again, so that every fix of a network can be written at once.
struct SuggestedValues
{
    std::vector<j1939::Address> addresses{};
    std::vector<j1939::Name> names{};
};

/// The addresses of `nodes` in the code, each once, in their order: "0x00", "any (254)".
std::vector<std::string> coded_addresses(const std::vector<J1939NodeDescription>& nodes)
{
    std::vector<std::string> out;
    for (const J1939NodeDescription& node : nodes)
    {
        const std::string text = j1939::coded_address_text(node.address);
        if (std::find(out.begin(), out.end(), text) == out.end())
        {
            out.push_back(text);
        }
    }
    return out;
}

/// The number of `nodes` whose address in the code is `address`.
std::size_t nodes_at(const std::vector<J1939NodeDescription>& nodes, j1939::Address address)
{
    return static_cast<std::size_t>(
        std::count_if(nodes.begin(), nodes.end(), [address](const J1939NodeDescription& n) { return n.address == address; }));
}

/// The settings of the NAME that `entry` gives, as written: "identity_number and ecu_instance".
std::string name_settings(const j1939::NodeOverride& entry)
{
    std::vector<std::string> out;
    if (entry.identity_number)
    {
        out.emplace_back("identity_number");
    }
    if (entry.function_instance)
    {
        out.emplace_back("function_instance");
    }
    if (entry.ecu_instance)
    {
        out.emplace_back("ecu_instance");
    }
    return and_list(out);
}

/// The finding of an entry of j1939_nodes that takes no node of the J1939 network `seen` of
/// entry `i` (`match`: what apply_node_overrides() said).
void j1939_entry_not_applied(const Rules& rules, const ParticipantConfig& p, const SeenNetwork& seen,
                             const J1939NodeMatch& match)
{
    const J1939NodeEntry& entry = p.j1939_nodes[match.entry];
    const std::string& network = seen.network.name;
    const std::string at = participant_prefix(p.name) + "j1939_nodes (line " + std::to_string(match.line) + ") ";
    const std::vector<J1939NodeDescription>& nodes = seen.coded_nodes;
    const auto add = [&](const char* code, std::string message) {
        rules.add(Severity::Error, code, match.line, std::move(message), p.name, network);
    };
    switch (match.result.match)
    {
    case j1939::NodeOverrideMatch::Applied:
    case j1939::NodeOverrideMatch::Skipped:
        return;
    case j1939::NodeOverrideMatch::NoNodes:
        add("j1939-node-unknown",
            at + "changes a node on '" + network + "', but the executable has no node there (nodes that it adds after "
                 "it starts are not described and cannot be changed): remove the entry, or correct network");
        return;
    case j1939::NodeOverrideMatch::NoNodeAtFrom:
    {
        const std::vector<std::string> addresses = coded_addresses(nodes);
        // The addresses that pick one node (from can name them), and those that hold more than one.
        std::vector<j1939::Address> single;
        std::vector<std::string> shared;
        for (const J1939NodeDescription& node : nodes)
        {
            const std::size_t count = nodes_at(nodes, node.address);
            const std::string text = "the " + std::to_string(count) + " nodes at " + j1939::coded_address_text(node.address);
            if (count == 1)
            {
                single.push_back(node.address);
            }
            else if (std::find(shared.begin(), shared.end(), text) == shared.end())
            {
                shared.push_back(text);
            }
        }
        std::string fix = ": write from: " + (single.size() == 1 ? j1939::node_override_address_text(single.front())
                                                                : std::string("with one of them"));
        if (single.empty())
        {
            fix = ". T" + and_list(shared).substr(1) + " cannot be told apart, so this file cannot change them: remove the entry";
        }
        else if (!shared.empty())
        {
            fix += " (" + and_list(shared) + " cannot be told apart, and this file cannot change them)";
        }
        add("j1939-node-unknown",
            at + "changes the node that the executable's code puts at " + j1939::coded_address_text(*entry.node.from) +
                " on '" + network + "', but the executable has no node at that address there (its nodes there: " +
                detail::join(addresses) + "; nodes that it adds after it starts are not described and cannot be "
                "changed). from is the address in the executable's code (the one the table shows without j1939_nodes), "
                "not the new address" + fix);
        return;
    }
    case j1939::NodeOverrideMatch::Ambiguous:
    {
        // The addresses that pick one node, and those that hold more than one.
        std::vector<std::string> single;
        std::vector<std::string> shared;
        std::vector<j1939::Address> seenAddresses;
        j1939::Address example = j1939::kNullAddress;
        for (const J1939NodeDescription& node : nodes)
        {
            if (std::find(seenAddresses.begin(), seenAddresses.end(), node.address) != seenAddresses.end())
            {
                continue;
            }
            seenAddresses.push_back(node.address);
            const std::size_t count = nodes_at(nodes, node.address);
            if (count == 1)
            {
                if (single.empty())
                {
                    example = node.address;
                }
                single.push_back(j1939::coded_address_text(node.address));
            }
            else
            {
                shared.push_back("the " + std::to_string(count) + " nodes at " + j1939::coded_address_text(node.address));
            }
        }
        add("j1939-node-ambiguous",
            at + "has no from, and the executable has " + std::to_string(nodes.size()) + " nodes on '" + network + "'" +
                (single.empty() ? std::string{} : " (" + detail::join(single) + ")") +
                (shared.empty() ? std::string{}
                                : "; " + and_list(shared) + " cannot be told apart, and this file cannot change them") +
                ": say which one with from: <the address in the executable's code>" +
                (single.empty() ? std::string{} : ", for example from: " + j1939::node_override_address_text(example)));
        return;
    }
    case j1939::NodeOverrideMatch::Indistinct:
    {
        const j1939::Address address = entry.node.from ? *entry.node.from : nodes.front().address;
        add("j1939-node-indistinct",
            at + "cannot pick a node: the executable's code puts " + std::to_string(nodes_at(nodes, address)) +
                " nodes at " + j1939::coded_address_text(address) + " on '" + network +
                "', and j1939_nodes tells nodes apart by that address, so this file cannot change them: remove the "
                "entry, and ask the ECU's author to give the nodes addresses of their own in its code, or to take them "
                "as arguments");
        return;
    }
    case j1939::NodeOverrideMatch::CannotApply:
        break;
    }
    const std::string node = j1939::coded_address_text(nodes[match.result.node].address);
    switch (match.result.error.value_or(j1939::NodeOverrideError::FieldOutOfRange))
    {
    case j1939::NodeOverrideError::NameFieldWithoutName:
    {
        const std::string fields = name_settings(entry.node);
        add("j1939-node-no-name",
            at + "sets " + fields + ", but the node at " + node + " on '" + network +
                "' has no NAME (it does not claim its address): remove " + fields +
                "; for this node only address can be changed");
        return;
    }
    case j1939::NodeOverrideError::AnyAddressNotCapable:
        add("j1939-node-any-address",
            at + "sets address: 254 (any free address), but the NAME of the node at " + node + " on '" + network +
                "' is not arbitrary address capable, which this file cannot change: write an address of 0..253");
        return;
    case j1939::NodeOverrideError::AnyAddressWithoutName:
        add("j1939-node-any-address",
            at + "sets address: 254 (any free address), but the node at " + node + " on '" + network +
                "' has no NAME, so it cannot claim a free address: write an address of 0..253");
        return;
    case j1939::NodeOverrideError::FieldOutOfRange:
    case j1939::NodeOverrideError::AddressOutOfRange:
        // Not from a file (its reader refuses such a value).
        add("value", at + "has " + j1939::node_override_range_problem(entry.node));
        return;
    }
}

/// The entry `e` of j1939_nodes names a network on which the executable has no J1939 network.
void j1939_entry_without_network(const Rules& rules, const ParticipantConfig& p, const std::vector<SeenNetwork>& seen,
                                 std::size_t e)
{
    const J1939NodeEntry& entry = p.j1939_nodes[e];
    const std::string at = participant_prefix(p.name) + "j1939_nodes (line " + std::to_string(entry.line) +
                           ") changes a node on '" + entry.network + "', but the executable has no J1939 network";
    std::vector<std::string> names;
    std::vector<std::string> own; // the networks that keep the executable's name
    for (const SeenNetwork& n : seen)
    {
        if (n.network.use != NetworkUse::J1939)
        {
            continue;
        }
        names.push_back("'" + n.network.name + "'" + (n.renamed() ? " (" + n.executable_name + " in its code)" : std::string{}));
        if (!n.renamed())
        {
            own.push_back(n.network.name);
        }
    }
    std::string message;
    if (names.empty())
    {
        message = at + ": remove the entry";
    }
    else
    {
        message = at + " '" + entry.network + "' (its J1939 networks: " + detail::join(names) + "): " +
                  (own.size() == 1 ? "if its '" + own.front() + "' is the simulation's '" + entry.network +
                                         "', add network_names: { " + entry.network + ": " + own.front() +
                                         " }; otherwise correct network"
                                   : std::string("correct network"));
    }
    rules.add(Severity::Error, "j1939-node-unknown", entry.line, std::move(message), p.name, entry.network);
}

/// The note "j1939-node-changed": what the entries of j1939_nodes of entry `i`, all applied, change.
void note_changed_nodes(const Rules& rules, const ParticipantConfig& p, const std::vector<SeenNetwork>& seen)
{
    std::vector<std::string> clauses;
    std::vector<std::string> movedFrom;
    std::vector<std::string> oldNames;
    std::vector<std::string> networks;
    for (const SeenNetwork& n : seen)
    {
        if (n.network.use != NetworkUse::J1939)
        {
            continue;
        }
        bool first = true;
        for (std::size_t k = 0; k < n.network.nodes.size(); ++k)
        {
            const J1939NodeDescription& now = n.network.nodes[k];
            const J1939NodeDescription& coded = n.coded_nodes[k];
            const bool moved = now.address != coded.address;
            // An entry cannot give a node without a NAME one (j1939-node-no-name).
            const bool renamed = now.name && coded.name && *now.name != *coded.name;
            if (n.node_lines[k] == 0 || (!moved && !renamed))
            {
                continue;
            }
            const bool any = coded.address == j1939::kNullAddress;
            const std::string names = renamed ? vehicle_sil::json::hex64(now.name->value()) + " (" +
                                                    vehicle_sil::json::hex64(coded.name->value()) + " in its code)"
                                              : std::string{};
            std::string clause = first ? "on '" + n.network.name + "', " : std::string{};
            if (moved)
            {
                clause += (any ? std::string("the node that takes any free address in its code")
                               : "the node at " + hex2(coded.address) + " in its code") +
                          " is at " + j1939::coded_address_text(now.address) +
                          (renamed ? ", with the NAME " + names : std::string{});
            }
            else
            {
                clause += (any ? std::string("the node that takes any free address") : "the node at " + hex2(coded.address)) +
                          " has the NAME " + names;
            }
            clauses.push_back(std::move(clause));
            if (first)
            {
                networks.push_back(n.network.name);
            }
            first = false;
            if (moved && !any)
            {
                movedFrom.push_back(hex2(coded.address));
            }
            if (renamed)
            {
                oldNames.push_back(vehicle_sil::json::hex64(coded.name->value()));
            }
        }
    }
    if (clauses.empty())
    {
        return; // every value is the code's
    }
    std::vector<std::string> relied;
    if (!movedFrom.empty())
    {
        const std::string was = detail::or_list(movedFrom);
        relied.push_back("an ECU whose code has " + was + " written in it for " + p.name +
                         " (as a destination, or to tell senders apart) still uses " + was + ", and " + p.name +
                         "'s own code may still have " + was + " in a filter or in the data it sends");
    }
    if (!oldNames.empty())
    {
        relied.push_back("an ECU that looks " + p.name + " up by its whole NAME " + detail::or_list(oldNames) +
                         " does not find it");
    }
    std::string message = participant_prefix(p.name) + "j1939_nodes changes its nodes: ";
    for (std::size_t c = 0; c < clauses.size(); ++c)
    {
        message += (c == 0 ? "" : "; ") + clauses[c];
    }
    if (!relied.empty())
    {
        message += ". Only " + p.name + " changes, and the check cannot see who relies on the old values: " +
                   and_list(relied, ", and ") + "; if messages do not reach " + p.name +
                   " or are taken for another ECU's, the author of that code has to change it";
    }
    const auto first = std::find_if(p.j1939_nodes.begin(), p.j1939_nodes.end(),
                                    [](const J1939NodeEntry& e) { return e.node.changes(); });
    rules.add(Severity::Note, "j1939-node-changed", first->line, std::move(message), p.name,
              networks.size() == 1 ? networks.front() : std::string{});
}

/// The entry of j1939_nodes of `n`'s participant on `network` that a fix for `n` changes: the one
/// that gave `n` its values, else one that changes nothing there, with `n`'s address in the code as
/// its from or without from (the fix then adds from if the participant has more nodes there).
struct EntryToChange
{
    std::size_t line = 0; ///< 0: none, the fix is a new entry
    bool add_from = false;
};

EntryToChange entry_to_change(const Rules& rules, const NetworkConfig& network, const NodeOnNetwork& n)
{
    if (n.line != 0)
    {
        return EntryToChange{n.line, false};
    }
    const std::vector<J1939NodeEntry>& entries = rules.config.participants[n.participant].j1939_nodes;
    for (const bool withFrom : {true, false})
    {
        for (const J1939NodeEntry& entry : entries)
        {
            if (entry.network == network.name && (withFrom ? entry.node.from == n.coded_address : !entry.node.from))
            {
                return EntryToChange{entry.line, !withFrom && n.own_nodes > 1};
            }
        }
    }
    return EntryToChange{};
}

/// How to make the nodes `group` of a conflict on `network` differ in this file, after the message
/// of the rule: give one of them (the last one in the file whose executable takes j1939_nodes and
/// that an entry can pick) another address (`address`) and/or identity number (`identity`), with
/// values that no node on the network (`all`, the values after j1939_nodes), no entry of
/// j1939_nodes for the network and no earlier fix there (`suggested`, which this adds to) has.
/// If the node has an entry already (also one that changes nothing), the fix is a change of that
/// entry: a second entry for the node would be j1939-node-duplicate.
std::string conflict_fix(const Rules& rules, const NetworkConfig& network, const std::vector<NodeOnNetwork>& all,
                         const std::vector<const NodeOnNetwork*>& group, bool address, bool identity,
                         SuggestedValues& suggested)
{
    const NodeOnNetwork* example = nullptr;
    bool anyTakes = false;
    for (const NodeOnNetwork* n : group)
    {
        anyTakes = anyTakes || n->takes_entries;
        if (n->takes_entries && !n->shares_coded_address &&
            (example == nullptr || n->participant > example->participant ||
             (n->participant == example->participant && n->index > example->index)))
        {
            example = n;
        }
    }
    if (example == nullptr && anyTakes)
    {
        return "this file cannot change them, as j1939_nodes tells a participant's nodes apart by their addresses in "
               "the code, and the code of each executable here that takes j1939_nodes puts another of its nodes at the "
               "same address: have the author of one of them change it in its code";
    }
    if (example == nullptr)
    {
        return "this file cannot change them, as their executables do not take j1939_nodes (no \"j1939-node\" in the "
               "features of their --describe): build one of them again with vehicle-sil " +
               rules.launcher_version + " or later and set it in j1939_nodes, or have its author change it in its code";
    }
    std::vector<std::string> settings;
    if (address)
    {
        // Also not the address of an entry whose participant is not counted (describe: false, or an
        // entry that takes no node).
        std::vector<j1939::Address> written;
        for (const ParticipantConfig& p : rules.config.participants)
        {
            for (const J1939NodeEntry& entry : p.j1939_nodes)
            {
                if (p.enabled && entry.network == network.name && entry.node.address)
                {
                    written.push_back(*entry.node.address);
                }
            }
        }
        std::string free = "<a free address>";
        for (unsigned a = 0; a < j1939::kNullAddress; ++a)
        {
            const auto taken = [a](const std::vector<j1939::Address>& in) {
                return std::find(in.begin(), in.end(), a) != in.end();
            };
            if (std::none_of(all.begin(), all.end(), [a](const NodeOnNetwork& n) { return n.node.address == a; }) &&
                !taken(written) && !taken(suggested.addresses))
            {
                free = j1939::node_override_address_text(static_cast<j1939::Address>(a));
                suggested.addresses.push_back(static_cast<j1939::Address>(a));
                break;
            }
        }
        settings.push_back("address: " + free);
    }
    if (identity && example->node.name)
    {
        std::string other = "<another number>";
        for (std::uint32_t id = example->node.name->identity_number() + 1; id <= 2097151; ++id)
        {
            j1939::Name name = *example->node.name;
            name.set_identity_number(id);
            if (std::none_of(all.begin(), all.end(), [&name](const NodeOnNetwork& n) { return n.node.name == name; }) &&
                std::find(suggested.names.begin(), suggested.names.end(), name) == suggested.names.end())
            {
                other = std::to_string(id);
                suggested.names.push_back(name);
                break;
            }
        }
        settings.push_back("identity_number: " + other);
    }
    const std::string& who = rules.config.participants[example->participant].name;
    const std::string from = "from: " + j1939::node_override_address_text(example->coded_address);
    const EntryToChange entry = entry_to_change(rules, network, *example);
    if (entry.line != 0)
    {
        if (entry.add_from)
        {
            settings.insert(settings.begin(), from);
        }
        return "to do it in this file, set " + detail::join(settings) + " in the entry of j1939_nodes on line " +
               std::to_string(entry.line) + " (participant '" + who + "'), keeping its other settings";
    }
    if (example->own_nodes > 1 || example->has_entries)
    {
        settings.insert(settings.begin(), from);
    }
    return "to do it in this file, write under participant '" + who + "': j1939_nodes: [{ network: " + network.name +
           ", " + detail::join(settings) + " }]";
}

} // namespace

void check_j1939_node_entries(const Rules& rules, std::size_t i, const ParticipantConfig& p, const ReportedEcu& reported,
                              const std::map<std::string, const NetworkConfig*>& networks, std::string_view launcher_version)
{
    if (j1939_node_arguments(p).empty())
    {
        return;
    }
    const std::optional<Finding> unsupported = j1939_nodes_unsupported(p, reported, launcher_version);
    if (unsupported)
    {
        rules.add(*unsupported);
    }
    const std::vector<SeenNetwork>& seen = rules.seen[i];
    bool allApplied = true;
    for (const SeenNetwork& n : seen)
    {
        for (const J1939NodeMatch& match : n.j1939_matches)
        {
            if (match.result.match != j1939::NodeOverrideMatch::Applied && match.result.match != j1939::NodeOverrideMatch::Skipped)
            {
                allApplied = false;
                j1939_entry_not_applied(rules, p, n, match);
            }
        }
    }
    // A network that a wrong line of network_names keeps away: network-map-unknown says it. The
    // only J1939 network of the executable under its own name, which is not in networks: a missing
    // line of network_names, which unknown-network says (one cause, one finding).
    const std::vector<NetworkName> unknown = unknown_lines(p, seen);
    std::vector<const SeenNetwork*> own;
    for (const SeenNetwork& n : seen)
    {
        if (n.network.use == NetworkUse::J1939 && !n.renamed())
        {
            own.push_back(&n);
        }
    }
    const bool unmapped = own.size() == 1 && !networks.contains(own.front()->network.name) &&
                          !waits_for_a_line(unknown, seen, own.front()->network, networks);
    for (const std::size_t e : unmatched_j1939_entries(p, seen))
    {
        allApplied = false;
        if (!unmapped && std::none_of(unknown.begin(), unknown.end(),
                                      [&](const NetworkName& line) { return line.name == p.j1939_nodes[e].network; }))
        {
            j1939_entry_without_network(rules, p, seen, e);
        }
    }
    if (allApplied && !unsupported)
    {
        note_changed_nodes(rules, p, seen);
    }
}

void check_can_network(const Rules& rules, const NetworkConfig& network, const std::string& prefix,
                       const std::vector<NodeOnNetwork>& nodes)
{
    // J1939: the same address asked for twice (254: any free address), the same NAME twice.
    // What happens is what vehicle_sil::j1939 does: the lowest NAME wins the address claim; a
    // loser whose NAME is arbitrary address capable claims a free address, any other loser
    // has none (Cannot Claim); a node without a NAME does not claim and keeps sending from its
    // address.
    SuggestedValues suggested;
    for (unsigned address = 0; address < j1939::kNullAddress; ++address)
    {
        std::vector<const NodeOnNetwork*> group;
        for (const auto& n : nodes)
        {
            if (n.node.address == address)
            {
                group.push_back(&n);
            }
        }
        if (group.size() < 2)
        {
            continue;
        }
        std::vector<std::string> labels;
        std::vector<std::string> nameless;
        const NodeOnNetwork* winner = nullptr;
        for (const NodeOnNetwork* n : group)
        {
            labels.push_back(n->label);
            if (!n->node.name)
            {
                nameless.push_back(n->label);
            }
            else if (winner == nullptr || *n->node.name < *winner->node.name)
            {
                winner = n;
            }
        }
        std::vector<std::string> stuck;
        std::vector<std::string> movers;
        std::vector<std::string> lowest; // the nodes with the lowest NAME
        for (const NodeOnNetwork* n : group)
        {
            if (winner != nullptr && n->node.name && *n->node.name == *winner->node.name)
            {
                lowest.push_back(n->label);
            }
            if (n != winner && n->node.name)
            {
                (n->node.arbitrary_address_capable() ? movers : stuck).push_back(n->label);
            }
        }
        const std::string asked = prefix + and_list(labels) + (labels.size() == 2 ? " both" : " all") +
                                  " ask for the address " + address_text(static_cast<j1939::Address>(address));
        if (!nameless.empty())
        {
            rules.add(Severity::Error, "address-conflict", network.line,
                asked + ", and " + and_list(nameless) +
                    (nameless.size() == 1 ? " has no NAME, so it does not take part in the address claim and keeps"
                                          : " have no NAME, so they do not take part in the address claim and keep") +
                    " sending from that address: give each node its own address; " +
                    conflict_fix(rules, network, nodes, group, true, false, suggested),
                "", network.name);
        }
        else if (lowest.size() > 1)
        {
            // The same NAME: name-conflict says it, and that neither keeps the address.
        }
        else if (!stuck.empty())
        {
            rules.add(Severity::Error, "address-conflict", network.line,
                asked + "; " + winner->label + " wins the address claim (its NAME is the lowest), and " +
                    and_list(stuck) + (stuck.size() == 1 ? " is" : " are") +
                    " not arbitrary address capable, so it is left without an address (Cannot Claim): give each "
                    "node its own address; " + conflict_fix(rules, network, nodes, group, true, false, suggested),
                "", network.name);
        }
        else
        {
            std::string key;
            if (rules.finding_keys != nullptr)
            {
                key = std::to_string(address);
                for (const NodeOnNetwork* n : group)
                {
                    key.push_back('\0');
                    key.append(n->label);
                }
            }
            rules.add(Severity::Warning, "address-shared", network.line,
                asked + "; " + winner->label + " keeps it (its NAME is the lowest) and " + and_list(movers) +
                    " will claim another address: give each its own address to know where they are; " +
                    conflict_fix(rules, network, nodes, group, true, false, suggested),
                "", network.name, std::move(key));
        }
    }
    std::map<std::uint64_t, std::vector<const NodeOnNetwork*>> byName;
    for (const auto& n : nodes)
    {
        if (n.node.name)
        {
            byName[n.node.name->value()].push_back(&n);
        }
    }
    for (const auto& [value, same] : byName)
    {
        if (same.size() < 2)
        {
            continue;
        }
        std::vector<std::string> labels;
        bool oneAddress = same.front()->node.address != j1939::kNullAddress;
        for (const NodeOnNetwork* n : same)
        {
            labels.push_back(n->label);
            oneAddress = oneAddress && n->node.address == same.front()->node.address;
        }
        // An equal NAME loses the address claim: on one address, none of them keeps it.
        const std::string address =
            oneAddress ? ", and they ask for the same address " + address_text(same.front()->node.address) +
                             ", which none of them keeps (an equal NAME loses the address claim)"
                       : std::string{};
        rules.add(Severity::Error, "name-conflict", network.line,
            prefix + and_list(labels) + " have the same J1939 NAME " + vehicle_sil::json::hex64(value) + address +
                ": each node needs its own NAME; " + conflict_fix(rules, network, nodes, same, oneAddress, true, suggested),
            "", network.name);
    }
}

} // namespace check_rules

std::optional<Finding> j1939_nodes_unsupported(const ParticipantConfig& participant, const ReportedEcu& ecu,
                                               std::string_view launcher_version,
                                               std::span<const J1939NodeSettingFeature> table)
{
    const SeenEcu seen(participant, ecu);
    const auto has = [&seen](std::string_view word) { return seen.takes(word); };
    const std::string prefix = check_rules::participant_prefix(participant.name);
    const std::string build = "have its author build it again with vehicle-sil " + std::string(launcher_version) + " or later";
    const std::vector<J1939NodeFeatureNeed> needs = required_j1939_node_features(participant, table);
    if (needs.empty())
    {
        return std::nullopt;
    }
    if (!has(ecu_executable::kFeatureJ1939Node))
    {
        return Finding{Severity::Error, "j1939-node-unsupported",
                       prefix + "j1939_nodes needs an executable that takes --j1939-node, and this one does not say that "
                                "it does (no \"j1939-node\" in the features of its --describe" +
                           (ecu.vehicle_sil_version.empty() ? std::string{}
                                                            : "; it was built with vehicle-sil " + ecu.vehicle_sil_version) +
                           "): " + build + "; until then its addresses and NAMEs change only in its code",
                       needs.front().line, participant.name, ""};
    }
    for (const J1939NodeFeatureNeed& need : needs)
    {
        if (!has(need.feature))
        {
            return Finding{Severity::Error, "j1939-node-unsupported",
                           prefix + "j1939_nodes (line " + std::to_string(need.line) + ") sets " + need.setting +
                               ", which needs \"" + need.feature + "\" in the features of the executable's --describe, "
                               "and this one does not have it: " + build + ", or leave " + need.setting + " out",
                           need.line, participant.name, ""};
        }
    }
    return std::nullopt;
}

} // namespace vehicle_sil::config
