// SPDX-License-Identifier: MIT
//
// Per-participant check rules: enabled/manual/status notes, name and step checks, network_names
// mapping checks, unknown-network and kind-mismatch rules, control link and variable map checks,
// and vehicle-sil version notes. Pure functions.
#include "check_rules_internal.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/core/registry_uri.hpp"

#include <algorithm>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::config::check_rules {

namespace {

using detail::and_list;
using detail::step_text;

/// How to fix unknown-network: entry `i` uses `used` (under the executable's name: a network that
/// the entry renames is in networks), which is not in networks. When another network of the same
/// kind that entry `i` is not on has participants (in networks, or used by another participant
/// without being in networks), the two names may be meant for one bus: name those networks and
/// say what to write in this file (network_names of the participant; the executable stays as it
/// is).
std::string unknown_network_fix(const Rules& rules, std::size_t i, const NetworkDescription& used,
                                const std::map<std::string, const NetworkConfig*>& networks,
                                const std::vector<std::string>& networkNames)
{
    const NetworkKind kind = used.kind();
    const std::string kindText = to_string(kind);
    const std::string who = rules.config.participants[i].name;
    std::set<std::string> seen;
    for (const auto& n : rules.seen[i])
    {
        seen.insert(n.network.name);
    }
    // Nor a network that a line of the entry names already (with a value the executable does not
    // have: network-map-unknown): a second line with that key is not the fix.
    for (const NetworkName& entry : renamed_networks(rules.config.participants[i]))
    {
        seen.insert(entry.name);
    }
    std::vector<std::string> others;
    std::vector<std::string> listed; // those of `others` that are in networks
    for (const auto& network : rules.config.networks)
    {
        if (network.valid && network.kind == kind && !seen.contains(network.name))
        {
            seen.insert(network.name);
            const auto users = users_of(rules, network.name, kind, i, false);
            if (!users.empty())
            {
                others.push_back("'" + network.name + "' (line " + std::to_string(network.line) + ", used by " +
                                 and_list(users) + ")");
                listed.push_back(network.name);
            }
        }
    }
    for (std::size_t j = 0; j < rules.config.participants.size() && j < rules.results.size(); ++j)
    {
        if (j == i || !is_on_any(rules.config.participants[j], rules.results[j]))
        {
            continue;
        }
        for (const auto& n : rules.seen[j])
        {
            const std::string& name = n.network.name;
            if (n.network.kind() == kind && !networks.contains(name) && seen.insert(name).second)
            {
                others.push_back("'" + name + "' (not in networks either, used by " +
                                 and_list(users_of(rules, name, kind, i, false)) + ")");
            }
        }
    }
    if (others.empty())
    {
        const std::string guess = detail::closest(used.name, networkNames);
        return ": add it to networks with kind: " + kindText +
               ", or, if it is a network of this file under another name, add network_names: { <name in networks>: " +
               used.name + " } to this participant" + (guess.empty() ? "" : " (did you mean '" + guess + "'?)");
    }
    const std::string start = ". " +
                              (others.size() == 1 ? "Another network of kind " + kindText + " in this simulation is "
                                                  : "Other networks of kind " + kindText + " in this simulation are ") +
                              and_list(others) + ": if '" + used.name + "' is meant to be " +
                              (others.size() == 1 ? "that bus" : "one of those buses");
    const std::string own = "; if '" + used.name + "' is a bus of its own, add it to networks with kind: " + kindText;
    if (listed.empty())
    {
        // No name to map to yet: one of the names goes to networks first.
        return start + ", choose one name for the bus: add it to networks with kind: " + kindText +
               ", and add network_names: { <that name>: <the executable's name> } to each participant whose executable "
               "names the bus differently (<simulation's name>: <executable's name>; the executables stay as they are)" +
               own;
    }
    return start + ", say so in this file: add network_names: { " +
           (others.size() == 1 ? listed.front() : std::string("<one of them, in networks>")) + ": " + used.name +
           " } to the participant '" + who +
           "' (<simulation's name>: <executable's name>; the executable stays as it is)" + own;
}

/// The finding's code of a mapping that does not fit the executable's variables.
const char* variable_map_code(control::MapProblemKind kind)
{
    switch (kind)
    {
    case control::MapProblemKind::Form: return "value";
    case control::MapProblemKind::Unknown: return "variable-map-unknown";
    case control::MapProblemKind::Type: return "variable-map-type";
    case control::MapProblemKind::BadValue: return "variable-map-value";
    case control::MapProblemKind::Collision: return "variable-map-collision";
    case control::MapProblemKind::Present: return "variable-map-absent";
    }
    return "value";
}

/// The network_names of entry `i` against what its executable described: whether it takes
/// --map-network, whether it has each network the lines name, and whether two of its networks
/// end up under one name. The rules after it read the networks with the lines applied, also
/// when one of these errors is there: their findings are about the simulation the file means.
void check_network_names(const Rules& rules, std::size_t i, const ParticipantConfig& p, const ReportedEcu& reported,
                         std::string_view launcher_version)
{
    const std::vector<NetworkName> renames = renamed_networks(p);
    if (renames.empty())
    {
        return;
    }
    const std::string prefix = participant_prefix(p.name);
    const std::vector<SeenNetwork>& seen = rules.seen[i];
    if (!SeenEcu(p, reported).takes(ecu_executable::kFeatureMapNetwork))
    {
        std::vector<std::string> own;
        for (const NetworkName& entry : renames)
        {
            own.push_back("'" + entry.from + "' instead of '" + entry.name + "'");
        }
        rules.add(Severity::Error, "network-map-unsupported", renames.front().line,
            prefix + "network_names needs an executable that takes --map-network, and this one does not say that it "
                     "does (no \"map-network\" in the features of its --describe" +
                (reported.vehicle_sil_version.empty() ? std::string{}
                                                      : "; it was built with vehicle-sil " + reported.vehicle_sil_version) +
                "): have its author build it again with vehicle-sil " + std::string(launcher_version) +
                " or later, or remove network_names and use the executable's own " +
                (own.size() == 1 ? "name" : "names") + " in networks (" + and_list(own) +
                "), with network_names for the other participants on " + (own.size() == 1 ? "it" : "them"),
            p.name, "");
    }
    // What the executable has, under its own names, once each.
    std::vector<std::string> names;
    std::vector<std::string> shown;
    for (const SeenNetwork& n : seen)
    {
        if (std::find(names.begin(), names.end(), n.executable_name) == names.end())
        {
            names.push_back(n.executable_name);
        }
        const std::string text = "'" + n.executable_name + "' (" + to_string(n.network.use) + ")";
        if (std::find(shown.begin(), shown.end(), text) == shown.end())
        {
            shown.push_back(text);
        }
    }
    for (const NetworkName& entry : renames)
    {
        if (std::find(names.begin(), names.end(), entry.from) == names.end())
        {
            const std::string guess = detail::closest(entry.from, names);
            rules.add(Severity::Error, "network-map-unknown", entry.line,
                prefix + "network_names says that '" + entry.name + "' is the executable's network '" + entry.from +
                    "', but the executable has no network of that name (" +
                    (shown.empty() ? std::string("it has no networks") : "its networks: " + detail::join(shown)) +
                    "): correct the value" + (guess.empty() ? "" : " (did you mean '" + guess + "'?)") +
                    ", or remove the line",
                p.name, entry.name);
            continue;
        }
        // The executable's own network of the simulation's name, which no line gives another name.
        const bool taken = std::any_of(seen.begin(), seen.end(), [&entry](const SeenNetwork& n) {
            return !n.renamed() && n.network.name == entry.name;
        });
        if (taken)
        {
            rules.add(Severity::Error, "network-map-collision", entry.line,
                prefix + "with network_names, the executable's '" + entry.from + "' becomes '" + entry.name +
                    "', and the executable also has a network it calls '" + entry.name +
                    "' itself, so two of its networks would be one bus: give the executable's own '" + entry.name +
                    "' another name of networks too (network_names: { <another name in networks>: " + entry.name +
                    " }), or remove this line",
                p.name, entry.name);
        }
    }
}

} // namespace

void check_participant(const Rules& rules, std::size_t i, const ParticipantConfig& p, const ParticipantResult& result,
                       const std::map<std::string, const NetworkConfig*>& networks,
                       const std::vector<std::string>& networkNames, std::string_view launcher_version)
{
    const std::string prefix = participant_prefix(p.name);
    if (!p.enabled)
    {
        rules.add(Severity::Note, "participant-disabled", p.line,
            (p.name.empty() ? "participants[" + std::to_string(i) + "]: " : prefix) +
                "disabled (enabled: false, or --disable): it is neither checked nor started, and the other "
                "findings are about the simulation without it",
            p.name, "");
        return;
    }
    if (p.manual && !p.name.empty())
    {
        rules.add(Severity::Note, "participant-manual", p.line,
            prefix + "you start it yourself (manual: true, or --manual): run does not start it" +
                (p.command.empty() ? std::string{} : std::string(", but prints the command to start it with")) +
                (p.required ? std::string(", and waits for it to join without a time limit (with --timeout-ms, at most that long)")
                            : std::string(", and does not wait for it (required: false)")) +
                (registry_on_network(rules.config)
                     ? "; start it with " + std::string(kListenOnNetworkVariable) +
                           "=1 in its environment, so that the other computers reach it (registry_uri is not a "
                           "loopback address)"
                     : std::string{}),
            p.name, "");
    }
    if (result.status == ParticipantStatus::NotChecked)
    {
        rules.add(Severity::Note, "not-checked", p.line,
            prefix + "not checked (describe: false): vehicle_sil_launch cannot compare its name, step and networks "
                     "with this file",
            p.name, "");
        return;
    }
    if (result.status == ParticipantStatus::NotDescribed)
    {
        rules.add(Severity::Note, "not-described", p.line,
            prefix + "not described: the saved descriptions (--descriptions) have no usable --describe output for "
                     "it (one is used only for the same command and executable), so vehicle_sil_launch cannot compare "
                     "its name, step and networks with this file: check without --descriptions to describe it",
            p.name, "");
        return;
    }
    if (result.status != ParticipantStatus::Described || !result.ecu)
    {
        return;
    }
    const SeenEcu ecu(p, *result.ecu);
    if (ecu.name() != p.name)
    {
        rules.add(Severity::Error, "name-mismatch", p.line,
            prefix + "the executable reports the name '" + ecu.name() + "' although it was given --name " + p.name +
                ": its main() must pass all of its arguments to ecu_main",
            p.name, "");
    }
    if (p.step_ms)
    {
        const SimDuration wanted = std::chrono::milliseconds(*p.step_ms);
        if (!ecu.step())
        {
            rules.add(Severity::Error, "step-mismatch", p.step_line,
                prefix + "step_ms is " + std::to_string(*p.step_ms) +
                    ", but the executable reports no step (it runs in real time): remove step_ms",
                p.name, "");
        }
        else if (*ecu.step() != wanted)
        {
            const auto ns = ecu.step()->count();
            rules.add(Severity::Error, "step-mismatch", p.step_line,
                prefix + "step_ms is " + std::to_string(*p.step_ms) + ", but the executable's step is " +
                    step_text(*ecu.step()) +
                    (ns % 1'000'000 == 0 ? ": write step_ms: " + std::to_string(ns / 1'000'000) + ", or remove step_ms"
                                         : ": remove step_ms (it takes whole milliseconds)"),
                p.name, "");
        }
    }
    check_network_names(rules, i, p, *result.ecu, launcher_version);
    check_j1939_node_entries(rules, i, p, *result.ecu, networks, launcher_version);
    const std::vector<NetworkName> unknown = unknown_lines(p, rules.seen[i]);
    std::set<std::string> reported;
    for (const SeenNetwork& seen : rules.seen[i])
    {
        const NetworkDescription& network = seen.network;
        if (!reported.insert(network.name + "\n" + to_string(network.kind())).second)
        {
            continue;
        }
        const auto it = networks.find(network.name);
        if (it == networks.end() && waits_for_a_line(unknown, rules.seen[i], network, networks))
        {
            // One cause, one finding: network-map-unknown of the line says it.
        }
        else if (it == networks.end())
        {
            rules.add(Severity::Error, "unknown-network", p.line,
                prefix + "the executable uses the network '" + network.name + "' (" + to_string(network.use) +
                    "), which is not in networks" + unknown_network_fix(rules, i, network, networks, networkNames),
                p.name, network.name);
        }
        else if (it->second->valid && it->second->kind != network.kind())
        {
            rules.add(Severity::Error, "kind-mismatch", p.line,
                prefix + "the executable uses the network " + both_names(seen) + " as " + to_string(network.kind()) +
                    " (" + to_string(network.use) + "), but networks says kind: " + to_string(it->second->kind) +
                    " (line " + std::to_string(it->second->line) + "): correct the kind, " +
                    (seen.renamed() ? "the line of network_names (line " + std::to_string(seen.line) + "), " : "") +
                    "or the network in the ECU",
                p.name, network.name);
        }
    }
    // The variables: whether vehicle_sil_launch run can read and write them (run_outcome.hpp, ControlLink).
    if (ecu.has_variables())
    {
        const auto& offer = ecu.control();
        if (!offer)
        {
            rules.add(Severity::Note, "control-link-not-offered", p.line,
                prefix + "it describes variables, but does not offer them to the simulation (--no-control, or an "
                         "executable of a vehicle-sil that does not yet): vehicle_sil_launch run cannot read or write "
                         "them",
                p.name, "");
        }
        else if (offer->transport != "silkit")
        {
            rules.add(Severity::Warning, "control-link-version", p.line,
                prefix + "it offers its variables over the transport " + offer->transport +
                    ", and this vehicle_sil_launch reads and writes variables over silkit only, so vehicle_sil_launch run "
                    "cannot read or write them: make the executable offer them over silkit (as ecu_main does), or use a "
                    "vehicle_sil_launch that knows the transport " + offer->transport,
                p.name, "");
        }
        else if (offer->wire_version != static_cast<int>(control::wire::kVersion))
        {
            rules.add(Severity::Warning, "control-link-version", p.line,
                prefix + "it offers its variables as silkit messages of version " + std::to_string(offer->wire_version) +
                    ", and this vehicle_sil_launch speaks version " + std::to_string(control::wire::kVersion) +
                    ", so vehicle_sil_launch run cannot read or write them: " + detail::control_version_fix(offer->wire_version),
                p.name, "");
        }
        else if (offer->wire_revision < static_cast<int>(control::wire::kRevision))
        {
            // Both sides skip what the other's revision added, so the variables work; only what
            // the newer revisions added is missing (revision 1: the availability).
            rules.add(Severity::Note, "control-link-revision", p.line,
                prefix + "it offers its variables as silkit messages of revision " + std::to_string(offer->wire_revision) +
                    ", older than revision " + std::to_string(control::wire::kRevision) +
                    " of this vehicle_sil_launch: its variables are read and written as usual, but none of them can "
                    "report its availability, so every one of them looks Active: if it should report one, build "
                    "the executable with this vehicle-sil and declare those variables with "
                    "VariableOptions::availability",
                p.name, "");
        }
        // Independent of the link checks above: even an older wire_revision can report a coarse
        // sample_period, and a note here never fails --strict.
        if (offer && offer->sample_period && *offer->sample_period > SimDuration::zero() &&
            ecu.step() && *ecu.step() > SimDuration::zero() && *ecu.step() < *offer->sample_period)
        {
            rules.add(Severity::Note, "coarse-sample-period", p.line,
                prefix + "its step is " + step_text(*ecu.step()) +
                    ", but its control agent samples its variables every " + step_text(*offer->sample_period) +
                    " (AgentOptions::sample_period; 10 ms by default): changes between samples are not sent to live "
                    "clients or scenarios with samples: as_sent (scenarios with the default samples: every_step pass "
                    "--sample-every-step automatically): set AgentOptions::sample_period to " +
                    step_text(*ecu.step()) + " (or 0 for every step) via Ecu::set_agent_options() before declaring "
                    "variables",
                p.name, "");
        }
    }
    // The variable map: every mapping must fit what the executable describes (the run applies the
    // same rules to what its agent announces).
    if (!p.variables.empty())
    {
        const control::MappedSchema seen = ecu.variables();
        for (const control::MapProblem& problem : seen.problems())
        {
            std::string more;
            if (problem.kind == control::MapProblemKind::Unknown)
            {
                std::vector<std::string> names;
                for (const auto& v : ecu.own_variables())
                {
                    names.push_back(v.name);
                }
                const std::string guess = detail::closest(p.variables[problem.entry].from, names);
                more = ": " +
                       (guess.empty() ? (names.empty() ? std::string("it describes none.") : "its variables are " + detail::join(names) + ".")
                                      : "did you mean '" + guess + "'?") +
                       " Correct the name, or write { absent: true } if this executable does not have the variable";
            }
            rules.add(Severity::Error, variable_map_code(problem.kind), p.variable_lines[problem.entry],
                prefix + "variables: " + problem.message + more, p.name, "");
        }
    }
    if (!result.ecu->vehicle_sil_version.empty() && result.ecu->vehicle_sil_version != launcher_version)
    {
        rules.add(Severity::Note, "version-mismatch", p.line,
            prefix + "the executable was built with vehicle-sil " + result.ecu->vehicle_sil_version +
                ", vehicle_sil_launch with " + std::string(launcher_version) +
                ": if they do not work together, build them from the same version",
            p.name, "");
    }
}

} // namespace vehicle_sil::config::check_rules
