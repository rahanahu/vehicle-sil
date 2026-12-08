// SPDX-License-Identifier: MIT
//
// check_faults(): validates declared CAN selective fault rules (from simulation.yaml, scenario,
// and run-request) against networks, participants, descriptions, timing, and tool availability.
#include "vehicle_sil/config/check.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::config {

std::vector<Finding> check_faults(const SimulationConfig& config, const std::vector<ParticipantResult>& results,
                                  const std::optional<RunTiming>& timing, std::span<const FaultEntry> entries,
                                  const FaultTools* tools)
{
    std::vector<Finding> out;
    if (entries.empty())
    {
        return out;
    }

    std::vector<std::string> network_names;
    network_names.reserve(config.networks.size());
    for (const NetworkConfig& net : config.networks)
    {
        network_names.push_back(net.name);
    }

    std::vector<std::string> participant_names;
    participant_names.reserve(config.participants.size());
    for (const ParticipantConfig& p : config.participants)
    {
        if (!p.name.empty())
        {
            participant_names.push_back(p.name);
        }
    }

    std::optional<std::int64_t> min_ecu_step_ns;
    for (std::size_t i = 0; i < config.participants.size() && i < results.size(); ++i)
    {
        if (!config.participants[i].enabled)
        {
            continue;
        }
        if (results[i].status == ParticipantStatus::Described && results[i].ecu)
        {
            if (const std::optional<SimDuration> step = SeenEcu(config.participants[i], *results[i].ecu).step())
            {
                const std::int64_t ns = std::chrono::duration_cast<std::chrono::nanoseconds>(*step).count();
                min_ecu_step_ns = min_ecu_step_ns ? std::min(*min_ecu_step_ns, ns) : ns;
            }
        }
    }
    if (!min_ecu_step_ns && timing && timing->ecu_step_ns)
    {
        min_ecu_step_ns = timing->ecu_step_ns;
    }

    for (const FaultEntry& entry : entries)
    {
        const CanFaultConfig& f = entry.fault;
        const std::string at = "faults[" + std::to_string(entry.index) + "]: ";
        const auto add = [&](Severity severity, std::string code, std::string message) {
            out.push_back(Finding{severity, std::move(code), std::move(message), f.line, f.participant, f.network, {},
                                  entry.file, {}});
        };

        // 1. Interval validity: [from_ms, until_ms) with 0 <= from_ms < until_ms <= kMaxMillis.
        const bool interval_valid =
            f.from_ms >= 0 && f.from_ms <= kMaxMillis && f.until_ms > f.from_ms && f.until_ms <= kMaxMillis;
        if (!interval_valid)
        {
            if (f.from_ms < 0)
            {
                add(Severity::Error, "fault-interval",
                    at + "from_ms is " + std::to_string(f.from_ms) +
                        ", but it must be >= 0 (start of the half-open fault interval [from_ms, until_ms))");
            }
            else if (f.from_ms > kMaxMillis || f.until_ms > kMaxMillis)
            {
                add(Severity::Error, "fault-interval",
                    at + "fault interval [" + std::to_string(f.from_ms) + ", " + std::to_string(f.until_ms) +
                        ") ms exceeds the maximum time " + std::to_string(kMaxMillis) + " ms");
            }
            else
            {
                add(Severity::Error, "fault-interval",
                    at + "until_ms (" + std::to_string(f.until_ms) + ") must be greater than from_ms (" +
                        std::to_string(f.from_ms) + ") for the half-open fault interval [from_ms, until_ms)");
            }
        }

        // 1b. Delimiter safety for vehicle_sil_can_bus_simulator --fault
        // (<network>:<participant>[/<controller>]:<dir>:<from>:<until>).
        if (f.network.find(':') != std::string::npos)
        {
            add(Severity::Error, "fault-delimiter",
                at + "network '" + f.network +
                    "' contains ':', which cannot be used in a CAN fault rule (':' separates fields in "
                    "vehicle_sil_can_bus_simulator --fault): rename the network without ':'");
        }
        if (const bool has_colon = f.participant.find(':') != std::string::npos,
            has_slash = f.participant.find('/') != std::string::npos;
            has_colon || has_slash)
        {
            const std::string bad = (has_colon && has_slash) ? "':' and '/'" : (has_colon ? "':'" : "'/'");
            add(Severity::Error, "fault-delimiter",
                at + "participant '" + f.participant + "' contains " + bad +
                    ", which cannot be used in a CAN fault rule (':' and '/' separate fields in "
                    "vehicle_sil_can_bus_simulator --fault): rename the participant without ':' or '/'");
        }
        bool controller_valid = true;
        if (f.controller)
        {
            if (f.controller->empty())
            {
                controller_valid = false;
                add(Severity::Error, "fault-controller", at + "controller must not be empty");
            }
            else if (const bool has_colon = f.controller->find(':') != std::string::npos,
                     has_slash = f.controller->find('/') != std::string::npos;
                     has_colon || has_slash)
            {
                controller_valid = false;
                const std::string bad = (has_colon && has_slash) ? "':' and '/'" : (has_colon ? "':'" : "'/'");
                add(Severity::Error, "fault-delimiter",
                    at + "controller '" + *f.controller + "' contains " + bad +
                        ", which cannot be used in a CAN fault rule (':' and '/' separate fields in "
                        "vehicle_sil_can_bus_simulator --fault): rename the controller without ':' or '/'");
            }
        }

        // 2. Network existence and CAN kind.
        const auto net_it = std::find_if(config.networks.begin(), config.networks.end(),
                                         [&](const NetworkConfig& n) { return n.name == f.network; });
        bool network_is_valid_can = false;
        if (net_it == config.networks.end())
        {
            const std::string close = detail::closest(f.network, network_names);
            std::string message = at + "network '" + f.network + "' is not in networks";
            if (!close.empty())
            {
                message += ": did you mean '" + close + "'? (the networks: " + detail::join(network_names) + ")";
            }
            else if (network_names.empty())
            {
                message += ": the configuration has no networks";
            }
            else
            {
                message += ": the networks are " + detail::join(network_names);
            }
            add(Severity::Error, "fault-network", std::move(message));
        }
        else if (net_it->valid)
        {
            if (net_it->kind != NetworkKind::Can)
            {
                add(Severity::Error, "fault-network-kind",
                    at + "network '" + f.network + "' has kind " + to_string(net_it->kind) +
                        ", not can: CAN fault rules apply only to CAN networks");
            }
            else
            {
                network_is_valid_can = true;
            }
        }

        // 3. Target participant & controller checks.
        if (f.participant.empty())
        {
            add(Severity::Error, "fault-participant", at + "participant must not be empty");
        }
        else
        {
            const auto part_it = std::find_if(config.participants.begin(), config.participants.end(),
                                              [&](const ParticipantConfig& p) { return p.name == f.participant; });
            if (part_it == config.participants.end())
            {
                const std::string close = detail::closest(f.participant, participant_names);
                std::string message =
                    at + "participant '" + f.participant + "' is not in participants (this fault rule may match 0 controllers)";
                if (!close.empty())
                {
                    message += ": did you mean '" + close + "'? (the participants: " + detail::join(participant_names) + ")";
                }
                else if (!participant_names.empty())
                {
                    message += ": the participants are " + detail::join(participant_names);
                }
                add(Severity::Warning, "fault-participant", std::move(message));
            }
            else if (!part_it->enabled)
            {
                add(Severity::Warning, "fault-participant",
                    at + "participant '" + f.participant +
                        "' is disabled (enabled: false or --disable), so this fault rule will match 0 controllers");
            }
            else
            {
                const auto part_idx = static_cast<std::size_t>(part_it - config.participants.begin());
                if (part_idx < results.size() && results[part_idx].status == ParticipantStatus::Described &&
                    results[part_idx].ecu)
                {
                    const std::vector<SeenNetwork> seen = seen_networks(*part_it, *results[part_idx].ecu);
                    std::vector<std::string> controllers;
                    for (const SeenNetwork& s : seen)
                    {
                        if (s.network.name == f.network && s.network.kind() == NetworkKind::Can)
                        {
                            if (s.network.controller && !s.network.controller->empty())
                            {
                                controllers.push_back(*s.network.controller);
                            }
                            else if (s.network.use == NetworkUse::J1939)
                            {
                                controllers.push_back(s.executable_name);
                            }
                            else if (s.network.use == NetworkUse::Raw)
                            {
                                controllers.push_back(s.executable_name + ".raw");
                            }
                        }
                    }
                    if (network_is_valid_can && controllers.empty())
                    {
                        add(Severity::Warning, f.controller ? "fault-controller" : "fault-participant-network",
                            at + "participant '" + f.participant + "' describes no CAN controller on network '" + f.network +
                                "', so this fault rule will match 0 controllers");
                    }
                    else if (f.controller && controller_valid && !controllers.empty() &&
                             std::find(controllers.begin(), controllers.end(), *f.controller) == controllers.end())
                    {
                        const std::string close = detail::closest(*f.controller, controllers);
                        add(Severity::Warning, "fault-controller",
                            at + "controller '" + *f.controller + "' was not found among the CAN controllers of participant '" +
                                f.participant + "' on network '" + f.network + "' (" + detail::join(controllers) + ")" +
                                (close.empty() ? std::string{} : "; did you mean '" + close + "'?"));
                    }
                }
            }
        }

        // 4. step_sim duration and boundary alignment checks.
        if (interval_valid && timing && timing->time_step_ms > 0)
        {
            const std::int64_t step_sim = timing->time_step_ms;
            const std::int64_t duration = f.until_ms - f.from_ms;
            if (duration < step_sim)
            {
                add(Severity::Warning, "fault-duration-short",
                    at + "fault interval [" + std::to_string(f.from_ms) + ", " + std::to_string(f.until_ms) +
                        ") ms has duration " + std::to_string(duration) + " ms, shorter than time_step_ms (" +
                        std::to_string(step_sim) + " ms): vehicle_sil_can_bus_simulator steps every " +
                        std::to_string(step_sim) +
                        " ms, so this rule may have no effect or be quantized; widen the interval or lower time_step_ms");
            }
            if (f.from_ms % step_sim != 0 || f.until_ms % step_sim != 0)
            {
                add(Severity::Warning, "fault-step-alignment",
                    at + "fault interval [" + std::to_string(f.from_ms) + ", " + std::to_string(f.until_ms) +
                        ") ms is not aligned to time_step_ms (" + std::to_string(step_sim) +
                        " ms): fault boundaries are evaluated on " + std::to_string(step_sim) +
                        " ms simulator steps; align from_ms and until_ms to multiples of " + std::to_string(step_sim) +
                        " ms or lower time_step_ms");
            }
        }
    }

    // 5. Simulation-wide step_sim vs smallest known ECU step check.
    if (timing && timing->time_step_ms > 0 && min_ecu_step_ns &&
        timing->time_step_ms * detail::kNanosPerMilli > *min_ecu_step_ns)
    {
        const std::int64_t step_sim = timing->time_step_ms;
        const std::int64_t suggested = std::max<std::int64_t>(1, *min_ecu_step_ns / detail::kNanosPerMilli);
        out.push_back(Finding{
            Severity::Warning,
            "fault-coarse-step",
            "CAN fault rules are configured with time_step_ms = " + std::to_string(step_sim) +
                " ms, which is larger than the smallest known ECU step (" + detail::millis_text(*min_ecu_step_ns) +
                " ms): vehicle_sil_can_bus_simulator steps every " + std::to_string(step_sim) +
                " ms, so CAN frame timing and fault windows are quantized to " + std::to_string(step_sim) +
                " ms; write time_step_ms: " + std::to_string(suggested) +
                " (or leave time_step_ms out to use the automatic step)",
            0,
            "",
            ""});
    }

    // 6. Tool lookup for vehicle_sil_can_bus_simulator.
    if (tools != nullptr && tools->find && !tools->find(kCanBusSimulatorTool))
    {
        out.push_back(Finding{
            Severity::Error,
            "fault-tool-missing",
            "CAN fault rules require " + std::string(kCanBusSimulatorTool) + ", which is " +
                tool_not_found(tools->launcher_dir) + ": " + tool_missing_fix(kCanBusSimulatorTool),
            0,
            "",
            ""});
    }

    return out;
}

} // namespace vehicle_sil::config
