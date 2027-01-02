// SPDX-License-Identifier: MIT
//
// Shared internal state and module entry points for the check rules:
// - check_rules.cpp: interpret_describe(), shared helpers, and check_participants() orchestration
// - check_rules_participant.cpp: per-participant checks (name, step, network_names, variables, version)
// - check_rules_j1939.cpp: j1939_nodes override verification and CAN/J1939 conflict rules
// - check_rules_network.cpp: per-network orchestration, LIN, Ethernet, and bridge/connect-loop rules
// Internal.
#pragma once

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"

#include <cstddef>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::config::check_rules {

/// One J1939 node on a network: who has it, for messages, and where its values come from.
struct NodeOnNetwork
{
    /// "Engine", or "Engine (node 2)" if Engine has more than one there; with " (set by
    /// j1939_nodes, line 14)" after it if an entry of j1939_nodes gave it its values.
    std::string label;
    J1939NodeDescription node; ///< the values after j1939_nodes
    std::size_t participant = 0; ///< the index of its participant in the configuration
    std::size_t index = 0;       ///< its index among its participant's nodes on the network
    j1939::Address coded_address = j1939::kNullAddress; ///< its address in the executable's code
    std::size_t line = 0;        ///< the line of the j1939_nodes entry that gave it its values; 0: none
    std::size_t own_nodes = 1;   ///< how many nodes its participant has on the network
    bool has_entries = false;    ///< its participant has j1939_nodes for the network
    bool takes_entries = false;  ///< its executable says it takes --j1939-node ("j1939-node" in features)
    /// Another node of its participant there has the same address in the code: an entry of
    /// j1939_nodes cannot pick it (j1939-node-indistinct).
    bool shares_coded_address = false;
};

/// What the rules of check_participants() share.
struct Rules
{
    const SimulationConfig& config;
    const std::vector<ParticipantResult>& results;
    std::vector<Finding>& out;
    /// The rules that need every participant's description: not said while a description is
    /// missing (the error or the note not-described of that participant says why), only noted
    /// while a participant has describe: false (it may be the one). Only the enabled participants
    /// count: a disabled one is not in the simulation, whatever its status.
    bool incomplete = false;
    bool unchecked = false;
    std::string not_counted{};
    /// The enabled participants (indexes) with role: bridge. One that described itself carries the
    /// networks it uses; one with describe: false may carry any of them. A role: bridge whose
    /// description failed or was not saved (NotDescribed) is left out (its error or note says
    /// why): it has describe: true.
    std::vector<std::size_t> bridges{};
    /// The networks of each participant that counts (is_on_any()) as the simulation sees them
    /// (seen_networks()); empty for the others. Every rule reads the networks from here.
    std::vector<std::vector<SeenNetwork>> seen{};
    /// The networks of the file (simulation's names) that a line of network_names of a participant
    /// that counts gives to a network its executable does not have (network-map-unknown). That
    /// participant is meant to be on them and is not seen there, so who is on them is not known:
    /// the rules that count the participants of a network do not speak of these.
    std::set<std::string> held{};
    /// The participants (indexes) and networks (simulation's names) where an entry of j1939_nodes
    /// takes no node: the participant's nodes there are not in the rules of the addresses and NAMEs
    /// (the entry's own error comes first, and the values the file means are not known).
    std::set<std::pair<std::size_t, std::string>> j1939_held{};
    /// The version of vehicle_sil_launch, for the messages that say which version to build with.
    std::string launcher_version{};
    /// The networks that --connect connects to a real bus: their bridge (bridge_participant()) is
    /// on them, though it is not a participant of the file.
    std::set<std::string> outside{};
    /// Originating CLI option label per connected network ("--connect", "--connect-virtual",
    /// or "--connect / --connect-virtual"). Networks absent from the map default to "--connect".
    std::map<std::string, std::string> outside_options{};
    /// Optional parallel per-finding structured key (same length as `out`), populated only when the
    /// caller requests --strict pre-existing warning subtraction; nullptr on all normal paths.
    std::vector<std::string>* finding_keys = nullptr;

    [[nodiscard]] std::string outside_option(const std::string& network) const
    {
        const auto it = outside_options.find(network);
        return it != outside_options.end() && !it->second.empty() ? it->second : std::string("--connect");
    }

    void add(Severity severity, const char* code, std::size_t line, std::string message, const std::string& participant,
             const std::string& network, std::string key = {}) const
    {
        if (finding_keys != nullptr)
        {
            finding_keys->push_back(key.empty() ? message : std::move(key));
        }
        out.push_back(Finding{severity, code, std::move(message), line, participant, network});
    }

    void add(Finding finding, std::string key = {}) const
    {
        if (finding_keys != nullptr)
        {
            finding_keys->push_back(key.empty() ? finding.message : std::move(key));
        }
        out.push_back(std::move(finding));
    }
};

// --- shared helpers (check_rules.cpp) ---

[[nodiscard]] std::string participant_prefix(const std::string& name);

/// true if the participant is enabled and described itself (its networks count).
[[nodiscard]] bool is_on_any(const ParticipantConfig& participant, const ParticipantResult& result);

/// The enabled participants that described themselves and use the network `name` as `kind`, in
/// the order of the file, without entry `except`; only those without role: test if `ecus_only`.
[[nodiscard]] std::vector<std::string> users_of(const Rules& rules, const std::string& name, NetworkKind kind,
                                                std::size_t except, bool ecus_only);

/// The lines of the entry's network_names whose value is no network of its executable (`seen`: its
/// networks), in the file's order: network-map-unknown.
[[nodiscard]] std::vector<NetworkName> unknown_lines(const ParticipantConfig& p, const std::vector<SeenNetwork>& seen);

/// true if a line of network_names with a wrong value (unknown_lines()) is why the executable's
/// network `network` is not under a name of the file: the value is a typing error of its name; or
/// the value is like none of the executable's names, and the network is of the kind of the line's
/// key (it may be the one that is meant). unknown-network is then not said of it: the line's own
/// error says what to correct, and "add network_names: { <key>: ... }" would write the key twice.
[[nodiscard]] bool waits_for_a_line(const std::vector<NetworkName>& unknown, const std::vector<SeenNetwork>& seen,
                                    const NetworkDescription& network,
                                    const std::map<std::string, const NetworkConfig*>& networks);

/// "'VehicleCAN'", and with the executable's name for a network that the entry renames:
/// "'VehicleCAN' ('J1939_CAN' in the executable)".
[[nodiscard]] std::string both_names(const SeenNetwork& seen);

// --- participant rules (check_rules_participant.cpp) ---

/// The participant `p` (entry `i`) against its entry: name, step, networks, variables, version.
void check_participant(const Rules& rules, std::size_t i, const ParticipantConfig& p, const ParticipantResult& result,
                       const std::map<std::string, const NetworkConfig*>& networks,
                       const std::vector<std::string>& networkNames, std::string_view launcher_version);

// --- J1939 and CAN network rules (check_rules_j1939.cpp) ---

/// The j1939_nodes of entry `i` against what its executable described: whether it takes
/// --j1939-node, and whether each entry that changes something takes a node (the values are
/// applied in seen_networks(); this reads what it found, it does not match again).
void check_j1939_node_entries(const Rules& rules, std::size_t i, const ParticipantConfig& p,
                              const ReportedEcu& reported, const std::map<std::string, const NetworkConfig*>& networks,
                              std::string_view launcher_version);

/// The rules of a CAN network: the J1939 addresses and NAMEs of its nodes.
void check_can_network(const Rules& rules, const NetworkConfig& network, const std::string& prefix,
                       const std::vector<NodeOnNetwork>& nodes);

// --- network, LIN, Ethernet and bridge/loop rules (check_rules_network.cpp) ---

/// The network `network` (of a valid kind): who is on it, then the rules of its kind.
void check_network(const Rules& rules, const NetworkConfig& network);

/// Mode for scoped participant checking (C-plan).
enum class ParticipantCheckScope
{
    All,         ///< bulk check_participants(): check every participant and every network
    SingleIndex, ///< individual Start: check only `target_index` in participant phase, all networks in network phase
    None,        ///< baseline warning diff under --strict: skip participant phase, run network phase only
};

/// Shared core of check_participants() and individual Start scoped evaluation.
/// When `finding_keys` is non-null, appends one structured comparison key per emitted finding
/// (used lazily by --strict pre-existing warning subtraction without parsing English messages).
[[nodiscard]] std::vector<Finding> check_participants_scoped(const SimulationConfig& config,
                                                             const std::vector<ParticipantResult>& results,
                                                             std::string_view launcher_version,
                                                             std::span<const std::string> outside,
                                                             ParticipantCheckScope scope,
                                                             std::size_t target_index = 0,
                                                             std::vector<std::string>* finding_keys = nullptr,
                                                             std::span<const ConnectRequest> connect = {});

} // namespace vehicle_sil::config::check_rules
