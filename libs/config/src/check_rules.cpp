// SPDX-License-Identifier: MIT
//
// The rules of the check: what a run of --describe means (interpret_describe()), shared rule
// helpers, and the top-level orchestration of check_participants() across participant and network
// rule modules. Pure functions.
#include "check_rules_internal.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"

#include <algorithm>
#include <cstdint>
#include <map>
#include <optional>
#include <sstream>
#include <utility>

namespace vehicle_sil::config {

namespace {

using detail::and_list;
using detail::dll_start_failure;
using detail::status_hex;

/// `line` cut to at most 300 bytes, not inside a UTF-8 sequence, with "..." when cut.
std::string shortened(std::string line)
{
    if (line.size() <= 300)
    {
        return line;
    }
    std::size_t cut = 300;
    while (cut > 0 && (static_cast<unsigned char>(line[cut]) & 0xC0) == 0x80)
    {
        --cut;
    }
    return line.substr(0, cut) + "...";
}

/// The last `lines` lines of `text` (without "\r", each at most 300 bytes).
std::string last_lines(const std::string& text, std::size_t lines)
{
    std::vector<std::string> all;
    std::istringstream in(text);
    std::string line;
    while (std::getline(in, line))
    {
        std::erase(line, '\r');
        all.push_back(shortened(std::move(line)));
    }
    while (!all.empty() && all.back().empty())
    {
        all.pop_back();
    }
    const std::size_t from = all.size() > lines ? all.size() - lines : 0;
    std::string out;
    for (std::size_t i = from; i < all.size(); ++i)
    {
        out += (out.empty() ? "" : "\n") + all[i];
    }
    return out;
}

/// The first `lines` lines of `text` (without "\r", each at most 300 bytes).
std::string first_lines(const std::string& text, std::size_t lines)
{
    std::string out;
    std::istringstream in(text.substr(0, 4096));
    std::string line;
    for (std::size_t n = 0; n < lines && std::getline(in, line); ++n)
    {
        std::erase(line, '\r');
        out += (n == 0 ? "" : "\n") + shortened(std::move(line));
    }
    return out;
}

std::string stderr_detail(const std::string& standard_error, bool truncated)
{
    const std::string tail = last_lines(standard_error, 10);
    return tail.empty()  ? "its standard error is empty"
           : truncated ? "the end of its standard error (longer than 1 MiB; only its end was kept):\n" + tail
                       : "the end of its standard error:\n" + tail;
}

} // namespace

namespace check_rules {

std::string participant_prefix(const std::string& name) { return "participant '" + name + "': "; }

bool is_on_any(const ParticipantConfig& participant, const ParticipantResult& result)
{
    return participant.enabled && result.status == ParticipantStatus::Described && result.ecu;
}

std::vector<std::string> users_of(const Rules& rules, const std::string& name, NetworkKind kind, std::size_t except,
                                  bool ecus_only)
{
    std::vector<std::string> users;
    for (std::size_t i = 0; i < rules.config.participants.size() && i < rules.results.size(); ++i)
    {
        const ParticipantConfig& p = rules.config.participants[i];
        if (i == except || !is_on_any(p, rules.results[i]) || (ecus_only && p.role == ParticipantRole::Test))
        {
            continue;
        }
        const auto& used = rules.seen[i];
        if (std::any_of(used.begin(), used.end(),
                        [&](const SeenNetwork& n) { return n.network.name == name && n.network.kind() == kind; }))
        {
            users.push_back(p.name);
        }
    }
    return users;
}

std::vector<NetworkName> unknown_lines(const ParticipantConfig& p, const std::vector<SeenNetwork>& seen)
{
    std::vector<NetworkName> out;
    for (const NetworkName& entry : renamed_networks(p))
    {
        if (std::none_of(seen.begin(), seen.end(), [&entry](const SeenNetwork& n) { return n.executable_name == entry.from; }))
        {
            out.push_back(entry);
        }
    }
    return out;
}

bool waits_for_a_line(const std::vector<NetworkName>& unknown, const std::vector<SeenNetwork>& seen,
                      const NetworkDescription& network, const std::map<std::string, const NetworkConfig*>& networks)
{
    std::vector<std::string> names;
    for (const SeenNetwork& n : seen)
    {
        names.push_back(n.executable_name);
    }
    for (const NetworkName& entry : unknown)
    {
        const std::string guess = detail::closest(entry.from, names);
        const auto key = networks.find(entry.name);
        if (guess.empty() ? key != networks.end() && key->second->valid && key->second->kind == network.kind()
                          : guess == network.name)
        {
            return true;
        }
    }
    return false;
}

std::string both_names(const SeenNetwork& seen)
{
    return "'" + seen.network.name + "'" +
           (seen.renamed() ? " ('" + seen.executable_name + "' in the executable)" : std::string{});
}

} // namespace check_rules

DescribeOutcome interpret_describe(const ParticipantConfig& participant, const DescribeRun& run)
{
    const std::string prefix = check_rules::participant_prefix(participant.name);
    const auto finding = [&](std::string code, std::string message, std::string detail) {
        return DescribeOutcome{std::nullopt, Finding{Severity::Error, std::move(code), prefix + std::move(message),
                                                     participant.command_line, participant.name, "", std::move(detail)}};
    };
    if (run.start_error)
    {
        return finding("describe-start",
                       *run.start_error + (run.start_refused_by_system
                                               ? ": the system did not let vehicle_sil_launch start a process (see the "
                                                 "reason); this is not about the executable"
                                               : ": check that the file is an executable for this computer"),
                       "");
    }
    if (!run.exit_code)
    {
        return finding("describe-timeout",
                       run.command_text + " did not end within " + std::to_string(run.timeout.count()) +
                           " ms and was stopped. --describe only builds the ECU, so something in its set-up waits "
                           "(a connection, input): fix that, or give vehicle_sil_launch check a longer "
                           "--describe-timeout-ms",
                       stderr_detail(run.standard_error, run.error_truncated));
    }
    if (*run.exit_code != 0)
    {
        std::string ended;
        std::string hint;
        const bool bridge = participant.role == ParticipantRole::Bridge;
        if (run.signal)
        {
            ended = "was ended by the signal " + std::to_string(*run.signal);
            hint = "it crashed or was killed while it built the ECU: fix the ECU (its standard error may say where)";
        }
        else if (!dll_start_failure(*run.exit_code).empty())
        {
            // Windows did not start it: the same for an ECU and a bridge, and nothing on its
            // standard error says which DLL.
            ended = dll_start_failure(*run.exit_code);
            hint = detail::kDllFix;
            if (bridge)
            {
                hint += "; if this computer does not use the bridge, leave it out with vehicle_sil_launch --disable " +
                        participant.name;
            }
        }
#ifdef _WIN32
        else if (static_cast<std::uint32_t>(*run.exit_code) >= 0xC0000000u)
        {
            // A Windows exception code, such as 0xC0000005.
            ended = "ended with the exception code " + status_hex(static_cast<std::uint32_t>(*run.exit_code));
            hint = "it crashed while it built the ECU: fix the ECU (its standard error may say where)";
        }
#endif
        else
        {
            ended = "ended with exit code " + std::to_string(*run.exit_code);
            if (*run.exit_code != ecu_executable::kExitUsage)
            {
                hint = "its set-up failed (see its standard error): fix the ECU, or set describe: false if it is not "
                       "made with ecu_main";
            }
            else if (bridge)
            {
                // A bridge takes --describe and --name: exit code 4 is about the rest of its command.
                hint = "the bridge refused its arguments (its standard error says why): fix the command; "
                       "vehicle_sil_launch adds --name itself, so do not write --name in the command";
            }
            else
            {
                hint = "it did not take --describe or --name: if it is not made with ecu_main, set describe: false";
            }
        }
        return finding("describe-failed", run.command_text + " " + ended + "; " + hint,
                       stderr_detail(run.standard_error, run.error_truncated));
    }
    try
    {
        return DescribeOutcome{read_description(run.standard_output), std::nullopt};
    }
    catch (const DescriptionFormatError& e)
    {
        const std::string launcher = vehicle_sil::version();
        const std::string ecu = e.vehicle_sil_version();
        return finding("describe-version",
                       run.command_text + " wrote a description in format " + std::to_string(e.format()) +
                           (ecu.empty() ? std::string() : " (vehicle-sil " + ecu + ")") +
                           ", but this vehicle_sil_launch (vehicle-sil " + launcher + ") reads format " +
                           std::to_string(kEcuDescriptionFormat) +
                           (e.format() > kEcuDescriptionFormat
                                ? ": the executable is of a newer vehicle-sil; use a vehicle_sil_launch of its vehicle-sil "
                                  "or a newer one"
                                : ": the executable is of an older vehicle-sil; build it again with this vehicle-sil, or "
                                  "use a vehicle_sil_launch of its vehicle-sil"),
                       "");
    }
    catch (const DescriptionValueError& e)
    {
        const std::string launcher = vehicle_sil::version();
        const std::string ecu = e.vehicle_sil_version();
        return finding("describe-unknown-value",
                       run.command_text + " wrote " + e.key() + " \"" + e.value() +
                           "\", which this vehicle_sil_launch does not know (it knows " + and_list(e.known()) + "): " +
                           (ecu.empty() ? "the executable does not say which vehicle-sil it was built with, and this "
                                          "vehicle_sil_launch is of vehicle-sil " + launcher
                                        : "the executable was built with vehicle-sil " + ecu +
                                              ", this vehicle_sil_launch with vehicle-sil " + launcher) +
                           ". A newer vehicle-sil may add such values without a new format: use a vehicle_sil_launch "
                           "of the executable's vehicle-sil or a newer one",
                       "");
    }
    catch (const DescriptionError& e)
    {
        const std::string what = e.what();
        const std::string head = first_lines(run.standard_output, 5);
        std::string detail;
        const auto add_detail = [&detail](const std::string& text) {
            if (!text.empty())
            {
                detail += (detail.empty() ? "" : "\n") + text;
            }
        };
        add_detail(run.output_truncated ? "its standard output was longer than 1 MiB and was cut there" : "");
        add_detail(e.context());
        add_detail(head.empty() ? stderr_detail(run.standard_error, run.error_truncated)
                                : "the start of its standard output:\n" + head);
        return finding("describe-output",
                       run.command_text + " ended with exit code 0, but its output is not a description: " + what +
                           ". Is it made with ecu_main, and does nothing else write to its standard output? If it is "
                           "not made with ecu_main, set describe: false",
                       detail);
    }
}

namespace check_rules {

std::vector<Finding> check_participants_scoped(const SimulationConfig& config,
                                               const std::vector<ParticipantResult>& results,
                                               std::string_view launcher_version, std::span<const std::string> outside,
                                               ParticipantCheckScope scope, std::size_t target_index,
                                               std::vector<std::string>* finding_keys,
                                               std::span<const ConnectRequest> connect)
{
    std::vector<Finding> out;
    std::map<std::string, const NetworkConfig*> networks;
    std::vector<std::string> networkNames;
    for (const auto& network : config.networks)
    {
        networks.emplace(network.name, &network);
        networkNames.push_back(network.name);
    }
    const auto any_enabled = [&](ParticipantStatus status) {
        for (std::size_t i = 0; i < config.participants.size() && i < results.size(); ++i)
        {
            if (config.participants[i].enabled && results[i].status == status)
            {
                return true;
            }
        }
        return false;
    };
    Rules rules{config, results, out};
    rules.launcher_version = std::string(launcher_version);
    rules.outside.insert(outside.begin(), outside.end());
    for (const ConnectRequest& req : connect)
    {
        const bool has_virtual = req.virtual_target.has_value() || req.virtual_option;
        const bool has_physical = (!req.target.empty() && req.target != kNoTarget) || req.physical_option;
        rules.outside_options[req.network] =
            !has_virtual ? "--connect" : (has_physical ? "--connect / --connect-virtual" : "--connect-virtual");
    }
    rules.finding_keys = finding_keys;
    rules.seen.resize(config.participants.size());
    for (std::size_t i = 0; i < config.participants.size() && i < results.size(); ++i)
    {
        if (is_on_any(config.participants[i], results[i]))
        {
            rules.seen[i] = SeenEcu(config.participants[i], *results[i].ecu).seen_networks();
            for (const NetworkName& entry : unknown_lines(config.participants[i], rules.seen[i]))
            {
                rules.held.insert(entry.name);
            }
            for (const SeenNetwork& seen : rules.seen[i])
            {
                if (std::any_of(seen.j1939_matches.begin(), seen.j1939_matches.end(), [](const J1939NodeMatch& m) {
                        return m.result.match != j1939::NodeOverrideMatch::Applied &&
                               m.result.match != j1939::NodeOverrideMatch::Skipped;
                    }))
                {
                    rules.j1939_held.emplace(i, seen.network.name);
                }
            }
        }
    }
    // A participant without a saved description is as one whose --describe failed: its networks
    // are not known (its note says why), and it is no bridge that may carry any network.
    rules.incomplete = any_enabled(ParticipantStatus::Failed) || any_enabled(ParticipantStatus::Skipped) ||
                       any_enabled(ParticipantStatus::NotDescribed);
    rules.unchecked = any_enabled(ParticipantStatus::NotChecked);
    rules.not_counted = rules.unchecked ? " (participants with describe: false are not counted)" : "";
    for (std::size_t i = 0; i < config.participants.size() && i < results.size(); ++i)
    {
        const ParticipantConfig& p = config.participants[i];
        const bool known = results[i].status == ParticipantStatus::NotChecked ||
                           (results[i].status == ParticipantStatus::Described && results[i].ecu);
        if (p.enabled && known && p.role == ParticipantRole::Bridge)
        {
            rules.bridges.push_back(i);
        }
    }

    // Each participant against its entry (or only the target index for individual Start).
    if (scope == ParticipantCheckScope::All)
    {
        for (std::size_t i = 0; i < config.participants.size() && i < results.size(); ++i)
        {
            check_participant(rules, i, config.participants[i], results[i], networks, networkNames, launcher_version);
        }
    }
    else if (scope == ParticipantCheckScope::SingleIndex && target_index < config.participants.size() &&
             target_index < results.size())
    {
        check_participant(rules, target_index, config.participants[target_index], results[target_index], networks,
                          networkNames, launcher_version);
    }
    // Each network: who is on it, the rules of its kind.
    for (const auto& network : config.networks)
    {
        if (network.valid)
        {
            check_network(rules, network);
        }
    }
    return out;
}

} // namespace check_rules

std::vector<Finding> check_participants(const SimulationConfig& config, const std::vector<ParticipantResult>& results,
                                        std::string_view launcher_version, std::span<const std::string> outside,
                                        std::span<const ConnectRequest> connect)
{
    return check_rules::check_participants_scoped(config, results, launcher_version, outside,
                                                  check_rules::ParticipantCheckScope::All, 0, nullptr, connect);
}

} // namespace vehicle_sil::config
