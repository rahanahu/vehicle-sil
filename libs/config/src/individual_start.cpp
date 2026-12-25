// SPDX-License-Identifier: MIT
//
// Pure eligibility, bus assignment, and scoped C-plan validation rules for individual peer Start.
#include "vehicle_sil/config/detail/individual_start.hpp"

#include "check_rules_internal.hpp"
#include "config_reader.hpp"
#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/ecu/executable.hpp"

#include <algorithm>
#include <cstddef>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

namespace vehicle_sil::config::detail {

namespace {

bool has_any_error(const std::vector<Finding>& findings) noexcept
{
    return std::any_of(findings.begin(), findings.end(),
                       [](const Finding& f) { return f.severity == Severity::Error; });
}

bool has_any_warning(const std::vector<Finding>& findings) noexcept
{
    return std::any_of(findings.begin(), findings.end(),
                       [](const Finding& f) { return f.severity == Severity::Warning; });
}

void add_error(std::vector<Finding>& findings, std::string code, std::string message, std::size_t line = 0,
               std::string participant = {}, std::string network = {})
{
    findings.push_back(Finding{Severity::Error, std::move(code), std::move(message), line, std::move(participant),
                               std::move(network)});
}

std::string effective_unregistered_origin(const IndividualStartTarget& target)
{
    if (!target.unregistered_resolved_path.empty())
    {
        return target.unregistered_resolved_path;
    }
    if (target.unregistered != nullptr && !target.unregistered->peer_resolved_path.empty())
    {
        return target.unregistered->peer_resolved_path.generic_string();
    }
    return {};
}

const ParticipantConfig* find_registered_participant(const SimulationConfig* vehicle_config, std::string_view name)
{
    if (vehicle_config == nullptr)
    {
        return nullptr;
    }
    const auto it = std::find_if(vehicle_config->participants.begin(), vehicle_config->participants.end(),
                                 [name](const ParticipantConfig& p) { return p.name == name; });
    return it == vehicle_config->participants.end() ? nullptr : &*it;
}

bool is_active_occupant_name(std::span<const ActiveOccupant> occupants, std::string_view name)
{
    return std::any_of(occupants.begin(), occupants.end(),
                       [name](const ActiveOccupant& occ) { return occ.effective_participant.name == name; });
}

const NetworkConfig* find_bus_in_table(const std::vector<NetworkConfig>& table, std::string_view bus_name)
{
    const auto it = std::find_if(table.begin(), table.end(),
                                 [bus_name](const NetworkConfig& bus) { return bus.name == bus_name; });
    return it == table.end() ? nullptr : &*it;
}

/// Checks Run-level pure SIL constraints (aligned with runner's autonomous_batch_start / design §3)
/// that block individual Start before or after describe.
void check_run_level_eligibility(const IndividualStartContext& ctx, std::string_view participant_name,
                                 std::vector<Finding>& findings)
{
    const std::string who(participant_name);
    if (ctx.has_fixed_scenario)
    {
        add_error(findings, "run-not-eligible",
                  "individual Start is not supported in a fixed-scenario run", 0, who);
    }
    if (ctx.scenario_running)
    {
        add_error(findings, "scenario-running",
                  "individual Start is not allowed while a scenario is running: wait for the scenario to finish", 0,
                  who);
    }
    if (!ctx.outside.empty())
    {
        add_error(findings, "external-bus-connected",
                  "individual Start is not supported while a network is connected to an external bus", 0, who,
                  ctx.outside.front());
    }
    else if (const auto bridge = std::find_if(
                 ctx.occupants.begin(), ctx.occupants.end(),
                 [](const ActiveOccupant& occ) { return occ.effective_participant.role == ParticipantRole::Bridge; });
             bridge != ctx.occupants.end())
    {
        const std::string bridge_label = bridge->effective_participant.name.empty()
                                             ? std::string{}
                                             : " ('" + bridge->effective_participant.name + "')";
        add_error(findings, "external-bus-connected",
                  "individual Start is not supported while a bridge participant" + bridge_label +
                      " is active in the run",
                  0, who);
    }
    const bool config_has_registry =
        ctx.vehicle_config != nullptr && ctx.vehicle_config->registry_uri.has_value() &&
        !ctx.vehicle_config->registry_uri->empty();
    if (ctx.has_external_registry || config_has_registry)
    {
        add_error(findings, "external-registry",
                  "individual Start is not supported when an external or fixed registry_uri is configured", 0, who);
    }
    const bool config_has_faults = ctx.vehicle_config != nullptr && !ctx.vehicle_config->faults.empty();
    if (ctx.has_faults || config_has_faults)
    {
        add_error(findings, "faults-unsupported",
                  "individual Start is not supported when CAN communication faults are active", 0, who);
    }
}

/// Checks participant-row static manageability flags.
void check_participant_row_eligibility(const ParticipantConfig& p, std::vector<Finding>& findings)
{
    const std::string prefix = check_rules::participant_prefix(p.name);
    if (p.left_out_by_variant)
    {
        add_error(findings, "variant-excluded",
                  prefix + "is excluded by the selected variant and cannot be started individually", p.line, p.name);
        return;
    }
    if (!p.valid)
    {
        add_error(findings, "ineligible-peer",
                  prefix + "its configuration entry has errors and cannot be started individually", p.line, p.name);
        return;
    }
    if (!p.describe)
    {
        add_error(findings, "ineligible-peer",
                  prefix + "describe: false participants are not eligible for individual Start", p.line, p.name);
    }
    if (p.manual)
    {
        add_error(findings, "ineligible-peer",
                  prefix + "manual: true participants are started manually and are not eligible for individual Start",
                  p.line, p.name);
    }
    if (p.role == ParticipantRole::Bridge)
    {
        add_error(findings, "ineligible-peer",
                  prefix + "role: bridge participants are not eligible for individual Start", p.line, p.name);
    }
    if (p.command.empty())
    {
        add_error(findings, "ineligible-peer",
                  prefix + "has no command and cannot be started individually", p.line, p.name);
    }
}

struct LogicalPort
{
    std::string name{};
    NetworkKind kind = NetworkKind::Can;
};

const LogicalPort* find_logical_port(const std::vector<LogicalPort>& ports, std::string_view port_name)
{
    const auto it = std::find_if(ports.begin(), ports.end(),
                                 [port_name](const LogicalPort& port) { return port.name == port_name; });
    return it == ports.end() ? nullptr : &*it;
}

/// Checks whether renaming `port_name` to `bus_name` via `--map-network` is legal for `seen_ecu`.
/// Emits a Finding into `findings` when `emit_error` is true.
bool can_rename_port_to_bus(const SeenEcu& seen_ecu, const ParticipantConfig& participant,
                            std::string_view launcher_version, const std::string& bus_name,
                            const std::string& port_name, std::size_t line, bool emit_error,
                            std::vector<Finding>& findings)
{
    const std::string prefix = check_rules::participant_prefix(participant.name);
    if (!reader::is_valid_map_network_key(bus_name))
    {
        if (emit_error)
        {
            add_error(findings, "value",
                      prefix + "bus name '" + bus_name +
                          "' cannot be given to --map-network <key>=<value> (must not be empty, start with '-', or "
                          "contain '=')",
                      line, participant.name, bus_name);
        }
        return false;
    }
    if (reader::kArgumentsInCodePage && !(reader::all_ascii(bus_name) && reader::all_ascii(port_name)))
    {
        if (emit_error)
        {
            add_error(findings, "network-map-not-ascii",
                      prefix + "mapping '" + bus_name + ": " + port_name +
                          "' has non-ASCII characters, which --map-network does not accept on Windows",
                      line, participant.name, bus_name);
        }
        return false;
    }
    if (!seen_ecu.takes(ecu_executable::kFeatureMapNetwork))
    {
        if (emit_error)
        {
            add_error(findings, "network-map-unsupported",
                      prefix + "mapping executable port '" + port_name + "' to bus '" + bus_name +
                          "' requires an executable that supports --map-network (no \"map-network\" in --describe "
                          "features" +
                          (launcher_version.empty() ? std::string{}
                                                    : "; build with vehicle-sil " + std::string(launcher_version) +
                                                          " or later") +
                          ")",
                      line, participant.name, bus_name);
        }
        return false;
    }
    return true;
}

using WarningKey = std::tuple<std::string, std::string, std::string, std::size_t, std::string>;

WarningKey make_warning_key(const Finding& f, const std::string& structured_key)
{
    return WarningKey{f.code, f.network, f.participant, f.line, structured_key};
}

bool try_match_port(int u, const std::vector<std::vector<int>>& adj, std::vector<int>& match_port,
                    std::vector<int>& match_bus, std::vector<bool>& visited)
{
    if (visited[static_cast<std::size_t>(u)])
    {
        return false;
    }
    visited[static_cast<std::size_t>(u)] = true;
    for (const int b : adj[static_cast<std::size_t>(u)])
    {
        if (match_bus[static_cast<std::size_t>(b)] == -1 ||
            try_match_port(match_bus[static_cast<std::size_t>(b)], adj, match_port, match_bus, visited))
        {
            match_bus[static_cast<std::size_t>(b)] = u;
            match_port[static_cast<std::size_t>(u)] = b;
            return true;
        }
    }
    return false;
}

/// Returns true iff `u` can reach an available bus (`match_bus[b] == -1` or `b == freed_v`) via
/// an alternating path avoiding `forbidden_v`.
bool can_reach_free_bus(int u, int forbidden_v, int freed_v, const std::vector<std::vector<int>>& adj,
                        const std::vector<int>& match_bus, std::vector<bool>& visited)
{
    if (visited[static_cast<std::size_t>(u)])
    {
        return false;
    }
    visited[static_cast<std::size_t>(u)] = true;
    for (const int b : adj[static_cast<std::size_t>(u)])
    {
        if (b == forbidden_v)
        {
            continue;
        }
        if (b == freed_v || match_bus[static_cast<std::size_t>(b)] == -1)
        {
            return true;
        }
        if (can_reach_free_bus(match_bus[static_cast<std::size_t>(b)], forbidden_v, freed_v, adj, match_bus, visited))
        {
            return true;
        }
    }
    return false;
}

/// Verifies per-kind complete-assignment feasibility via maximum bipartite matching and prunes
/// candidate edges that cannot participate in any complete 1-to-1 assignment.
bool prune_uncompletable_choices(std::vector<PortBusChoices>& remaining, const std::string& prefix,
                                 const ParticipantConfig& base_candidate, std::vector<Finding>& findings)
{
    for (const NetworkKind kind : kNetworkKinds)
    {
        std::vector<std::size_t> group;
        std::map<std::string, int> bus_ids;
        for (std::size_t i = 0; i < remaining.size(); ++i)
        {
            if (remaining[i].kind != kind)
            {
                continue;
            }
            group.push_back(i);
            for (const std::string& bus : remaining[i].candidate_buses)
            {
                bus_ids.try_emplace(bus, static_cast<int>(bus_ids.size()));
            }
        }
        if (group.empty())
        {
            continue;
        }

        const std::size_t m = group.size();
        const std::size_t n = bus_ids.size();
        std::vector<std::vector<int>> adj(m);
        for (std::size_t u = 0; u < m; ++u)
        {
            const auto& cands = remaining[group[u]].candidate_buses;
            adj[u].reserve(cands.size());
            for (const std::string& bus : cands)
            {
                adj[u].push_back(bus_ids.at(bus));
            }
        }

        std::vector<int> match_port(m, -1);
        std::vector<int> match_bus(n, -1);
        std::vector<bool> visited(m, false);
        for (std::size_t u = 0; u < m; ++u)
        {
            std::fill(visited.begin(), visited.end(), false);
            if (!try_match_port(static_cast<int>(u), adj, match_port, match_bus, visited))
            {
                add_error(findings, "insufficient-distinct-buses",
                          prefix + "needs " + std::to_string(m) + " distinct compatible " + to_string(kind) +
                              " buses, but no complete 1-to-1 assignment exists among the " + std::to_string(n) +
                              " available",
                          base_candidate.line, base_candidate.name, remaining[group.front()].executable_port);
                return false;
            }
        }

        for (std::size_t u = 0; u < m; ++u)
        {
            std::vector<std::string> feasible;
            const auto& cands = remaining[group[u]].candidate_buses;
            feasible.reserve(cands.size());
            for (std::size_t e = 0; e < cands.size(); ++e)
            {
                const int b = adj[u][e];
                if (b == match_port[u] || match_bus[static_cast<std::size_t>(b)] == -1)
                {
                    feasible.push_back(cands[e]);
                    continue;
                }
                std::fill(visited.begin(), visited.end(), false);
                if (can_reach_free_bus(match_bus[static_cast<std::size_t>(b)], /*forbidden_v=*/b,
                                       /*freed_v=*/match_port[u], adj, match_bus, visited))
                {
                    feasible.push_back(cands[e]);
                }
            }
            remaining[group[u]].candidate_buses = std::move(feasible);
        }
    }
    return true;
}

} // namespace

bool TargetEligibility::ok() const
{
    return candidate.has_value() && !has_any_error(findings);
}

TargetEligibility check_individual_target_eligibility(const IndividualStartContext& ctx,
                                                      const IndividualStartTarget& target)
{
    TargetEligibility out;
    check_run_level_eligibility(ctx, target.name, out.findings);

    if (target.name.empty())
    {
        add_error(out.findings, "unknown-participant", "individual Start requires a non-empty participant name");
        return out;
    }
    if (ctx.vehicle_config == nullptr && target.unregistered == nullptr)
    {
        add_error(out.findings, "unknown-participant",
                  "no vehicle configuration is selected and no standalone peer definition was provided", 0,
                  target.name);
        return out;
    }

    const ParticipantConfig* registered = find_registered_participant(ctx.vehicle_config, target.name);

    if (target.unregistered != nullptr)
    {
        if (registered != nullptr)
        {
            add_error(out.findings, "name-conflict",
                      "participant '" + target.name +
                          "' is already registered in the vehicle configuration: start the registered row instead of "
                          "an unregistered peer definition",
                      registered->line, target.name);
        }
        if (target.unregistered->name != target.name)
        {
            add_error(out.findings, "name-mismatch",
                      "unregistered peer definition name '" + target.unregistered->name +
                          "' does not match requested participant '" + target.name + "'",
                      target.unregistered->line, target.name);
        }
        if (is_active_occupant_name(ctx.occupants, target.name))
        {
            add_error(out.findings, "name-conflict",
                      "participant '" + target.name + "' is already active, starting, or stopping in this run", 0,
                      target.name);
        }
        if (ctx.has_run)
        {
            const std::string origin = effective_unregistered_origin(target);
            for (const UnregisteredPeerOrigin& prev : ctx.unregistered_history)
            {
                if (prev.name == target.name && (origin.empty() || prev.resolved_path != origin))
                {
                    add_error(out.findings, "origin-mismatch",
                              "unregistered participant '" + target.name +
                                  "' was previously accepted in this run from another peer definition (" +
                                  prev.resolved_path + "): restart it from the same definition",
                              0, target.name);
                    break;
                }
            }
        }
        check_participant_row_eligibility(*target.unregistered, out.findings);
        if (!has_any_error(out.findings))
        {
            out.candidate = *target.unregistered;
            out.is_registered = false;
        }
        return out;
    }

    // Registered participant path.
    if (registered == nullptr)
    {
        add_error(out.findings, "unknown-participant",
                  "participant '" + target.name + "' is not registered in the selected vehicle configuration", 0,
                  target.name);
        return out;
    }
    if (is_active_occupant_name(ctx.occupants, target.name))
    {
        add_error(out.findings, "name-conflict",
                  "participant '" + target.name + "' is already active, starting, or stopping in this run",
                  registered->line, target.name);
    }
    check_participant_row_eligibility(*registered, out.findings);
    if (!has_any_error(out.findings))
    {
        out.candidate = *registered;
        out.is_registered = true;
    }
    return out;
}

IndividualStartEvaluation evaluate_individual_start(const IndividualStartContext& ctx,
                                                    const IndividualStartTarget& target,
                                                    const ParticipantConfig& base_candidate, bool is_registered,
                                                    const ParticipantResult& described_target)
{
    IndividualStartEvaluation out;
    out.status = IndividualStartStatus::Rejected;

    // 1. Re-check Run-level blockers, active name collision, and participant manageability
    //    (protects direct pre-launch re-verification when Run state or occupancy has moved).
    check_run_level_eligibility(ctx, base_candidate.name, out.findings);
    if (base_candidate.name.empty() || (!target.name.empty() && base_candidate.name != target.name))
    {
        add_error(out.findings, "name-mismatch",
                  "target participant name does not match the prepared participant entry", base_candidate.line,
                  base_candidate.name);
    }
    if (is_active_occupant_name(ctx.occupants, base_candidate.name))
    {
        add_error(out.findings, "name-conflict",
                  "participant '" + base_candidate.name + "' is already active, starting, or stopping in this run",
                  base_candidate.line, base_candidate.name);
    }
    check_participant_row_eligibility(base_candidate, out.findings);
    if (described_target.status != ParticipantStatus::Described || !described_target.ecu)
    {
        add_error(out.findings, "target-not-described",
                  check_rules::participant_prefix(base_candidate.name) +
                      "executable must be freshly described before individual Start",
                  base_candidate.command_line, base_candidate.name);
    }
    if (has_any_error(out.findings))
    {
        return out;
    }

    // 2. Verify standard virtual-time manageability and required --describe features.
    const ReportedEcu& reported = *described_target.ecu;
    const SeenEcu seen_ecu(base_candidate, reported);
    const std::string prefix = check_rules::participant_prefix(base_candidate.name);
    if (!seen_ecu.step() || *seen_ecu.step() <= SimDuration::zero())
    {
        add_error(out.findings, "realtime-participant",
                  prefix + "individual Start requires a virtual-time ECU with a positive step (real-time or "
                           "non-positive step is not supported)",
                  base_candidate.line, base_candidate.name);
    }
    const auto& offer = seen_ecu.control();
    if (!offer)
    {
        add_error(out.findings, "control-link-unsupported",
                  prefix + "individual Start requires a control link, but the executable does not offer one",
                  base_candidate.line, base_candidate.name);
    }
    else if (offer->transport != "silkit")
    {
        add_error(out.findings, "control-link-unsupported",
                  prefix + "individual Start requires silkit control transport, but the executable offers '" +
                      offer->transport + "'",
                  base_candidate.line, base_candidate.name);
    }
    else if (offer->wire_version != static_cast<int>(control::wire::kVersion))
    {
        add_error(out.findings, "control-link-unsupported",
                  prefix + "control wire version " + std::to_string(offer->wire_version) +
                      " does not match launcher version " + std::to_string(control::wire::kVersion) + ": " +
                      control_version_fix(offer->wire_version),
                  base_candidate.line, base_candidate.name);
    }
    if (target.has_initial_inputs)
    {
        if (!seen_ecu.takes(ecu_executable::kFeatureInitialInputs))
        {
            add_error(out.findings, "initial-inputs-unsupported",
                      prefix + "initial inputs were requested, but the executable does not advertise \"" +
                          std::string(ecu_executable::kFeatureInitialInputs) + "\" in its --describe features",
                      base_candidate.line, base_candidate.name);
        }
    }
    for (const std::string& feature : target.required_features)
    {
        if (!feature.empty() && !seen_ecu.takes(feature))
        {
            add_error(out.findings, "feature-unsupported",
                      prefix + "executable does not advertise required feature \"" + feature +
                          "\" in its --describe output",
                      base_candidate.line, base_candidate.name);
        }
    }
    if (has_any_error(out.findings))
    {
        return out;
    }

    // 3. Extract logical ports strictly through seen_networks() with unmapped copy.
    //    Validate every executable port name once via reader::is_valid_network_name_text()
    //    (rejecting empty names, embedded NUL / control bytes, and invalid UTF-8 while keeping
    //    valid names such as leading-hyphen ports that need no --map-network rename).
    //    Raw CAN and J1939 sharing one executable port name collapse to one logical CAN port;
    //    conflicting kinds on the same executable port name are rejected.
    ParticipantConfig unmapped = base_candidate;
    unmapped.network_names.clear();
    unmapped.enabled = true;
    const std::vector<SeenNetwork> raw_seen = seen_networks(unmapped, reported);
    std::vector<LogicalPort> ports;
    for (const SeenNetwork& sn : raw_seen)
    {
        if (!reader::is_valid_network_name_text(sn.executable_name))
        {
            add_error(out.findings, "value",
                      prefix +
                          "executable reports an invalid network port name (must be non-empty single-line UTF-8 "
                          "without control characters)",
                      base_candidate.line, base_candidate.name);
            continue;
        }
        const LogicalPort* existing = find_logical_port(ports, sn.executable_name);
        if (existing != nullptr)
        {
            if (existing->kind != sn.network.kind())
            {
                add_error(out.findings, "port-kind-conflict",
                          prefix + "executable port '" + sn.executable_name +
                              "' is declared with conflicting kinds (" + to_string(existing->kind) + " and " +
                              to_string(sn.network.kind()) + ") and cannot be mapped by one name",
                          base_candidate.line, base_candidate.name, sn.executable_name);
            }
            continue;
        }
        ports.push_back(LogicalPort{sn.executable_name, sn.network.kind()});
    }
    if (has_any_error(out.findings))
    {
        return out;
    }

    // 4. Determine the effective simulation bus table.
    //    Only an initial standalone Start with neither vehicle nor existing Run synthesizes
    //    ephemeral virtual buses from the declared logical ports.
    const bool initial_standalone = (ctx.vehicle_config == nullptr && !ctx.has_run);
    std::vector<NetworkConfig> bus_table;
    if (initial_standalone)
    {
        bus_table.reserve(ports.size());
        for (const LogicalPort& port : ports)
        {
            NetworkConfig ephemeral;
            ephemeral.name = port.name;
            ephemeral.kind = port.kind;
            ephemeral.line = 0;
            ephemeral.valid = true;
            bus_table.push_back(std::move(ephemeral));
        }
    }
    else if (const SimulationConfig* vehicle_config = ctx.vehicle_config; vehicle_config != nullptr)
    {
        bus_table = vehicle_config->networks;
    }
    if (has_any_error(out.findings))
    {
        return out;
    }

    // 5. Fix saved network_names (registered rows; respecting equal-name cancellation via
    //    renamed_networks()) and explicit request assignments (validating vector duplicates and
    //    merges before map conversion).
    std::map<std::string, NetworkName> saved_by_port;
    if (is_registered)
    {
        for (const NetworkName& entry : renamed_networks(base_candidate))
        {
            const LogicalPort* port = find_logical_port(ports, entry.from);
            if (port == nullptr)
            {
                add_error(out.findings, "network-map-unknown",
                          prefix + "saved network_names maps '" + entry.name + "' to '" + entry.from +
                              "', which the executable does not declare",
                          entry.line, base_candidate.name, entry.name);
                continue;
            }
            if (!saved_by_port.emplace(entry.from, entry).second)
            {
                add_error(out.findings, "network-map-collision",
                          prefix + "saved network_names assigns executable port '" + entry.from + "' more than once",
                          entry.line, base_candidate.name, entry.name);
                continue;
            }
            const NetworkConfig* bus = find_bus_in_table(bus_table, entry.name);
            if (bus == nullptr)
            {
                add_error(out.findings, "network-map-undeclared",
                          prefix + "saved network_names targets bus '" + entry.name +
                              "', which is not in the active bus table",
                          entry.line, base_candidate.name, entry.name);
                continue;
            }
            if (!bus->valid || bus->kind != port->kind)
            {
                add_error(out.findings, "kind-mismatch",
                          prefix + "saved network_names targets bus '" + entry.name + "' (" + to_string(bus->kind) +
                              ") for port '" + entry.from + "' (" + to_string(port->kind) + ")",
                          entry.line, base_candidate.name, entry.name);
                continue;
            }
            (void)can_rename_port_to_bus(seen_ecu, base_candidate, ctx.launcher_version, entry.name, entry.from,
                                         entry.line, /*emit_error=*/true, out.findings);
        }
    }

    std::map<std::string, std::string> explicit_by_port;
    std::set<std::string> explicit_buses;
    for (const BusAssignment& assign : target.explicit_assignments)
    {
        if (assign.executable_port.empty() || assign.simulation_bus.empty())
        {
            add_error(out.findings, "value",
                      prefix + "explicit bus assignment requires both an executable port and a simulation bus",
                      base_candidate.line, base_candidate.name);
            continue;
        }
        if (!explicit_by_port.emplace(assign.executable_port, assign.simulation_bus).second)
        {
            add_error(out.findings, "duplicate-port-assignment",
                      prefix + "explicit bus assignment lists executable port '" + assign.executable_port + "' twice",
                      base_candidate.line, base_candidate.name, assign.simulation_bus);
            continue;
        }
        if (!explicit_buses.insert(assign.simulation_bus).second)
        {
            add_error(out.findings, "bus-assignment-collision",
                      prefix + "explicit bus assignment maps more than one executable port onto bus '" +
                          assign.simulation_bus + "'",
                      base_candidate.line, base_candidate.name, assign.simulation_bus);
            continue;
        }
        const LogicalPort* port = find_logical_port(ports, assign.executable_port);
        if (port == nullptr)
        {
            add_error(out.findings, "unknown-port",
                      prefix + "explicit bus assignment names executable port '" + assign.executable_port +
                          "', which the executable does not declare",
                      base_candidate.line, base_candidate.name, assign.simulation_bus);
            continue;
        }
        const NetworkConfig* bus = find_bus_in_table(bus_table, assign.simulation_bus);
        if (bus == nullptr)
        {
            add_error(out.findings, "unknown-bus",
                      prefix + "explicit bus assignment targets bus '" + assign.simulation_bus +
                          "', which is not in the active bus table",
                      base_candidate.line, base_candidate.name, assign.simulation_bus);
            continue;
        }
        if (!bus->valid || bus->kind != port->kind)
        {
            add_error(out.findings, "kind-mismatch",
                      prefix + "explicit bus assignment targets bus '" + assign.simulation_bus + "' (" +
                          to_string(bus->kind) + ") for port '" + assign.executable_port + "' (" +
                          to_string(port->kind) + ")",
                      base_candidate.line, base_candidate.name, assign.simulation_bus);
            continue;
        }
        if (assign.simulation_bus != assign.executable_port)
        {
            (void)can_rename_port_to_bus(seen_ecu, base_candidate, ctx.launcher_version, assign.simulation_bus,
                                         assign.executable_port, base_candidate.line, /*emit_error=*/true,
                                         out.findings);
        }
        if (const auto saved_it = saved_by_port.find(assign.executable_port);
            saved_it != saved_by_port.end() && saved_it->second.name != assign.simulation_bus)
        {
            add_error(out.findings, "mapping-conflict",
                      prefix + "explicit bus assignment for port '" + assign.executable_port + "' ('" +
                          assign.simulation_bus + "') conflicts with saved network_names ('" + saved_it->second.name +
                          "')",
                      saved_it->second.line, base_candidate.name, assign.simulation_bus);
        }
    }
    if (has_any_error(out.findings))
    {
        return out;
    }

    // Merge saved renames and explicit assignments, rejecting any merge onto the same bus.
    std::map<std::string, std::string> fixed_by_port;
    std::map<std::string, std::string> fixed_by_bus;
    const auto fix_port = [&](const std::string& port_name, const std::string& bus_name, std::size_t line) {
        if (const auto existing = fixed_by_bus.find(bus_name);
            existing != fixed_by_bus.end() && existing->second != port_name)
        {
            add_error(out.findings, "bus-assignment-collision",
                      prefix + "ports '" + existing->second + "' and '" + port_name +
                          "' would both be assigned to bus '" + bus_name + "'",
                      line, base_candidate.name, bus_name);
            return;
        }
        fixed_by_port[port_name] = bus_name;
        fixed_by_bus[bus_name] = port_name;
    };
    for (const LogicalPort& port : ports)
    {
        if (const auto saved_it = saved_by_port.find(port.name); saved_it != saved_by_port.end())
        {
            fix_port(port.name, saved_it->second.name, saved_it->second.line);
        }
        else if (const auto req_it = explicit_by_port.find(port.name); req_it != explicit_by_port.end())
        {
            fix_port(port.name, req_it->second, base_candidate.line);
        }
    }

    // Registered rows without an explicit/saved assignment keep their natural same-name bus
    // (never auto-rescuing a same-name kind mismatch to a different bus; never applied to
    // unregistered peers).
    if (is_registered && !has_any_error(out.findings))
    {
        for (const LogicalPort& port : ports)
        {
            if (fixed_by_port.contains(port.name))
            {
                continue;
            }
            const NetworkConfig* same = find_bus_in_table(bus_table, port.name);
            if (same == nullptr)
            {
                continue;
            }
            if (!same->valid || same->kind != port.kind)
            {
                add_error(out.findings, "kind-mismatch",
                          prefix + "registered participant port '" + port.name + "' (" + to_string(port.kind) +
                              ") matches bus '" + same->name + "' of incompatible kind " + to_string(same->kind) +
                              " and will not be automatically reassigned",
                          base_candidate.line, base_candidate.name, same->name);
                continue;
            }
            fix_port(port.name, same->name, base_candidate.line);
        }
    }
    if (has_any_error(out.findings))
    {
        return out;
    }

    // 6. Derive candidate buses for remaining unassigned ports, prune uncompletable candidates via
    //    per-kind bipartite matching reachability, fix forced 1-to-1 choices, or return SelectionRequired.
    std::vector<PortBusChoices> remaining;
    for (const LogicalPort& port : ports)
    {
        if (fixed_by_port.contains(port.name))
        {
            continue;
        }
        PortBusChoices entry;
        entry.executable_port = port.name;
        entry.kind = port.kind;
        for (const NetworkConfig& bus : bus_table)
        {
            if (!bus.valid || bus.kind != port.kind || fixed_by_bus.contains(bus.name))
            {
                continue;
            }
            if (bus.name != port.name &&
                !can_rename_port_to_bus(seen_ecu, base_candidate, ctx.launcher_version, bus.name, port.name,
                                        base_candidate.line, /*emit_error=*/false, out.findings))
            {
                continue;
            }
            entry.candidate_buses.push_back(bus.name);
        }
        if (entry.candidate_buses.empty())
        {
            add_error(out.findings, "no-compatible-bus",
                      prefix + "no compatible available " + to_string(port.kind) + " bus for executable port '" +
                          port.name + "'",
                      base_candidate.line, base_candidate.name, port.name);
            continue;
        }
        remaining.push_back(std::move(entry));
    }
    if (has_any_error(out.findings))
    {
        return out;
    }

    if (!remaining.empty() && !prune_uncompletable_choices(remaining, prefix, base_candidate, out.findings))
    {
        return out;
    }

    while (!remaining.empty())
    {
        const auto single = std::find_if(remaining.begin(), remaining.end(),
                                         [](const PortBusChoices& c) { return c.candidate_buses.size() == 1; });
        if (single == remaining.end())
        {
            break;
        }
        const std::string chosen_port = single->executable_port;
        const std::string chosen_bus = single->candidate_buses.front();
        fixed_by_port[chosen_port] = chosen_bus;
        fixed_by_bus[chosen_bus] = chosen_port;
        remaining.erase(single);
        for (PortBusChoices& other : remaining)
        {
            std::erase(other.candidate_buses, chosen_bus);
            if (other.candidate_buses.empty())
            {
                add_error(out.findings, "insufficient-distinct-buses",
                          prefix + "not enough distinct compatible " + to_string(other.kind) +
                              " buses to assign port '" + other.executable_port + "'",
                          base_candidate.line, base_candidate.name, other.executable_port);
                return out;
            }
        }
    }

    if (!remaining.empty())
    {
        // Multiple completable assignments exist: return SelectionRequired with per-port choices and
        // already-fixed assignments; never pick arbitrarily.
        out.status = IndividualStartStatus::SelectionRequired;
        for (const LogicalPort& port : ports)
        {
            if (const auto it = fixed_by_port.find(port.name); it != fixed_by_port.end())
            {
                out.resolved_assignments.push_back(BusAssignment{port.name, it->second});
            }
        }
        out.pending_choices = std::move(remaining);
        return out;
    }

    // 7. Build finalized target copy and scoped projection (C-plan).
    ParticipantConfig target_effective = base_candidate;
    target_effective.enabled = true;
    target_effective.network_names.clear();
    std::vector<BusAssignment> resolved;
    resolved.reserve(ports.size());
    std::set<std::string> assigned_bus_names;
    for (const LogicalPort& port : ports)
    {
        const std::string& bus_name = fixed_by_port.at(port.name);
        resolved.push_back(BusAssignment{port.name, bus_name});
        assigned_bus_names.insert(bus_name);
        if (bus_name != port.name)
        {
            const auto saved_it = saved_by_port.find(port.name);
            const std::size_t line = saved_it != saved_by_port.end() ? saved_it->second.line : 0;
            target_effective.network_names.push_back(NetworkName{bus_name, port.name, line});
        }
    }

    std::vector<NetworkConfig> scoped_buses;
    for (const NetworkConfig& bus : bus_table)
    {
        if (assigned_bus_names.contains(bus.name))
        {
            scoped_buses.push_back(bus);
        }
    }

    SimulationConfig scoped_config;
    if (ctx.vehicle_config != nullptr)
    {
        scoped_config.registry_uri = ctx.vehicle_config->registry_uri;
    }
    scoped_config.networks = scoped_buses;

    std::vector<ParticipantResult> scoped_results;
    if (!scoped_buses.empty())
    {
        for (const ActiveOccupant& occ : ctx.occupants)
        {
            if (occ.result.status != ParticipantStatus::Described || !occ.result.ecu ||
                occ.effective_participant.name.empty() ||
                SeenEcu(occ.effective_participant, *occ.result.ecu).name() != occ.effective_participant.name)
            {
                add_error(out.findings, "occupancy-unknown",
                          prefix + "active participant '" + occ.effective_participant.name +
                              "' has no matching verified description, so bus occupancy cannot be determined safely",
                          base_candidate.line, base_candidate.name);
                return out;
            }
            const std::vector<SeenNetwork> occ_seen = seen_networks(occ.effective_participant, *occ.result.ecu);
            bool shares_bus = false;
            for (const SeenNetwork& sn : occ_seen)
            {
                const NetworkConfig* bus = find_bus_in_table(scoped_buses, sn.network.name);
                if (bus == nullptr)
                {
                    continue;
                }
                if (sn.network.kind() != bus->kind)
                {
                    add_error(out.findings, "active-bus-kind-mismatch",
                              prefix + "active participant '" + occ.effective_participant.name + "' uses bus '" +
                                  bus->name + "' as " + to_string(sn.network.kind()) + ", conflicting with " +
                                  to_string(bus->kind),
                              base_candidate.line, base_candidate.name, bus->name);
                    return out;
                }
                shares_bus = true;
            }
            if (shares_bus)
            {
                ParticipantConfig occ_copy = occ.effective_participant;
                occ_copy.enabled = true;
                scoped_config.participants.push_back(std::move(occ_copy));
                scoped_results.push_back(occ.result);
            }
        }
    }

    scoped_config.participants.push_back(target_effective);
    scoped_results.push_back(described_target);
    const std::size_t target_index = scoped_config.participants.size() - 1;

    // 8. Run C-plan scoped check: check_participant() only on target_index, check_network() on all
    //    scoped buses across all occupants + target. Structured warning keys are collected only
    //    when --strict baseline diffing may be needed (zero overhead on normal non-strict runs).
    std::vector<std::string> checked_keys;
    const bool collect_keys = ctx.strict && target_index > 0;
    std::vector<Finding> checked = check_rules::check_participants_scoped(
        scoped_config, scoped_results, ctx.launcher_version, ctx.outside,
        check_rules::ParticipantCheckScope::SingleIndex, target_index, collect_keys ? &checked_keys : nullptr);

    // Individual Start intentionally allows starting without a counterpart on a bus: downgrade
    // single-participant to Note while preserving lin-no-master and all other findings verbatim.
    for (Finding& f : checked)
    {
        if (f.code == "single-participant" && f.severity == Severity::Warning)
        {
            f.severity = Severity::Note;
        }
    }

    // 9. Lazy --strict pre-existing warning subtraction (with multiplicity):
    //    Only when strict == true, at least one existing occupant shares a scoped bus, and a
    //    bus-related Warning is not directly attributed to the target participant. Errors are never
    //    subtracted.
    if (collect_keys)
    {
        const bool needs_baseline = std::any_of(checked.begin(), checked.end(), [&](const Finding& f) {
            return f.severity == Severity::Warning && !f.network.empty() && f.participant != target_effective.name;
        });
        if (needs_baseline)
        {
            SimulationConfig baseline_config = scoped_config;
            baseline_config.participants.pop_back();
            std::vector<ParticipantResult> baseline_results = scoped_results;
            baseline_results.pop_back();
            std::vector<std::string> baseline_keys;
            const std::vector<Finding> baseline = check_rules::check_participants_scoped(
                baseline_config, baseline_results, ctx.launcher_version, ctx.outside,
                check_rules::ParticipantCheckScope::None, 0, &baseline_keys);
            std::map<WarningKey, std::size_t> preexisting_warnings;
            for (std::size_t idx = 0; idx < baseline.size() && idx < baseline_keys.size(); ++idx)
            {
                const Finding& bf = baseline[idx];
                if (bf.severity == Severity::Warning && bf.code != "single-participant")
                {
                    ++preexisting_warnings[make_warning_key(bf, baseline_keys[idx])];
                }
            }
            if (!preexisting_warnings.empty())
            {
                std::size_t write_idx = 0;
                for (std::size_t idx = 0; idx < checked.size(); ++idx)
                {
                    const Finding& f = checked[idx];
                    if (f.severity == Severity::Warning && idx < checked_keys.size())
                    {
                        const auto it = preexisting_warnings.find(make_warning_key(f, checked_keys[idx]));
                        if (it != preexisting_warnings.end() && it->second > 0)
                        {
                            --it->second;
                            continue;
                        }
                    }
                    if (write_idx != idx)
                    {
                        checked[write_idx] = std::move(checked[idx]);
                    }
                    ++write_idx;
                }
                checked.resize(write_idx);
            }
        }
    }

    out.findings = std::move(checked);
    const bool failed = has_any_error(out.findings) || (ctx.strict && has_any_warning(out.findings));
    if (failed)
    {
        out.status = IndividualStartStatus::Rejected;
        return out;
    }

    out.status = IndividualStartStatus::Ready;
    out.effective_participant = std::move(target_effective);
    out.effective_buses = std::move(scoped_buses);
    out.resolved_assignments = std::move(resolved);
    return out;
}

} // namespace vehicle_sil::config::detail
