// SPDX-License-Identifier: MIT
//
// Per-network check rules: network membership checks (unused-network, single-participant),
// bridge and --connect loop checks (check_test_on_bridged_network(), check_connect_loops()),
// LIN rules, Ethernet MAC rules, and per-kind dispatch. Pure functions.
#include "check_rules_internal.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"

#include <algorithm>
#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::config::check_rules {

namespace {

using detail::and_list;

struct LinMasterInfo
{
    std::string name;
    std::optional<SimDuration> min_slot;
};

struct LinSlaveInfo
{
    std::string name;
    std::size_t line = 0;
    std::optional<SimDuration> step;
};

/// The rules of a LIN network: one master, and slave step D < master min slot S.
void check_lin_network(const Rules& rules, const NetworkConfig& network, const std::string& prefix,
                       const std::vector<LinMasterInfo>& masters, const std::vector<LinSlaveInfo>& slaves, bool sayAll)
{
    // LIN: one master.
    std::vector<std::string> distinctMasters;
    for (const auto& m : masters)
    {
        if (std::find(distinctMasters.begin(), distinctMasters.end(), m.name) == distinctMasters.end())
        {
            distinctMasters.push_back(m.name);
        }
    }
    if (distinctMasters.size() > 1)
    {
        rules.add(Severity::Error, "lin-masters", network.line,
            prefix + and_list(distinctMasters) + (distinctMasters.size() == 2 ? " are both" : " are all") +
                " LIN masters, but a LIN network has one master: make all but one of them slaves",
            "", network.name);
    }
    else if (masters.size() > 1)
    {
        rules.add(Severity::Error, "lin-masters", network.line,
            prefix + masters.front().name + " is a LIN master on it " + std::to_string(masters.size()) +
                " times, but a LIN network has one master: call lin_master() once for this network",
            "", network.name);
    }
    if (masters.empty() && !slaves.empty() && sayAll)
    {
        std::vector<std::string> slaveNames;
        slaveNames.reserve(slaves.size());
        for (const auto& s : slaves)
        {
            slaveNames.push_back(s.name);
        }
        rules.add(rules.unchecked ? Severity::Note : Severity::Error, "lin-no-master", network.line,
            prefix + and_list(slaveNames) + (slaveNames.size() == 1 ? " is a LIN slave" : " are LIN slaves") +
                ", but no participant is the master" + rules.not_counted + ": add the participant that is the master",
            "", network.name);
    }
    // SIL Kit LIN determinism invariant: slave step D must be strictly less than master min slot S.
    if (masters.size() == 1 && masters.front().min_slot)
    {
        const SimDuration minSlot = *masters.front().min_slot;
        const std::string& masterName = masters.front().name;
        for (const LinSlaveInfo& slave : slaves)
        {
            if (slave.step && *slave.step >= minSlot)
            {
                rules.add(Severity::Warning, "lin-slave-step-not-less-than-slot", slave.line,
                    participant_prefix(slave.name) + "LIN slave step (" + detail::step_text(*slave.step) +
                        ") on network '" + network.name + "' is not strictly less than LIN master '" + masterName +
                        "' minimum slot length (" + detail::step_text(minSlot) +
                        "): SIL Kit LIN determinism requires slave step D < slot length S, otherwise slave responses "
                        "may arrive after the slot ends; lower the slave's step or widen the master's shortest LIN "
                        "schedule slot",
                    slave.name, network.name);
            }
        }
    }
}

/// The rules of an Ethernet network: each participant has its own address. `macs` are the
/// participants on it with the address each reported (empty: none).
void check_ethernet_network(const Rules& rules, const NetworkConfig& network, const std::string& prefix,
                            const std::vector<std::pair<std::string, std::optional<eth::MacAddress>>>& macs)
{
    std::map<eth::MacAddress, std::vector<std::string>> byAddress;
    std::vector<std::string> unknown;
    for (const auto& [who, mac] : macs)
    {
        if (!mac)
        {
            unknown.push_back(who);
        }
        else if (auto& same = byAddress[*mac]; std::find(same.begin(), same.end(), who) == same.end())
        {
            same.push_back(who);
        }
    }
    for (const auto& [mac, same] : byAddress)
    {
        if (same.size() > 1)
        {
            rules.add(Severity::Error, "ethernet-duplicate-mac", network.line,
                prefix + and_list(same) + " have the same MAC address " + mac.to_string() +
                    ", so their frames cannot be told apart: give each its own address (eth::ChannelOptions::mac, "
                    "and the source address of the frames it sends). If they share the address on purpose, leave "
                    "ChannelOptions::mac unset on all but one of them: the check then only notes it "
                    "(ethernet-mac-unknown), and frames they send in the same step arrive in an order that can "
                    "differ between runs",
                "", network.name);
        }
    }
    if (!unknown.empty())
    {
        rules.add(Severity::Note, "ethernet-mac-unknown", network.line,
            prefix + and_list(unknown) + (unknown.size() == 1 ? " reports" : " report") +
                " no MAC address, so the check cannot tell whether two participants use the same one: pass the "
                "address to ethernet() (eth::ChannelOptions::mac), or make sure by hand that the addresses differ",
            "", network.name);
    }
}

/// A participant for testing (role: test, index `talker`) with J1939 nodes on `network`, which a
/// bridge may carry to a real bus (Rules::bridges; `users`: who described itself on the network).
void check_test_on_bridged_network(const Rules& rules, const NetworkConfig& network, std::size_t talker,
                                   const std::vector<std::string>& users)
{
    const auto talked_on = [&] {
        for (const SeenNetwork& seen : rules.seen[talker])
        {
            if (seen.network.name == network.name && seen.network.kind() == network.kind && !seen.network.nodes.empty())
            {
                return both_names(seen);
            }
        }
        return "'" + network.name + "'";
    };
    const std::string consequence =
        ": what it sends there goes out on the real bus too, its address claims among it, and a real ECU with the same "
        "address fights it for the address: let it only listen there (no J1939 nodes), or ";
    if (rules.outside.contains(network.name))
    {
        const std::string option = rules.outside_option(network.name);
        const ParticipantConfig& p = rules.config.participants[talker];
        rules.add(Severity::Warning, "test-participant-talks-on-bridged-network", p.line,
                  participant_prefix(p.name) + "it has role: test and J1939 nodes on network " + talked_on() +
                      ", and " + option + " connects that network to a real bus" + consequence +
                      "do not connect the network in runs with it (leave " + option + " " + network.name + " out)",
                  p.name, network.name);
        return;
    }
    std::vector<std::string> on;    // bridges that described themselves on the network
    std::vector<std::string> maybe; // bridges with describe: false (their networks are not known)
    for (const std::size_t b : rules.bridges)
    {
        const std::string& name = rules.config.participants[b].name;
        if (rules.results[b].status == ParticipantStatus::NotChecked)
        {
            maybe.push_back(name);
        }
        else if (std::find(users.begin(), users.end(), name) != users.end())
        {
            on.push_back(name);
        }
    }
    if (on.empty() && maybe.empty())
    {
        return;
    }
    const ParticipantConfig& p = rules.config.participants[talker];
    const auto bridge_words = [](const std::vector<std::string>& names) {
        return (names.size() == 1 ? "the bridge " : "the bridges ") + and_list(names) + " (role: bridge)";
    };
    std::string where;
    if (!on.empty())
    {
        where = bridge_words(on) + (on.size() == 1 ? " is" : " are") + " on it too";
    }
    else
    {
        where = bridge_words(maybe) + " may carry it (describe: false, so the check cannot see " +
                (maybe.size() == 1 ? "its" : "their") + " networks)";
    }
    const std::string fix = "--disable " + (on.empty() ? maybe : on).front();
    rules.add(Severity::Warning, "test-participant-talks-on-bridged-network", p.line,
        participant_prefix(p.name) + "it has role: test and J1939 nodes on network " + talked_on() + ", and " +
            where + consequence + "leave the bridge out of runs with it (" + fix + ", or enabled: false in a variant)",
        p.name, network.name);
}

/// For single-participant: what to write so that `network`, which only the ECU `ecu` is on, is the
/// bus `other` of networks ("": one of several of them): "add network_names: { J1939_CAN: VehicleCAN } to
/// the participant 'Dashboard'". The value is the executable's name; a line that renames the
/// network already is said to be replaced.
std::string same_bus_lines(const Rules& rules, const NetworkConfig& network, const std::string& ecu, const std::string& other)
{
    std::vector<std::string> lines;
    std::vector<std::string> replaced;
    for (std::size_t i = 0; i < rules.config.participants.size() && i < rules.seen.size(); ++i)
    {
        if (rules.config.participants[i].name != ecu)
        {
            continue;
        }
        for (const SeenNetwork& seen : rules.seen[i])
        {
            const std::string line = (other.empty() ? std::string("<that network>") : other) + ": " + seen.executable_name;
            if (seen.network.name == network.name && seen.network.kind() == network.kind &&
                std::find(lines.begin(), lines.end(), line) == lines.end())
            {
                lines.push_back(line);
                if (seen.renamed())
                {
                    replaced.push_back(seen.network.name + ": " + seen.executable_name);
                }
            }
        }
    }
    return "add network_names: { " + detail::join(lines) + " } to the participant '" + ecu + "'" +
           (replaced.empty() ? std::string{} : " (in place of " + detail::join(replaced) + ")");
}

/// A network that --connect connects to a real bus (Rules::outside), and an enabled role: bridge
/// participant that carries it (`users`: who described itself on it), or may (describe: false).
void check_connect_loops(const Rules& rules, const NetworkConfig& network, const std::vector<std::string>& users)
{
    const std::string fix = ": leave one of the two bridges out (--disable ";
    const std::string option = rules.outside_option(network.name);
    for (std::size_t i = 0; i < rules.config.participants.size() && i < rules.results.size(); ++i)
    {
        const ParticipantConfig& p = rules.config.participants[i];
        if (!p.enabled || p.role != ParticipantRole::Bridge)
        {
            continue;
        }
        const std::string leave = fix + p.name + ", or leave " + option + " " + network.name + " out)";
        if (rules.results[i].status == ParticipantStatus::NotChecked)
        {
            rules.add(Severity::Warning, "connect-maybe-loop", p.line,
                      participant_prefix(p.name) + "it has role: bridge and describe: false, so the check cannot see "
                      "whether it carries network '" + network.name + "', which " + option +
                          " connects to a real bus: if it does, frames go round between the two bridges" + leave,
                      p.name, network.name);
        }
        else if (std::find(users.begin(), users.end(), p.name) != users.end())
        {
            rules.add(Severity::Error, "connect-loop", p.line,
                      participant_prefix(p.name) + "it has role: bridge and carries network '" + network.name +
                          "' to a real bus, and " + option +
                          " connects the network too: frames would go round between the two bridges" + leave,
                      p.name, network.name);
        }
    }
}

} // namespace

void check_network(const Rules& rules, const NetworkConfig& network)
{
    const std::string prefix = "network '" + network.name + "': ";
    std::vector<std::string> users;
    std::vector<std::string> tests;         // the users with role: test (not counted as ECUs)
    std::vector<std::size_t> talkingTests;  // role: test participants with J1939 nodes here
    std::vector<NodeOnNetwork> nodes;
    std::vector<LinMasterInfo> masters;
    std::vector<LinSlaveInfo> slaves;
    std::vector<std::pair<std::string, std::optional<eth::MacAddress>>> macs;
    for (std::size_t i = 0; i < rules.config.participants.size() && i < rules.results.size(); ++i)
    {
        if (!is_on_any(rules.config.participants[i], rules.results[i]))
        {
            continue;
        }
        const ParticipantConfig& p = rules.config.participants[i];
        const std::string& who = p.name;
        const bool test = p.role == ParticipantRole::Test;
        std::vector<std::pair<const SeenNetwork*, std::size_t>> own;
        for (const SeenNetwork& seen : rules.seen[i])
        {
            const NetworkDescription& used = seen.network;
            if (used.name != network.name || used.kind() != network.kind)
            {
                continue;
            }
            if (std::find(users.begin(), users.end(), who) == users.end())
            {
                users.push_back(who);
                if (test)
                {
                    tests.push_back(who);
                }
            }
            for (std::size_t k = 0; k < used.nodes.size(); ++k)
            {
                own.emplace_back(&seen, k);
            }
            if (used.use == NetworkUse::LinMaster)
            {
                masters.push_back(LinMasterInfo{who, used.min_slot});
            }
            else if (used.use == NetworkUse::LinSlave &&
                     std::none_of(slaves.begin(), slaves.end(), [&](const LinSlaveInfo& s) { return s.name == who; }))
            {
                slaves.push_back(LinSlaveInfo{who, p.step_ms ? p.step_line : p.line,
                                              SeenEcu(p, *rules.results[i].ecu).step()});
            }
            // A bridge (role: bridge) without an address carries the frames of others: it has no
            // address of its own to compare (no ethernet-mac-unknown for it).
            else if (used.use == NetworkUse::Ethernet && (used.mac || p.role != ParticipantRole::Bridge))
            {
                macs.emplace_back(who, used.mac);
            }
        }
        // Not while an entry of j1939_nodes takes no node here: its own error says what to correct.
        if (!rules.j1939_held.contains({i, network.name}))
        {
            const bool takes = SeenEcu(p, *rules.results[i].ecu).takes(ecu_executable::kFeatureJ1939Node);
            const bool entries = std::any_of(p.j1939_nodes.begin(), p.j1939_nodes.end(),
                                             [&network](const J1939NodeEntry& e) { return e.network == network.name; });
            for (std::size_t n = 0; n < own.size(); ++n)
            {
                const auto& [seen, k] = own[n];
                const std::size_t line = seen->node_lines[k];
                const j1939::Address coded = seen->coded_nodes[k].address;
                const bool shared = std::any_of(own.begin(), own.end(), [&](const auto& other) {
                    return (other.first != seen || other.second != k) && other.first->coded_nodes[other.second].address == coded;
                });
                nodes.push_back(NodeOnNetwork{
                    (own.size() == 1 ? who : who + " (node " + std::to_string(n + 1) + ")") +
                        (line != 0 ? " (set by j1939_nodes, line " + std::to_string(line) + ")" : std::string{}),
                    seen->network.nodes[k], i, n, coded, line, own.size(), entries, takes, shared});
            }
        }
        if (test && !own.empty())
        {
            talkingTests.push_back(i);
        }
    }
    const bool connected = rules.outside.contains(network.name);
    if (connected)
    {
        check_connect_loops(rules, network, users);
    }
    // Not while a line of network_names with a wrong value keeps a participant from it.
    const bool sayAll = !rules.incomplete && !rules.held.contains(network.name);
    const Severity weight = rules.unchecked ? Severity::Note : Severity::Warning;
    if (users.empty())
    {
        if (sayAll)
        {
            rules.add(weight, "unused-network", network.line,
                prefix + "no participant uses it" + rules.not_counted +
                    ": remove it, or check the network names in the ECUs",
                "", network.name);
        }
        return;
    }
    // Participants for testing (role: test) are not counted: a spy on the network of one ECU
    // does not make that network right.
    // The bridge of --connect is on a connected network too: what is sent there reaches the real bus.
    const std::size_t ecus = users.size() - tests.size();
    if (ecus <= 1 && sayAll && !connected)
    {
        std::string ecu;
        for (const auto& who : users)
        {
            if (std::find(tests.begin(), tests.end(), who) == tests.end())
            {
                ecu = who;
            }
        }
        // Other networks of the same kind with one ECU each, another one: perhaps one bus that the
        // ECUs name differently.
        std::vector<std::string> alone;
        std::vector<std::string> aloneNames;
        if (ecus == 1)
        {
            for (const auto& other : rules.config.networks)
            {
                if (&other == &network || !other.valid || other.kind != network.kind || rules.outside.contains(other.name))
                {
                    continue;
                }
                const auto them = users_of(rules, other.name, other.kind, rules.config.participants.size(), true);
                if (them.size() == 1 && them.front() != ecu)
                {
                    alone.push_back("'" + other.name + "' (line " + std::to_string(other.line) + ", only " +
                                    them.front() + ")");
                    aloneNames.push_back(other.name);
                }
            }
        }
        const std::string sameBus =
            alone.empty()
                ? std::string{}
                : "; " +
                      (alone.size() == 1 ? "the network " + alone.front() + " of kind " + to_string(network.kind) +
                                               " also has one ECU: if it is meant to be the same bus"
                                         : "the networks " + and_list(alone) + " of kind " + to_string(network.kind) +
                                               " also have one ECU each: if one of them is meant to be the same bus") +
                      ", keep one of the two names: remove '" + network.name + "' from networks and " +
                      same_bus_lines(rules, network, ecu, aloneNames.size() == 1 ? aloneNames.front() : std::string{});
        const std::string who =
            tests.empty() ? "only " + ecu + " is on it"
            : ecus == 1   ? "only " + ecu + " is on it besides the participants for testing (role: test: " +
                              and_list(tests) + ")"
                          : "only participants for testing (role: test: " + and_list(tests) + ") are on it";
        const std::string lead =
            tests.empty() ? who + ", so what it sends there reaches no one"
            : ecus == 1   ? who + ", so what it sends there reaches no other ECU"
                          : who + ", so there is no ECU for them there";
        if (network.external)
        {
            // The network is written for a run that connects it: there the outside is the other side.
            rules.add(Severity::Note, "single-participant", network.line,
                prefix + who + rules.not_counted +
                    "; it has external (the settings for connecting it outside), so what it sends there reaches an "
                    "outside party in a run that connects it, and no one in this run: connect the network outside to "
                    "use it, or ignore this in a run that does not",
                "", network.name);
        }
        else
        {
            rules.add(weight, "single-participant", network.line,
                prefix + lead + rules.not_counted +
                    (tests.empty() ? ": add the other participants of this network, or remove it"
                     : ecus == 1   ? ": add the other ECUs of this network, or remove it"
                                   : ": add the ECUs of this network, or remove it") +
                    "; if it talks only to equipment outside, connect it outside to run it (external says what passes)" +
                    sameBus,
                "", network.name);
        }
    }
    for (const std::size_t talker : talkingTests)
    {
        check_test_on_bridged_network(rules, network, talker, users);
    }
    // The rules of the network's kind; a new kind needs its own (or none, but a case here). Only
    // j1939 uses have nodes (read_description() refuses nodes on another use), only LIN uses are
    // masters or slaves and only ethernet uses have a MAC address, so the rules of the other
    // kinds would find nothing here.
    switch (network.kind)
    {
    case NetworkKind::Can:
        check_can_network(rules, network, prefix, nodes);
        break;
    case NetworkKind::Lin:
        check_lin_network(rules, network, prefix, masters, slaves, sayAll);
        break;
    case NetworkKind::Ethernet:
        check_ethernet_network(rules, network, prefix, macs);
        break;
    }
}

} // namespace vehicle_sil::config::check_rules
