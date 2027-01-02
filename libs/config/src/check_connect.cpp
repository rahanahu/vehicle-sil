// SPDX-License-Identifier: MIT
//
// check_connections(): the --connect requests against the configuration and the participants'
// descriptions, the bridge tools found and their --describe (check.hpp). The rules that need the
// whole simulation (the bridge as a user of its network, loops with a role: bridge participant)
// are in check_participants() (check_rules.cpp).
#include "vehicle_sil/ecu/describe.hpp"
#include "vehicle_sil/config/check.hpp"


#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"
#include "vehicle_sil/config/detail/xl_selection.hpp"

#include <algorithm>
#include <map>
#include <set>
#include <sstream>
#include <string>
#include <tuple>
#include <utility>
#include <vector>

namespace vehicle_sil::config {

namespace {

using detail::and_list;
using detail::join;

enum class ConnectOptionKind
{
    PhysicalOnly,
    VirtualOnly,
    Both,
};

ConnectOptionKind connect_option_kind(const ConnectRequest& request)
{
    const bool has_virtual = request.virtual_target.has_value() || request.virtual_option;
    if (!has_virtual)
    {
        return ConnectOptionKind::PhysicalOnly;
    }
    const bool has_physical =
        (!request.target.empty() && request.target != kNoTarget) || request.physical_option;
    return has_physical ? ConnectOptionKind::Both : ConnectOptionKind::VirtualOnly;
}

std::string connect_option_name(const ConnectRequest& request)
{
    switch (connect_option_kind(request))
    {
    case ConnectOptionKind::PhysicalOnly:
        return "--connect";
    case ConnectOptionKind::VirtualOnly:
        return "--connect-virtual";
    case ConnectOptionKind::Both:
        return "--connect / --connect-virtual";
    }
    return "--connect";
}

/// `target` for a message: control characters, and any byte above 0x7F if it is not UTF-8, as
/// \xNN; cut after 80 bytes.
std::string shown_target(std::string_view target)
{
    static constexpr char kHex[] = "0123456789ABCDEF";
    const bool utf8 = vehicle_sil::detail::is_utf8(target);
    std::string out;
    for (std::size_t i = 0; i < target.size(); ++i)
    {
        if (i == 80)
        {
            return out + "...";
        }
        const auto byte = static_cast<unsigned char>(target[i]);
        if (byte < 0x20 || byte == 0x7F || (!utf8 && byte >= 0x80))
        {
            out += std::string("\\x") + kHex[byte >> 4] + kHex[byte & 0xF];
        }
        else
        {
            out += target[i];
        }
    }
    return out;
}

/// The line of a tool's standard error that says why (detail::LastLine), or "".
std::string last_line(const std::string& text)
{
    std::istringstream in(text);
    std::string line;
    detail::LastLine last;
    while (std::getline(in, line))
    {
        last.add(line);
    }
    return last.text();
}

/// Where to see the targets of a network of `kind`.
std::string target_hint(NetworkKind kind, Os os)
{
    if (kind == NetworkKind::Can && os == Os::Linux)
    {
        return "give a SocketCAN interface (can0), or a Vector XL channel as xl:virtual:<n> or xl:physical:<n> "
               "(vehicle_sil_launch connections <file> lists those of this computer), or none for SIL Kit only";
    }
    return kind == NetworkKind::Can
               ? "give a channel as virtual:<n> or physical:<n> (vehicle_sil_launch connections <file> lists those of "
                 "this computer), or none for SIL Kit only"
               : "give an adapter that vehicle_sil_launch connections <file> lists, or none for SIL Kit only";
}

/// What the participants on the Ethernet network `network` say about their MAC addresses.
struct MacsOnNetwork
{
    std::vector<eth::MacAddress> macs;  ///< in the file's order
    std::vector<std::string> without;   ///< ECUs described on the network without a MAC address
    std::vector<std::string> unknown;   ///< ECUs with describe: false (their networks are not known)
    bool tests = false;                 ///< a participant with role: test reports a MAC address on the network
    bool incomplete = false;            ///< an enabled participant has no description (its error says why)
};

MacsOnNetwork macs_on(const SimulationConfig& config, const std::vector<ParticipantResult>& results,
                      const std::string& network)
{
    MacsOnNetwork out;
    for (std::size_t i = 0; i < config.participants.size() && i < results.size(); ++i)
    {
        const ParticipantConfig& p = config.participants[i];
        const ParticipantResult& result = results[i];
        // Only the frames of the ECUs go out by default: not those of a participant for testing,
        // nor of a bridge, which carries the frames of others (connect-loop is about it).
        if (!p.enabled || p.role == ParticipantRole::Bridge)
        {
            continue;
        }
        const bool test = p.role == ParticipantRole::Test;
        if (result.status == ParticipantStatus::NotChecked)
        {
            if (!test)
            {
                out.unknown.push_back(p.name);
            }
            continue;
        }
        if (result.status != ParticipantStatus::Described || !result.ecu)
        {
            out.incomplete = true;
            continue;
        }
        if (test)
        {
            for (const SeenNetwork& seen : SeenEcu(p, *result.ecu).seen_networks())
            {
                out.tests = out.tests || (seen.network.name == network &&
                                          seen.network.kind() == NetworkKind::Ethernet && seen.network.mac);
            }
            continue;
        }
        bool on = false;
        bool reported = false;
        for (const SeenNetwork& seen : SeenEcu(p, *result.ecu).seen_networks())
        {
            if (seen.network.name == network && seen.network.kind() == NetworkKind::Ethernet)
            {
                on = true;
                if (seen.network.mac)
                {
                    reported = true;
                    out.macs.push_back(*seen.network.mac);
                }
            }
        }
        if (on && !reported)
        {
            out.without.push_back(p.name);
        }
    }
    return out;
}

/// The error connect-filter for `network`, or empty: the default filter (--src-mac with the ECUs'
/// MAC addresses) lets the frames of every ECU on it pass.
std::optional<std::string> filter_problem(const NetworkConfig& network, const MacsOnNetwork& macs,
                                          std::string_view option)
{
    std::vector<std::string> why;
    if (!macs.without.empty())
    {
        why.push_back(and_list(macs.without) + (macs.without.size() == 1 ? " reports" : " report") +
                      " no MAC address on it");
    }
    if (!macs.unknown.empty())
    {
        why.push_back(and_list(macs.unknown) + (macs.unknown.size() == 1 ? " has" : " have") +
                      " describe: false, so the check cannot see whether " + (macs.unknown.size() == 1 ? "it is" : "they are") +
                      " on it and with which address");
    }
    if (why.empty() && macs.macs.empty())
    {
        why.emplace_back(macs.tests ? "no ECU on it reports a MAC address (only participants with role: test do)"
                                    : "no ECU on it reports a MAC address");
    }
    if (why.empty())
    {
        return std::nullopt;
    }
    return "network '" + network.name + "': without external.ethertypes or external.all_frames, the bridge of " +
           std::string(option) +
           " passes only the frames of the MAC addresses that the ECUs on the network report (not those of "
           "participants with role: test), and " +
           and_list(why) +
           ": write external: { ethertypes: [0x88b5] } (the EtherTypes to pass, also for participants with role: test) "
           "or external: { all_frames: true } for the network" +
           (macs.without.empty() ? std::string{} : ", or give each ECU on it a MAC address (eth::ChannelOptions::mac)");
}

/// The error connect-tool-failed for one run of the bridge's --describe, or empty if the bridge
/// described itself as `participant` on `network` of its kind.
std::optional<std::string> describe_problem(const NetworkConfig& network, const std::string& participant,
                                            const DescribeRun& run, std::string_view option)
{
    const std::string prefix = "network '" + network.name + "': ";
    const std::string fix = "use the bridge built with the vehicle-sil of vehicle_sil_launch";
    if (run.start_error)
    {
        return prefix + run.command_text + " could not be started (" + *run.start_error +
               "): check that the bridge runs on this computer, or " + fix;
    }
    if (!run.exit_code)
    {
        return prefix + run.command_text + " did not end within " + std::to_string(run.timeout.count()) +
               " ms: the bridge answers --describe at once; " + fix;
    }
    if (const std::string dll = run.signal ? std::string{} : detail::dll_start_failure(*run.exit_code); !dll.empty())
    {
        // Windows did not start it; its standard error is empty.
        return prefix + run.command_text + " " + dll + ": " + detail::bridge_dll_fix(network.kind) +
               "; to check without the real bus on this computer, leave " + std::string(option) + " " + network.name +
               " out";
    }
    if (*run.exit_code != 0 || run.signal)
    {
        const std::string line = last_line(run.standard_error);
        return prefix + run.command_text +
               (run.signal ? " was ended by signal " + std::to_string(*run.signal) : " ended with exit code " + std::to_string(*run.exit_code)) +
               (line.empty() ? std::string(" and wrote nothing on stderr") : ": " + line) +
               ": the bridge does not take what " + std::string(option) +
               " gives it; correct the target or external of the network as the line says, or " + fix;
    }
    std::string described;
    try
    {
        const ReportedEcu ecu = read_description(run.standard_output);
        ParticipantConfig entry;
        entry.name = participant;
        entry.role = ParticipantRole::Bridge;
        std::vector<std::string> on;
        bool found = false;
        for (const SeenNetwork& seen : SeenEcu(entry, ecu).seen_networks())
        {
            on.push_back(seen.network.name + " (" + to_string(seen.network.kind()) + ")");
            found = found || (seen.network.name == network.name && seen.network.kind() == network.kind);
        }
        const std::string& name = SeenEcu(entry, ecu).name();
        if (name == participant && found)
        {
            // The bridge of --connect is started from the launcher's own folder: a bridge of another
            // release may count or name things differently, so it is refused (a bridge of
            // role: bridge in the YAML is the author's own and is not compared).
            if (ecu.vehicle_sil_version == vehicle_sil::version())
            {
                return std::nullopt;
            }
            return prefix + run.command_text + " was built from vehicle-sil " +
                   (ecu.vehicle_sil_version.empty() ? std::string("unknown") : ecu.vehicle_sil_version) +
                   "; this launcher is " + vehicle_sil::version() + ": use the bridge of the same release";
        }
        described = "described itself as '" + name + "' on " + (on.empty() ? std::string("no network") : join(on)) +
                    ", not as '" + participant + "' on " + network.name + " (" + to_string(network.kind) + ")";
    }
    catch (const DescriptionError& e)
    {
        described = "wrote no description that vehicle_sil_launch reads (" + std::string(e.what()) + ")";
    }
    return prefix + run.command_text + " " + described + ": " + fix;
}

/// The networks of each enabled ECU (not role: test or role: bridge, which carry no frames from one
/// network to another) that was described. `unknown`: ECUs with describe: false.
std::vector<std::vector<std::string>> ecu_networks(const SimulationConfig& config,
                                                   const std::vector<ParticipantResult>& results,
                                                   std::vector<std::string>& unknown)
{
    std::vector<std::vector<std::string>> out;
    for (std::size_t i = 0; i < config.participants.size() && i < results.size(); ++i)
    {
        const ParticipantConfig& p = config.participants[i];
        if (!p.enabled || p.role != ParticipantRole::Ecu)
        {
            continue;
        }
        if (results[i].status == ParticipantStatus::NotChecked)
        {
            unknown.push_back(p.name);
        }
        else if (results[i].status == ParticipantStatus::Described && results[i].ecu)
        {
            std::vector<std::string> networks;
            for (const SeenNetwork& seen : SeenEcu(p, *results[i].ecu).seen_networks())
            {
                networks.push_back(seen.network.name);
            }
            out.push_back(std::move(networks));
        }
    }
    return out;
}

enum class XlVirtualScopeState
{
    NotNeeded,  ///< fewer than 2 distinct valid XL virtual selectors
    Resolved,   ///< all requested XL virtual channels resolved cleanly from --list-targets --json
    Unknown,    ///< offline check (no tools) or no resolver: virtual bus scope is unknown (conservative)
    ToolBroken, ///< XL tool missing or failed --describe: already reported, skip duplicate noise
    Failed,     ///< enumeration failed or list was missing/incomplete/ambiguous/inconsistent
};

std::string xl_tuple_text(const XlVirtualChannelIdentity& id)
{
    return "hwType=" + std::to_string(id.hw_type) + " hwIndex=" + std::to_string(id.hw_index) +
           " serial=" + std::to_string(id.serial) + " hwChannel=" + std::to_string(id.hw_channel);
}

bool same_xl_tuple(const XlVirtualChannelIdentity& a, const XlVirtualChannelIdentity& b) noexcept
{
    return std::tie(a.hw_type, a.hw_index, a.serial, a.hw_channel) ==
           std::tie(b.hw_type, b.hw_index, b.serial, b.hw_channel);
}

using AdapterAliases = std::map<std::string, std::string>;

std::string adapter_key(std::string_view target, Os os, const AdapterAliases& aliases)
{
    std::string key = connect_device_key(NetworkKind::Ethernet, target, os);
    const auto alias = aliases.find(key);
    return alias == aliases.end() ? std::move(key) : alias->second;
}

std::optional<std::string_view> shared_ethernet_target(const ConnectRequest& first, const ConnectRequest& second,
                                                      Os os, const AdapterAliases& aliases)
{
    const std::string_view virtual_target = first.virtual_target ? std::string_view(*first.virtual_target) : kNoTarget;
    for (const std::string_view target : {std::string_view(first.target), virtual_target})
    {
        const std::string key = adapter_key(target, os, aliases);
        if (!key.empty() &&
            (key == adapter_key(second.target, os, aliases) ||
             (second.virtual_target && key == adapter_key(*second.virtual_target, os, aliases))))
        {
            return target;
        }
    }
    return std::nullopt;
}

/// connect-target-shared and connect-shared-loop: two networks of `requests` (valid, connected)
/// whose targets are the same device or share a local Vector Virtual CAN bus scope. Where the two
/// networks are joined through participants, only the loop is reported.
void check_shared_targets(const SimulationConfig& config, const std::vector<ParticipantResult>& results,
                          const std::vector<std::pair<const NetworkConfig*, const ConnectRequest*>>& known,
                          Os os, const AdapterAliases& aliases, XlVirtualScopeState xl_scope_state,
                          const std::map<std::uint32_t, XlVirtualChannelIdentity>& xl_virtual_by_number,
                          ConnectCheck& out)
{
    const bool described = results.size() == config.participants.size();
    std::vector<std::string> unknown;
    const std::vector<std::vector<std::string>> joins =
        described ? ecu_networks(config, results, unknown) : std::vector<std::vector<std::string>>{};
    for (std::size_t i = 0; i < known.size(); ++i)
    {
        const NetworkConfig& first = *known[i].first;
        const std::string key_i = first.valid ? connect_device_key(first.kind, known[i].second->target, os) : "";
        const std::uint32_t v_i =
            first.valid ? xl_virtual_channel_number(first.kind, known[i].second->target, os).value_or(0) : 0;
        for (std::size_t j = i + 1; j < known.size(); ++j)
        {
            const NetworkConfig& second = *known[j].first;
            if (!first.valid || !second.valid || second.kind != first.kind)
            {
                continue;
            }
            const ConnectRequest& a = *known[i].second;
            const ConnectRequest& b = *known[j].second;
            if (first.kind == NetworkKind::Ethernet &&
                (a.ethernet_fields || b.ethernet_fields || a.virtual_target || b.virtual_target))
            {
                if (!ethernet_fields_problem(first.kind, a, os) && !ethernet_fields_problem(second.kind, b, os))
                {
                    if (const auto shared = shared_ethernet_target(a, b, os, aliases))
                    {
                        out.findings.push_back(Finding{
                            Severity::Error, "connect-target-shared",
                            "networks '" + first.name + "' and '" + second.name + "' use the same Ethernet adapter '" +
                                shown_target(*shared) + "': select a different interface for each network",
                            first.line, "", first.name});
                        for (NetworkOutside& outside : out.outside)
                        {
                            if (outside.network == first.name || outside.network == second.name)
                            {
                                outside.arguments.reset();
                            }
                        }
                    }
                }
                continue;
            }
            const std::string key_j = connect_device_key(second.kind, known[j].second->target, os);
            if (key_i.empty() || key_j.empty())
            {
                continue;
            }
            std::string both;
            if (key_i == key_j)
            {
                both = "networks '" + first.name + "' and '" + second.name + "': --connect gives both the same target '" +
                       shown_target(known[i].second->target) + "'";
            }
            else if (v_i != 0)
            {
                const std::uint32_t v_j =
                    xl_virtual_channel_number(second.kind, known[j].second->target, os).value_or(0);
                if (v_j == 0)
                {
                    continue;
                }
                if (xl_scope_state == XlVirtualScopeState::Resolved)
                {
                    const auto it_i = xl_virtual_by_number.find(v_i);
                    const auto it_j = xl_virtual_by_number.find(v_j);
                    if (it_i == xl_virtual_by_number.end() || it_j == xl_virtual_by_number.end() ||
                        it_i->second.bus_scope() != it_j->second.bus_scope())
                    {
                        continue;
                    }
                    both = "networks '" + first.name + "' and '" + second.name +
                           "': --connect gives both Vector Virtual CAN channels on the same virtual device (hwType=" +
                           std::to_string(it_i->second.hw_type) + ", hwIndex=" + std::to_string(it_i->second.hw_index) +
                           "; channels on one virtual device may share a bus)";
                }
                else if (xl_scope_state == XlVirtualScopeState::Unknown)
                {
                    both = "networks '" + first.name + "' and '" + second.name +
                           "': --connect gives both Vector Virtual CAN channels ('" + shown_target(known[i].second->target) +
                           "' and '" + shown_target(known[j].second->target) +
                           "') whose virtual bus scope is unknown without querying the XL driver (conservatively treated "
                           "as potentially sharing a bus)";
                }
                else
                {
                    // Failed or ToolBroken: an explicit error already blocked launch; do not emit
                    // a speculative shared/loop diagnostic on top of it.
                    continue;
                }
            }
            else
            {
                continue;
            }
            const bool can = first.kind == NetworkKind::Can;
            if (described && networks_are_joined(joins, first.name, second.name))
            {
                const std::string maybe =
                    unknown.empty() ? std::string{}
                                    : "; " + and_list(unknown) + (unknown.size() == 1 ? " has" : " have") +
                                          " describe: false, so the check cannot see what " +
                                          (unknown.size() == 1 ? "it joins" : "they join") + " (more may be joined)";
                const std::string join_text = "an ECU is on both networks (or a chain of ECUs joins them)";
                const std::string guard_text =
                    can ? "and the CAN bridge cannot detect or disconnect that loop"
                        : "and the bridge's guard against that cuts the external device off from one of the networks";
                const std::string message =
                    both + ", and " + join_text +
                    ": when such an ECU forwards a frame from one to the other, the frame goes round between the " +
                    (can ? "real bus" : "adapter") + " and the simulation, " + guard_text + ": connect them to different " +
                    (can ? "targets" : "adapters") + ", or make them one network in the file" + maybe;
                out.findings.push_back(Finding{Severity::Error, "connect-shared-loop", std::move(message), first.line, "",
                                               first.name});
                for (NetworkOutside& o : out.outside)
                {
                    if (o.network == first.name || o.network == second.name)
                    {
                        o.arguments.reset();
                    }
                }
                continue;
            }
            out.findings.push_back(Finding{Severity::Warning, "connect-target-shared",
                                           both + ": the frames of both networks are mixed there: connect them to different "
                                                  "channels (adapters) if they must stay apart, or make them one network in "
                                                  "the file if they are one bus",
                                           first.line, "", first.name});
        }
    }
}

} // namespace

std::optional<Finding> unknown_connect_network(const SimulationConfig& config, const ConnectRequest& request)
{
    std::vector<std::string> names;
    names.reserve(config.networks.size());
    for (const NetworkConfig& network : config.networks)
    {
        if (network.name == request.network)
        {
            return std::nullopt;
        }
        names.push_back(network.name);
    }
    // A name with '=' cannot be given: the request is split at the first '='.
    const ConnectOptionKind option_kind = connect_option_kind(request);
    const std::string option = connect_option_name(request);
    const auto split = std::find_if(config.networks.begin(), config.networks.end(), [&](const NetworkConfig& n) {
        if (n.name.find('=') == std::string::npos)
        {
            return false;
        }
        const std::string prefix = n.name + "=";
        if (option_kind != ConnectOptionKind::VirtualOnly &&
            (request.network + "=" + request.target).rfind(prefix, 0) == 0)
        {
            return true;
        }
        if (request.virtual_target &&
            (request.network + "=" + *request.virtual_target).rfind(prefix, 0) == 0)
        {
            return true;
        }
        return false;
    });
    std::string message = option + " names the network '" + request.network + "', which the file does not have";
    if (split != config.networks.end())
    {
        message += ": the network '" + split->name +
                   "' has '=' in its name, and " + option + " takes the network's name up to the first '=': rename the "
                   "network (a name without '=')";
    }
    else if (const std::string close = detail::closest(request.network, names); !close.empty())
    {
        message += ": did you mean '" + close + "'? (the networks: " + join(names) + ")";
    }
    else
    {
        message += names.empty() ? std::string(": the file has no networks") : ": the networks are " + join(names);
    }
    return Finding{Severity::Error, "connect-network", std::move(message), 0, "", ""};
}

std::optional<Finding> detail::xl_selection_problem(const SimulationConfig& config,
                                                    std::span<const ConnectRequest> requests, Os os)
{
    if (std::none_of(requests.begin(), requests.end(), [](const auto& r) { return r.expect_xl.has_value(); }))
    {
        return std::nullopt;
    }
    for (const auto& request : requests)
    {
        const auto network = std::find_if(config.networks.begin(), config.networks.end(),
                                          [&](const NetworkConfig& n) { return n.name == request.network; });
        if (network == config.networks.end())
        {
            return unknown_connect_network(config, request);
        }
        const bool xl = network->kind == NetworkKind::Can &&
                        read_connect_target(network->kind, request.target, os).backend == "xl";
        if (xl != request.expect_xl.has_value())
        {
            return Finding{Severity::Error, "connect-target",
                           xl ? "expect_xl is missing the XL connection for " + network->name
                              : "network '" + network->name + "': expect_xl requires a Vector XL CAN target",
                           network->line, "", network->name};
        }
    }
    return std::nullopt;
}

ConnectCheck check_connections(const SimulationConfig& config, const std::vector<ParticipantResult>& results,
                               const std::vector<ConnectRequest>& requests, const ConnectTools* tools)
{
    ConnectCheck out;
    const Os os = tools != nullptr ? tools->os : kThisOs;
    if (auto problem = detail::xl_selection_problem(config, requests, os))
    {
        out.findings.push_back(std::move(*problem));
        return out;
    }
    const auto add = [&out](Severity severity, const char* code, std::size_t line, std::string message,
                            const std::string& participant, const std::string& network) {
        out.findings.push_back(Finding{severity, code, std::move(message), line, participant, network});
    };
    // The requests for networks of the file, in the file's order (the others first: no line).
    std::vector<std::pair<const NetworkConfig*, const ConnectRequest*>> known;
    for (const ConnectRequest& request : requests)
    {
        const auto it = std::find_if(config.networks.begin(), config.networks.end(),
                                     [&](const NetworkConfig& n) { return n.name == request.network; });
        if (it != config.networks.end())
        {
            known.emplace_back(&*it, &request);
            continue;
        }
        if (std::optional<Finding> unknown = unknown_connect_network(config, request))
        {
            out.findings.push_back(std::move(*unknown));
        }
    }
    std::stable_sort(known.begin(), known.end(), [](const auto& a, const auto& b) { return a.first < b.first; });

    AdapterAliases aliases;
    if (os == Os::Windows && tools != nullptr && tools->find && tools->resolve_ethernet_aliases)
    {
        std::size_t endpoints = 0;
        bool ethernet_fields = false;
        for (const auto& [network, request] : known)
        {
            if (network->valid && network->kind == NetworkKind::Ethernet && request->connects())
            {
                endpoints += (request->target != kNoTarget ? 1 : 0) + (request->virtual_target ? 1 : 0);
                ethernet_fields = ethernet_fields || request->ethernet_fields || request->virtual_target.has_value();
            }
        }
        if (ethernet_fields && endpoints > 1)
        {
            if (const auto tool = tools->find(bridge_tool(NetworkKind::Ethernet, "npcap")))
            {
                aliases = tools->resolve_ethernet_aliases(*tool);
            }
        }
    }

    struct XlVirtualEntry
    {
        const NetworkConfig* network = nullptr;
        const ConnectRequest* request = nullptr;
        std::size_t outside_index = 0;
        std::uint32_t number = 0;
    };
    std::vector<XlVirtualEntry> xl_virtual_entries;
    std::set<std::uint32_t> distinct_xl_virtual;
    std::filesystem::path xl_tool_path;
    bool xl_tool_missing = false;
    bool xl_describe_failed = false;

    for (const auto& [network, request] : known)
    {
        const std::string prefix = "network '" + network->name + "': ";
        // Its kind could not be read: its own error says so, and there is no bridge to choose.
        if (!network->valid)
        {
            continue;
        }
        if (network->kind != NetworkKind::Ethernet && (request->ethernet_fields || request->virtual_target))
        {
            add(Severity::Error, "connect-kind", network->line,
                prefix + *ethernet_fields_problem(network->kind, *request, os), "", network->name);
            continue;
        }
        if (!request->connects())
        {
            continue;
        }
        if (network->kind == NetworkKind::Lin)
        {
            add(Severity::Error, "connect-kind", network->line,
                prefix + "it is lin: there is no bridge for LIN, so it runs on SIL Kit only: leave --connect " +
                    network->name + " out (or give " + network->name + "=none)",
                "", network->name);
            continue;
        }
        const std::size_t before = out.findings.size();
        NetworkOutside outside;
        outside.network = network->name;
        const ConnectTarget read = request->target == kNoTarget
                                       ? read_virtual_target(*request->virtual_target, os)
                                       : read_connect_target(network->kind, request->target, os);
        outside.tool = std::string(bridge_tool(network->kind, read.backend));
        outside.target = request->target;
        outside.virtual_target = request->virtual_target;
        outside.participant = bridge_participant(network->name);
        const std::uint32_t xl_virtual_num =
            xl_virtual_channel_number(network->kind, request->target, os).value_or(0);
        if (auto problem = backend_problem(network->kind, request->target, os))
        {
            add(Severity::Error, "connect-backend", network->line,
                prefix + "--connect " + network->name + "=" + shown_target(request->target) + ": " + *problem, "",
                network->name);
            out.outside.push_back(std::move(outside));
            continue;
        }
        if (auto problem = target_problem(network->kind, request->target, os))
        {
            add(Severity::Error, "connect-target", network->line,
                prefix + "--connect " + network->name + "=" + shown_target(request->target) + ": " + *problem + ": " +
                    target_hint(network->kind, os),
                "", network->name);
        }
        if (auto problem = ethernet_fields_problem(network->kind, *request, os))
        {
            add(Severity::Error, "connect-target", network->line, prefix + *problem, "", network->name);
        }
        if (request->virtual_target && request->target != kNoTarget)
        {
            const std::string physical = adapter_key(request->target, os, aliases);
            if (!physical.empty() && physical == adapter_key(*request->virtual_target, os, aliases))
            {
                add(Severity::Error, "connect-target-shared", network->line,
                    prefix + "the physical and virtual targets name the same Ethernet adapter: select different interfaces",
                    "", network->name);
            }
        }
        const std::string option = connect_option_name(*request);
        for (const ParticipantConfig& p : config.participants)
        {
            if (p.name == outside.participant)
            {
                add(Severity::Error, "connect-name-taken", p.line,
                    "participant '" + p.name + "' has the name that " + option + " " + network->name +
                        " gives the bridge of the network: rename the participant",
                    p.name, network->name);
            }
        }
        std::vector<eth::MacAddress> macs;
        // false: what passes is not known (a participant without a description), so there is no
        // command to give the bridge, and its --describe is not run.
        bool passKnown = true;
        // With or without tools: the saved descriptions of check --descriptions count as well. Only
        // the file read (no tools, no results): nothing is known, also of a file without participants.
        const bool described =
            (tools != nullptr || !results.empty()) && results.size() == config.participants.size();
        if (described && network->kind == NetworkKind::Ethernet &&
            !(network->external && (network->external->all_frames || !network->external->ethertypes.empty())))
        {
            MacsOnNetwork on = macs_on(config, results, network->name);
            // A participant without a description: its error comes first.
            passKnown = !on.incomplete;
            if (passKnown)
            {
                if (auto problem = filter_problem(*network, on, option))
                {
                    add(Severity::Error, "connect-filter", network->line, std::move(*problem), "", network->name);
                }
            }
            macs = std::move(on.macs);
        }
        const std::vector<std::string> bridgeArguments = bridge_arguments(*network, *request, macs, os);
        if (tools != nullptr && tools->find)
        {
            if (auto found = tools->find(outside.tool))
            {
                outside.tool_path = std::move(*found);
                if (xl_virtual_num != 0 && xl_tool_path.empty())
                {
                    xl_tool_path = outside.tool_path;
                }
            }
            else
            {
                if (xl_virtual_num != 0)
                {
                    xl_tool_missing = true;
                }
                const std::optional<std::string> none = no_bridge_here(network->kind, read.backend, os);
                add(Severity::Error, "connect-tool-missing", network->line,
                    none ? prefix + option + " needs " + outside.tool + ", and " + *none +
                               ": on this computer the network runs on SIL Kit only: leave " + option + " " +
                               network->name + " out (or give " + network->name + "=none)"
                         : prefix + option + " needs " + outside.tool + ", which is " +
                               tool_not_found(tools->launcher_dir) + ": " + tool_missing_fix(outside.tool),
                    "", network->name);
            }
        }
        if (out.findings.size() == before && passKnown && !outside.tool_path.empty() && tools->describe)
        {
            std::vector<std::string> arguments = bridgeArguments;
            arguments.insert(arguments.end(), {"--describe", "--name", outside.participant});
            if (auto problem =
                    describe_problem(*network, outside.participant, tools->describe(outside.tool_path, arguments), option))
            {
                if (xl_virtual_num != 0)
                {
                    xl_describe_failed = true;
                }
                add(Severity::Error, "connect-tool-failed", network->line, std::move(*problem), "", network->name);
            }
        }
        if (out.findings.size() == before && passKnown)
        {
            outside.arguments = bridgeArguments;
            if (request->expect_xl)
            {
                const auto& [type, index, serial, channel] = *request->expect_xl;
                outside.arguments->push_back("--expect-xl");
                outside.arguments->push_back(std::to_string(type) + "," + std::to_string(index) + "," +
                                             std::to_string(serial) + "," + std::to_string(channel));
            }
        }
        const std::size_t outsideIndex = out.outside.size();
        out.outside.push_back(std::move(outside));
        if (xl_virtual_num != 0)
        {
            xl_virtual_entries.push_back(XlVirtualEntry{network, request, outsideIndex, xl_virtual_num});
            distinct_xl_virtual.insert(xl_virtual_num);
        }
    }

    XlVirtualScopeState xl_scope_state = XlVirtualScopeState::NotNeeded;
    std::map<std::uint32_t, XlVirtualChannelIdentity> xl_virtual_by_number;
    if (distinct_xl_virtual.size() >= 2)
    {
        const auto clear_all_xl_virtual_commands = [&]() {
            for (const XlVirtualEntry& entry : xl_virtual_entries)
            {
                out.outside[entry.outside_index].arguments.reset();
            }
        };
        if (tools == nullptr || !tools->find)
        {
            xl_scope_state = XlVirtualScopeState::Unknown;
            for (const XlVirtualEntry& entry : xl_virtual_entries)
            {
                out.outside[entry.outside_index].resolved_device = "xl-virtual-unknown";
            }
        }
        else if (xl_tool_missing || xl_describe_failed)
        {
            xl_scope_state = XlVirtualScopeState::ToolBroken;
        }
        else if (!tools->resolve_xl_virtual || xl_tool_path.empty())
        {
            xl_scope_state = XlVirtualScopeState::Unknown;
            for (const XlVirtualEntry& entry : xl_virtual_entries)
            {
                out.outside[entry.outside_index].resolved_device = "xl-virtual-unknown";
            }
        }
        else
        {
            const XlVirtualResolution resolution = tools->resolve_xl_virtual(xl_tool_path);
            bool resolution_ok = true;
            if (!resolution.error.empty())
            {
                resolution_ok = false;
                const NetworkConfig& first_net = *xl_virtual_entries.front().network;
                add(Severity::Error, "connect-tool-failed", first_net.line,
                    "network '" + first_net.name +
                        "': cannot resolve Vector Virtual CAN bus sharing scope: " + resolution.error +
                        ": fix the Vector XL bridge or driver, or connect to different targets",
                    "", first_net.name);
            }
            else
            {
                std::string duplicate_number_error;
                for (const XlVirtualChannelIdentity& ch : resolution.channels)
                {
                    if (ch.number == 0)
                    {
                        duplicate_number_error = "invalid Vector Virtual CAN channel number 0 in the XL target list";
                        break;
                    }
                    if (!xl_virtual_by_number.emplace(ch.number, ch).second)
                    {
                        duplicate_number_error = "duplicate Vector Virtual CAN channel number " +
                                                 std::to_string(ch.number) + " in the XL target list";
                        break;
                    }
                }
                if (!duplicate_number_error.empty())
                {
                    resolution_ok = false;
                    const NetworkConfig& first_net = *xl_virtual_entries.front().network;
                    add(Severity::Error, "connect-tool-failed", first_net.line,
                        "network '" + first_net.name + "': cannot resolve Vector Virtual CAN bus sharing scope: " +
                            duplicate_number_error +
                            ": check the Vector XL bridge output and do not assume virtual channels are independent",
                        "", first_net.name);
                }
                else
                {
                    std::string available;
                    for (const auto& [num, _] : xl_virtual_by_number)
                    {
                        available += (available.empty() ? "" : ", ") + std::string("virtual:") + std::to_string(num);
                    }
                    for (const XlVirtualEntry& entry : xl_virtual_entries)
                    {
                        const auto it = xl_virtual_by_number.find(entry.number);
                        if (it == xl_virtual_by_number.end())
                        {
                            resolution_ok = false;
                            add(Severity::Error, "connect-tool-failed", entry.network->line,
                                "network '" + entry.network->name + "': --connect " + entry.network->name + "=" +
                                    shown_target(entry.request->target) + ": Vector Virtual CAN channel virtual:" +
                                    std::to_string(entry.number) + " was not found in the XL target list (" +
                                    (available.empty() ? std::string("no virtual CAN channels listed")
                                                       : "available: " + available) +
                                    "): run vehicle_sil_launch connections to list current channels",
                                "", entry.network->name);
                            continue;
                        }
                        const auto& id = it->second;
                        if (entry.request->expect_xl &&
                            *entry.request->expect_xl != XlExpectation{id.hw_type, id.hw_index, id.serial, id.hw_channel})
                        {
                            resolution_ok = false;
                            add(Severity::Error, "connect-target", entry.network->line,
                                "network '" + entry.network->name + "': Vector XL channel changed since selection: "
                                "list the current channels and select again", "", entry.network->name);
                            continue;
                        }
                        const std::size_t tuple_matches = static_cast<std::size_t>(std::count_if(
                            resolution.channels.begin(), resolution.channels.end(),
                            [&](const XlVirtualChannelIdentity& candidate) {
                                return same_xl_tuple(candidate, it->second);
                            }));
                        if (tuple_matches != 1)
                        {
                            resolution_ok = false;
                            add(Severity::Error, "connect-tool-failed", entry.network->line,
                                "network '" + entry.network->name + "': --connect " + entry.network->name + "=" +
                                    shown_target(entry.request->target) +
                                    ": ambiguous Vector Virtual CAN channel identity (" + xl_tuple_text(it->second) +
                                    " appears " + std::to_string(tuple_matches) +
                                    " times in the XL target list): check the Vector XL configuration and re-select the "
                                    "channel",
                                "", entry.network->name);
                        }
                    }
                }
            }
            if (!resolution_ok)
            {
                xl_scope_state = XlVirtualScopeState::Failed;
                clear_all_xl_virtual_commands();
            }
            else
            {
                xl_scope_state = XlVirtualScopeState::Resolved;
                for (const XlVirtualEntry& entry : xl_virtual_entries)
                {
                    const XlVirtualChannelIdentity& id = xl_virtual_by_number.at(entry.number);
                    NetworkOutside& outside = out.outside[entry.outside_index];
                    outside.resolved_device = id.bus_scope();
                    if (outside.arguments && !entry.request->expect_xl)
                    {
                        outside.arguments->push_back("--expect-xl");
                        outside.arguments->push_back(id.expect_xl_argument());
                    }
                }
            }
        }
    }
    check_shared_targets(config, results, known, os, aliases, xl_scope_state, xl_virtual_by_number, out);

    return out;
}

} // namespace vehicle_sil::config
