// SPDX-License-Identifier: MIT
//
// scenario_catalog(): the participants of a checked configuration as a scenario can use them.
#include "vehicle_sil/scenario/scenario_check.hpp"

#include "scenario_reader.hpp"
#include "scenario_variable_hint.hpp"
#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/ecu/executable.hpp"

#include <algorithm>
#include <memory>
#include <string>
#include <utility>

namespace vehicle_sil::scenario {

namespace detail {

namespace {

std::string format_did_you_mean(const std::vector<std::string>& matches)
{
    if (matches.empty())
    {
        return {};
    }
    if (matches.size() == 1)
    {
        return "did you mean '" + matches.front() + "'?";
    }
    const std::size_t count = std::min<std::size_t>(matches.size(), 3);
    std::string list;
    for (std::size_t i = 0; i < count; ++i)
    {
        if (i > 0)
        {
            list += i + 1 == count ? " or " : ", ";
        }
        list += "'" + matches[i] + "'";
    }
    return "did you mean one of " + list + "?";
}

} // namespace

std::string unknown_participant_hint(const ScenarioCatalog& catalog, std::string_view text,
                                     std::string_view participant, std::string_view name, bool allow_absent)
{
    std::vector<std::string> participant_names;
    participant_names.reserve(catalog.size());
    std::vector<std::string> exact_var_matches;
    std::vector<std::string> all_full_names;
    for (const CatalogParticipant& c : catalog)
    {
        participant_names.push_back(c.name);
        if (!c.not_in_variant && c.unusable.empty())
        {
            for (const control::VariableInfo& v : c.variables)
            {
                std::string full = c.name + "." + v.name;
                if (v.name == text)
                {
                    exact_var_matches.push_back(full);
                }
                all_full_names.push_back(std::move(full));
            }
            if (allow_absent && std::find(c.absent.begin(), c.absent.end(), text) != c.absent.end())
            {
                std::string full = c.name + "." + std::string(text);
                if (std::find(exact_var_matches.begin(), exact_var_matches.end(), full) == exact_var_matches.end())
                {
                    exact_var_matches.push_back(std::move(full));
                }
            }
        }
    }
    if (!exact_var_matches.empty())
    {
        return format_did_you_mean(exact_var_matches);
    }
    const std::string guess = config::detail::closest(participant, participant_names);
    if (!guess.empty())
    {
        const auto gp = std::find_if(catalog.begin(), catalog.end(),
                                     [&guess](const CatalogParticipant& c) { return c.name == guess; });
        if (gp != catalog.end() && !gp->not_in_variant && gp->unusable.empty())
        {
            if (allow_absent)
            {
                if (std::find(gp->absent.begin(), gp->absent.end(), text) != gp->absent.end())
                {
                    return "did you mean '" + guess + "." + std::string(text) + "'?";
                }
                if (std::find(gp->absent.begin(), gp->absent.end(), name) != gp->absent.end())
                {
                    return "did you mean '" + guess + "." + std::string(name) + "'?";
                }
            }
            std::vector<std::string> gp_vars;
            gp_vars.reserve(gp->variables.size());
            for (const control::VariableInfo& v : gp->variables)
            {
                gp_vars.push_back(v.name);
            }
            if (std::find(gp_vars.begin(), gp_vars.end(), name) != gp_vars.end())
            {
                return "did you mean '" + guess + "." + std::string(name) + "'?";
            }
            if (const std::string by_full = config::detail::closest(text, gp_vars); !by_full.empty())
            {
                return "did you mean '" + guess + "." + by_full + "'?";
            }
            if (const std::string by_name = config::detail::closest(name, gp_vars); !by_name.empty())
            {
                return "did you mean '" + guess + "." + by_name + "'?";
            }
            if (const std::vector<std::string> by_fuzzy = config::detail::closest_matches(name, gp_vars, 3);
                !by_fuzzy.empty())
            {
                std::vector<std::string> full_matches;
                full_matches.reserve(by_fuzzy.size());
                for (const std::string& m : by_fuzzy)
                {
                    full_matches.push_back(guess + "." + m);
                }
                return format_did_you_mean(full_matches);
            }
        }
    }
    if (!all_full_names.empty())
    {
        if (const std::vector<std::string> matches = config::detail::closest_matches(text, all_full_names, 3);
            !matches.empty())
        {
            return format_did_you_mean(matches);
        }
    }
    return "its participants are " +
           (participant_names.empty() ? std::string("none") : config::detail::join(participant_names));
}

std::string missing_dot_variable_hint(const ScenarioCatalog& catalog, std::string_view text, bool allow_absent)
{
    if (text.empty())
    {
        return {};
    }
    std::vector<std::string> exact;
    for (const CatalogParticipant& c : catalog)
    {
        if (!c.not_in_variant && c.unusable.empty())
        {
            for (const control::VariableInfo& v : c.variables)
            {
                if (v.name == text)
                {
                    exact.push_back(c.name + "." + v.name);
                }
            }
            if (allow_absent && std::find(c.absent.begin(), c.absent.end(), text) != c.absent.end())
            {
                std::string full = c.name + "." + std::string(text);
                if (std::find(exact.begin(), exact.end(), full) == exact.end())
                {
                    exact.push_back(std::move(full));
                }
            }
        }
    }
    return format_did_you_mean(exact);
}

} // namespace detail

ScenarioCatalog scenario_catalog(const config::CheckReport& check)
{
    ScenarioCatalog out;
    if (!check.config)
    {
        return out;
    }
    for (std::size_t i = 0; i < check.config->participants.size(); ++i)
    {
        const config::ParticipantConfig& p = check.config->participants[i];
        CatalogParticipant c;
        c.name = p.name;
        const config::ParticipantResult* result = i < check.participants.size() ? &check.participants[i] : nullptr;
        if (!p.enabled && p.left_out_by_variant && !check.config->variant.empty())
        {
            c.not_in_variant = true;
        }
        else if (!p.enabled)
        {
            c.unusable = "is left out of this run (enabled: false, or --disable): take it in (--enable " + p.name +
                         "), or run a scenario that does not use it";
        }
        else if (!p.describe)
        {
            c.unusable = "has describe: false, so the launcher does not know its variables: a scenario can use the variables "
                         "of ecu_main executables only";
        }
        else if (result == nullptr || result->status != config::ParticipantStatus::Described || !result->ecu)
        {
            c.unusable = "could not be described (the errors of the configuration say why), so its variables are not known";
        }
        else
        {
            const config::SeenEcu d(p, *result->ecu);
            // As the run's hub shows them.
            auto seen = std::make_shared<const control::MappedSchema>(d.variables());
            c.variables = seen->schema();
            for (const control::VariableMapping& mapping : p.variables)
            {
                if (mapping.absent)
                {
                    c.absent.push_back(mapping.name);
                }
            }
            if (!p.variables.empty())
            {
                c.map = std::move(seen);
            }
            if (!d.step())
            {
                c.unusable = "runs in real time (it has no step): a scenario needs the virtual time of its steps";
            }
            else if (d.has_variables() && !d.control())
            {
                c.unusable = "does not offer its variables to the simulation (--no-control, or an executable of an earlier "
                             "vehicle-sil): build it with this vehicle-sil and run it without --no-control";
            }
            // As the check's control-link-version: a run cannot read or write such variables, so a
            // scenario that uses them would fail at its first set or condition.
            else if (d.has_variables() && d.control()->transport != "silkit")
            {
                c.unusable = "offers its variables over the transport " + d.control()->transport +
                             ", and vehicle_sil_launch run reads and writes variables over silkit only: make the "
                             "executable offer them over silkit (as ecu_main does)";
            }
            else if (d.has_variables() && d.control()->wire_version != static_cast<int>(control::wire::kVersion))
            {
                c.unusable = "offers its variables as silkit messages of version " +
                             std::to_string(d.control()->wire_version) + ", and this vehicle_sil_launch speaks version " +
                             std::to_string(control::wire::kVersion) + ", so a run cannot read or write them: " +
                             config::detail::control_version_fix(d.control()->wire_version);
            }
            else
            {
                c.step = *d.step();
            }
        }
        out.push_back(std::move(c));
    }
    return out;
}

void populate_scenario_can_context(
    const config::CheckReport& check, ScenarioContext& context,
    const std::function<std::optional<std::string>(const std::string& path, std::string& problem)>& read_config_file)
{
    if (!check.config)
    {
        return;
    }
    context.can_networks.clear();
    context.non_can_networks.clear();
    context.network_codecs.clear();
    for (const config::NetworkConfig& net : check.config->networks)
    {
        if (!net.valid)
        {
            continue;
        }
        if (net.kind == NetworkKind::Can)
        {
            context.can_networks.push_back(net.name);
            for (const config::NetworkCodecConfig& codec : net.codecs)
            {
                PreloadedNetworkCodec entry;
                entry.network = net.name;
                entry.file = codec.file;
                entry.config_file = check.file;
                entry.dbc_mode = codec.dbc_mode;
                entry.line = codec.line;
                if (!read_config_file)
                {
                    entry.read_error = "cannot be read (no file reader available)";
                }
                else
                {
                    std::string problem;
                    if (auto text = read_config_file(codec.file, problem))
                    {
                        entry.text = std::move(*text);
                    }
                    else
                    {
                        entry.read_error = problem.empty() ? std::string("could not be read") : problem;
                    }
                }
                context.network_codecs.push_back(std::move(entry));
            }
        }
        else
        {
            context.non_can_networks.emplace_back(net.name, net.kind);
        }
    }
}

std::vector<config::Finding> check_network_codecs(
    const config::CheckReport& check,
    const std::function<std::optional<std::string>(const std::string& path, std::string& problem)>& read_config_file)
{
    ScenarioContext ctx;
    populate_scenario_can_context(check, ctx, read_config_file);
    if (ctx.network_codecs.empty())
    {
        return {};
    }
    can_codec::CodecRegistry registry;
    std::vector<config::Finding> findings;
    reader::register_preloaded_network_codecs(
        ctx.network_codecs, registry,
        [&findings](config::Severity sev, std::string code, std::string file, std::size_t line, std::string msg,
                    std::string participant, std::string network) {
            config::Finding f;
            f.severity = sev;
            f.code = std::move(code);
            f.message = std::move(msg);
            f.line = line;
            f.participant = std::move(participant);
            f.network = std::move(network);
            f.file = std::move(file);
            findings.push_back(std::move(f));
        });
    return findings;
}

RecordedVariablesCheck check_recorded_variables(std::span<const std::string> requested, const ScenarioCatalog& catalog)
{
    RecordedVariablesCheck out;
    if (requested.empty())
    {
        return out;
    }
    std::string example = "Engine.engine.speed";
    for (const CatalogParticipant& c : catalog)
    {
        if (!c.not_in_variant && c.unusable.empty() && !c.variables.empty())
        {
            example = c.name + "." + c.variables.front().name;
            break;
        }
    }
    std::vector<std::string> seen;
    for (const std::string& text : requested)
    {
        if (std::find(seen.begin(), seen.end(), text) != seen.end())
        {
            continue;
        }
        seen.push_back(text);
        const auto dot = text.find('.');
        if (dot == std::string::npos || dot == 0 || dot + 1 == text.size())
        {
            const std::string hint =
                dot == std::string::npos ? detail::missing_dot_variable_hint(catalog, text, /*allow_absent=*/false) : std::string{};
            out.findings.push_back(config::Finding{
                config::Severity::Error, "record-variable-format",
                "record '" + text + "' is not a variable: write <participant>.<variable>" +
                    (hint.empty() ? ", e.g. " + example : ": " + hint),
                0, "", ""});
            continue;
        }
        const std::string participant = text.substr(0, dot);
        const std::string name = text.substr(dot + 1);
        const auto p = std::find_if(catalog.begin(), catalog.end(),
                                    [&participant](const CatalogParticipant& c) { return c.name == participant; });
        if (p == catalog.end())
        {
            out.findings.push_back(config::Finding{
                config::Severity::Error, "record-unknown-participant",
                "record '" + text + "': the configuration has no participant '" + participant +
                    "' (the name ends at the first '.'): " +
                    detail::unknown_participant_hint(catalog, text, participant, name, /*allow_absent=*/false),
                0, "", ""});
            continue;
        }
        if (p->not_in_variant)
        {
            out.findings.push_back(config::Finding{
                config::Severity::Error, "record-participant-unusable",
                "record '" + text + "': participant '" + participant +
                    "' is left out by the chosen variant: its variables cannot be recorded in this run",
                0, participant, ""});
            continue;
        }
        if (!p->unusable.empty())
        {
            out.findings.push_back(config::Finding{
                config::Severity::Error, "record-participant-unusable",
                "record '" + text + "': participant '" + participant + "' " + p->unusable,
                0, participant, ""});
            continue;
        }
        const auto v = std::find_if(p->variables.begin(), p->variables.end(),
                                    [&name](const control::VariableInfo& info) { return info.name == name; });
        if (v == p->variables.end() && std::find(p->absent.begin(), p->absent.end(), name) != p->absent.end())
        {
            out.findings.push_back(config::Finding{
                config::Severity::Error, "record-variable-absent",
                "record '" + text + "': variable '" + name + "' of participant '" + participant +
                    "' is marked absent in the configuration and cannot be recorded",
                0, participant, ""});
            continue;
        }
        if (v == p->variables.end())
        {
            std::vector<std::string> var_names;
            var_names.reserve(p->variables.size());
            for (const control::VariableInfo& info : p->variables)
            {
                var_names.push_back(info.name);
            }
            const std::string guess = config::detail::closest(name, var_names);
            out.findings.push_back(config::Finding{
                config::Severity::Error, "record-unknown-variable",
                "record '" + text + "': participant '" + participant + "' has no variable '" + name + "': " +
                    (guess.empty() ? (var_names.empty() ? std::string("it declares none")
                                                        : "its variables are " + config::detail::join(var_names))
                                   : "did you mean '" + participant + "." + guess + "'?") +
                    " (vehicle_sil_launch check --json lists the variables)",
                0, participant, ""});
            continue;
        }
        RecordedVariable rv;
        rv.participant = participant;
        rv.name = name;
        rv.text = text;
        rv.type = v->type;
        rv.items = v->items;
        rv.step = p->step;
        out.variables.push_back(std::move(rv));
    }
    return out;
}

namespace {

/// What the samples of a scenario's participants depend on, per participant of the configuration.
struct SampleSource
{
    bool read = false;      ///< the scenario reads a value of it
    bool described = false; ///< its executable described itself: `takes` and `step` are known
    bool takes = false;     ///< its --describe says that it takes --sample-every-step
    std::string built_with; ///< the vehicle-sil its executable was built with, or ""
};

std::vector<SampleSource> sample_sources(const config::CheckReport& check, const Scenario& scenario)
{
    std::vector<SampleSource> out(check.config ? check.config->participants.size() : 0);
    const std::vector<bool> read = participants_read(scenario);
    for (std::size_t i = 0; i < out.size(); ++i)
    {
        const config::ParticipantConfig& p = check.config->participants[i];
        const auto used = std::find_if(scenario.participants.begin(), scenario.participants.end(),
                                       [&p](const ScenarioParticipant& s) { return s.name == p.name; });
        out[i].read = used != scenario.participants.end() && read[static_cast<std::size_t>(used - scenario.participants.begin())];
        // By what there is, not by the participant's status: whatever the reason a description is
        // missing, nothing then says what the executable takes.
        if (i < check.participants.size() && check.participants[i].ecu)
        {
            const config::ReportedEcu& ecu = *check.participants[i].ecu;
            out[i].described = true;
            out[i].takes = config::SeenEcu(p, ecu).takes(ecu_executable::kFeatureSampleEveryStep);
            out[i].built_with = ecu.vehicle_sil_version;
        }
    }
    return out;
}

} // namespace

std::vector<bool> sample_every_step_participants(const config::CheckReport& check, const Scenario& scenario,
                                                 std::span<const RecordedVariable> recorded)
{
    const std::vector<SampleSource> sources = sample_sources(check, scenario);
    std::vector<bool> out(sources.size(), false);
    for (std::size_t i = 0; i < sources.size(); ++i)
    {
        const std::string& name = check.config->participants[i].name;
        const bool is_recorded = std::any_of(recorded.begin(), recorded.end(),
                                             [&name](const RecordedVariable& r) { return r.participant == name; });
        out[i] = scenario.samples == ScenarioSamples::EveryStep && (sources[i].read || is_recorded) && sources[i].takes;
    }
    return out;
}

std::vector<bool> sample_every_step_participants(const config::CheckReport& check,
                                                 std::span<const RecordedVariable> recorded)
{
    std::vector<bool> out(check.config ? check.config->participants.size() : 0, false);
    if (!check.config || recorded.empty())
    {
        return out;
    }
    for (std::size_t i = 0; i < out.size(); ++i)
    {
        const config::ParticipantConfig& p = check.config->participants[i];
        const bool is_recorded = std::any_of(recorded.begin(), recorded.end(),
                                             [&p](const RecordedVariable& r) { return r.participant == p.name; });
        if (is_recorded && i < check.participants.size() && check.participants[i].ecu)
        {
            out[i] = config::SeenEcu(p, *check.participants[i].ecu).takes(ecu_executable::kFeatureSampleEveryStep);
        }
    }
    return out;
}

std::vector<bool> sample_every_step_all_participants(const config::CheckReport& check)
{
    std::vector<bool> out(check.config ? check.config->participants.size() : 0, false);
    if (!check.config)
    {
        return out;
    }
    for (std::size_t i = 0; i < out.size(); ++i)
    {
        const config::ParticipantConfig& p = check.config->participants[i];
        if (p.enabled && p.describe && i < check.participants.size() &&
            check.participants[i].status == config::ParticipantStatus::Described && check.participants[i].ecu)
        {
            const config::SeenEcu seen(p, *check.participants[i].ecu);
            out[i] = seen.step().has_value() && seen.takes(ecu_executable::kFeatureSampleEveryStep);
        }
    }
    return out;
}

std::vector<config::Finding> scenario_samples_findings(const config::CheckReport& check, const Scenario& scenario, std::string_view launcher_version)
{
    std::vector<config::Finding> out;
    const std::vector<SampleSource> sources = sample_sources(check, scenario);
    if (scenario.samples == ScenarioSamples::AsSent)
    {
        if (std::any_of(sources.begin(), sources.end(), [](const SampleSource& s) { return s.read; }))
        {
            out.push_back(config::Finding{config::Severity::Note, "scenario-samples-as-sent",
                                  "samples: as_sent: the scenario judges with the values as often as each ECU sends them "
                                  "(its sample_period), not after every step of the ECU. A condition does not see what a "
                                  "variable does between two samples: an expect reads a value up to one sample_period old, "
                                  "and hold_for_ms passes over a change that is shorter than that. Remove samples (or write "
                                  "samples: every_step) to judge with every step",
                                  0, "", ""});
        }
        return out;
    }
    for (std::size_t i = 0; i < sources.size(); ++i)
    {
        const SampleSource& s = sources[i];
        if (!s.read || !s.described || s.takes)
        {
            continue;
        }
        const std::string& name = check.config->participants[i].name;
        out.push_back(config::Finding{
            config::Severity::Warning, "scenario-samples-unsupported",
            "participant '" + name + "': the scenario reads its values, and its executable does not say that it takes " +
                std::string(ecu_executable::kSampleEveryStepArgument) + " (no \"" +
                std::string(ecu_executable::kFeatureSampleEveryStep) + "\" in the features of its --describe" +
                (s.built_with.empty() ? std::string{} : "; it was built with vehicle-sil " + s.built_with) +
                "), so the run cannot ask it to send its values after every step of its own. If it sends them less often "
                "than that, the run fails before the first step (scenario-not-observed). Build the executable again with "
                "vehicle-sil " + std::string(launcher_version) +
                " or later, or write samples: as_sent at the top of the scenario to judge with the values as the ECU sends "
                "them",
            0, name, ""});
    }
    return out;
}

} // namespace vehicle_sil::scenario
